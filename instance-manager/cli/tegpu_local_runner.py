#!/usr/bin/env python3
"""Native cross-platform local GPU model runner for ToolsEnabled Instance Manager.

Runs stock open local inference engines (`llama-server`, `ollama`) or attaches to
an already-running local OpenAI-compatible server on `127.0.0.1` across Windows,
macOS, and Linux — with zero SSH and zero `systemd` dependency.
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
from pathlib import Path
import platform as _platform
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request

DEFAULT_PORT_FALLBACK = 19100
OLLAMA_DEFAULT_PORT = 11434
COMMON_OPENAI_PORTS = (11434, 8080, 18080)
ALLOWED_ENGINES = ("auto", "llama-server", "ollama", "attach")
ALLOWED_KV_TYPES = ("f16", "bf16", "q8_0", "q4_0", "f8_e4m3")

# VRAM-tiered safe stock presets using open GGUF / Ollama models.
# Ordered from largest effective VRAM threshold down to compact fallback.
LOCAL_PRESETS: tuple[dict, ...] = (
    {
        "id": "local-48gb",
        "tier": "48gb+",
        "min_vram_gib": 36.0,
        "label": "48 GB+ GPU (Qwen3 30B-A3B · 128K)",
        "model_label": "Qwen3 30B-A3B",
        "hf_repo": "Qwen/Qwen3-30B-A3B-GGUF:Q4_K_M",
        "ollama_model": "qwen3:30b-a3b",
        "quant": "Q4_K_M",
        "ctx": 131072,
        "slots": 4,
        "kv_type": "f16",
        "gpu_layers": 99,
        "est_vram_gib": 31.0,
    },
    {
        "id": "local-24gb",
        "tier": "24gb",
        "min_vram_gib": 22.0,
        "label": "24 GB+ GPU (Qwen3 30B-A3B · 32K)",
        "model_label": "Qwen3 30B-A3B",
        "hf_repo": "Qwen/Qwen3-30B-A3B-GGUF:Q4_K_M",
        "ollama_model": "qwen3:30b-a3b",
        "quant": "Q4_K_M",
        "ctx": 32768,
        "slots": 3,
        "kv_type": "f16",
        "gpu_layers": 99,
        "est_vram_gib": 21.5,
    },
    {
        "id": "local-16gb",
        "tier": "16gb",
        "min_vram_gib": 14.5,
        "label": "16 GB GPU (Qwen3 14B · 32K)",
        "model_label": "Qwen3 14B",
        "hf_repo": "Qwen/Qwen3-14B-GGUF:Q4_K_M",
        "ollama_model": "qwen3:14b",
        "quant": "Q4_K_M",
        "ctx": 32768,
        "slots": 2,
        "kv_type": "f16",
        "gpu_layers": 99,
        "est_vram_gib": 14.0,
    },
    {
        "id": "local-12gb",
        "tier": "12gb",
        "min_vram_gib": 11.0,
        "label": "12 GB GPU (Qwen3 8B · 32K)",
        "model_label": "Qwen3 8B",
        "hf_repo": "Qwen/Qwen3-8B-GGUF:Q4_K_M",
        "ollama_model": "qwen3:8b",
        "quant": "Q4_K_M",
        "ctx": 32768,
        "slots": 2,
        "kv_type": "f16",
        "gpu_layers": 99,
        "est_vram_gib": 9.8,
    },
    {
        "id": "local-8gb",
        "tier": "8gb",
        "min_vram_gib": 7.5,
        "label": "8 GB GPU (Qwen2.5-Coder 7B · 32K)",
        "model_label": "Qwen2.5-Coder 7B",
        "hf_repo": "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF:Q4_K_M",
        "ollama_model": "qwen2.5-coder:7b",
        "quant": "Q4_K_M",
        "ctx": 32768,
        "slots": 2,
        "kv_type": "f16",
        "gpu_layers": 99,
        "est_vram_gib": 6.6,
    },
    {
        "id": "local-4gb",
        "tier": "4gb",
        "min_vram_gib": 0.0,
        "label": "Compact GPU (Qwen2.5-Coder 3B · 16K)",
        "model_label": "Qwen2.5-Coder 3B",
        "hf_repo": "Qwen/Qwen2.5-Coder-3B-Instruct-GGUF:Q4_K_M",
        "ollama_model": "qwen2.5-coder:3b",
        "quant": "Q4_K_M",
        "ctx": 16384,
        "slots": 1,
        "kv_type": "f16",
        "gpu_layers": 99,
        "est_vram_gib": 3.2,
    },
)

LOCAL_PRESET_BY_ID: dict[str, dict] = {p["id"]: p for p in LOCAL_PRESETS}


def default_local_port() -> int:
    raw = str(os.environ.get("TEGPU_LOCAL_PORT") or "").strip()
    if raw.isdigit():
        val = int(raw)
        if 1024 <= val <= 65535:
            return val
    return DEFAULT_PORT_FALLBACK


def _is_windows(platform_name: str | None = None) -> bool:
    plat = (platform_name if platform_name is not None else sys.platform).lower()
    return plat.startswith("win") or (platform_name is None and os.name == "nt")


def _os_key(platform_name: str | None = None) -> str:
    plat = (platform_name if platform_name is not None else sys.platform).lower()
    if plat.startswith("win") or (platform_name is None and os.name == "nt"):
        return "windows"
    if plat == "darwin":
        return "macos"
    return "linux"


def _win_creation_flags(*, detached: bool = False, platform_name: str | None = None) -> int:
    if not _is_windows(platform_name):
        return 0
    flags = int(getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000))
    if detached:
        flags |= int(getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200))
    return flags


def state_file_path(override: Path | str | None = None) -> Path:
    if override is not None:
        return Path(override).expanduser()
    env_path = str(os.environ.get("TEGPU_LOCAL_RUNNER_STATE") or "").strip()
    if env_path:
        return Path(env_path).expanduser()
    xdg = str(os.environ.get("XDG_STATE_HOME") or "").strip()
    if xdg:
        return Path(xdg).expanduser() / "tegpu" / "local-runner.json"
    return Path.home() / ".local" / "state" / "tegpu" / "local-runner.json"


def log_file_path(state_path: Path | None = None) -> Path:
    return state_file_path(state_path).with_name("local-runner.log")


def _is_safe_regular_file(path: Path) -> bool:
    try:
        info = path.lstat()
    except OSError:
        return False
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return False
    if not _is_windows() and hasattr(os, "getuid") and info.st_uid != os.getuid():
        return False
    return True


def load_state(state_path: Path | None = None) -> dict | None:
    path = state_file_path(state_path)
    if not _is_safe_regular_file(path):
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def save_state(record: dict, state_path: Path | None = None) -> Path:
    path = state_file_path(state_path)
    if path.is_symlink():
        raise ValueError(f"Refusing to write local runner state to symlink: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    if not _is_windows():
        try:
            os.chmod(path.parent, 0o700)
        except OSError:
            pass
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    if tmp.is_symlink():
        tmp.unlink()
    tmp.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    if not _is_windows():
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
    os.replace(tmp, path)
    return path


def clear_state(state_path: Path | None = None) -> None:
    path = state_file_path(state_path)
    try:
        if path.exists() or path.is_symlink():
            path.unlink()
    except OSError:
        pass


def _read_log_tail(path: Path, max_bytes: int = 4096) -> str:
    try:
        if not path.is_file() or path.is_symlink():
            return ""
        raw = path.read_bytes()
        if len(raw) > max_bytes:
            raw = raw[-max_bytes:]
        return raw.decode("utf-8", errors="replace").strip()
    except OSError:
        return ""


def _managed_module():
    if __package__:
        from . import tegpu_managed as managed
    else:
        import tegpu_managed as managed
    return managed


def detect_local_gpus() -> list[dict]:
    try:
        return list(_managed_module().detect_local_gpus())
    except Exception:
        return []


def has_ssh_overlay() -> bool:
    try:
        overlay = _managed_module().load_local_gpu_overlay()
    except Exception:
        return False
    local_gpus = overlay.get("local_gpus")
    if not isinstance(local_gpus, list):
        return False
    for entry in local_gpus:
        if not isinstance(entry, dict):
            continue
        ctrl = entry.get("controller")
        if isinstance(ctrl, dict) and str(ctrl.get("ssh_target") or "").strip():
            return True
    return False


def describe_gpu(gpu: dict | None) -> str:
    if not isinstance(gpu, dict):
        return "Local GPU"
    try:
        return _managed_module().describe_local_gpu(gpu)
    except Exception:
        return str(gpu.get("label") or gpu.get("gpu_name") or gpu.get("id") or "Local GPU")


def select_primary_gpu(gpus: list[dict] | None = None, gpu_id: str | None = None) -> dict | None:
    rows = list(gpus) if gpus is not None else detect_local_gpus()
    if not rows:
        return None
    if gpu_id:
        want = str(gpu_id).strip().lower()
        for row in rows:
            if str(row.get("id") or "").strip().lower() == want:
                return dict(row)
        raise ValueError(f"Local GPU {gpu_id!r} not found. Available: {', '.join(str(r.get('id')) for r in rows)}")
    # Prefer highest VRAM detected local GPU; preserve order on ties.
    best = max(rows, key=lambda r: float(r.get("vram_gib") or 0.0))
    return dict(best)


def select_local_preset(
    gpu: dict | None = None,
    *,
    vram_gib: float | None = None,
    unified_memory: bool | None = None,
) -> dict:
    """Choose a safe stock GGUF/Ollama preset fitting the detected GPU's VRAM or unified memory."""
    raw_vram = vram_gib
    if raw_vram is None and isinstance(gpu, dict):
        try:
            raw_vram = float(gpu.get("vram_gib") or 0.0)
        except (TypeError, ValueError):
            raw_vram = 0.0
    if raw_vram is None:
        raw_vram = 0.0

    is_unified = bool(unified_memory) if unified_memory is not None else bool((gpu or {}).get("unified_memory"))
    if raw_vram <= 0.0:
        # Unknown VRAM (e.g., sysctl/sysfs unavailable): default safely to the 8 GB tier.
        preset = dict(LOCAL_PRESET_BY_ID["local-8gb"])
        preset["effective_vram_gib"] = 0.0
        preset["detected_vram_gib"] = 0.0
        preset["unified_memory"] = is_unified
        return preset

    # On Apple Silicon unified memory, leave ~15% extra headroom on top of the 75% usable
    # allocation so macOS UI, browser, and editor stay smooth without swap pressure.
    effective_vram = round(raw_vram * 0.85, 2) if is_unified else round(raw_vram, 2)
    chosen = LOCAL_PRESETS[-1]
    for candidate in LOCAL_PRESETS:
        if effective_vram >= float(candidate["min_vram_gib"]):
            chosen = candidate
            break
    preset = dict(chosen)
    preset["effective_vram_gib"] = effective_vram
    preset["detected_vram_gib"] = round(raw_vram, 2)
    preset["unified_memory"] = is_unified
    return preset


def _candidate_binary_paths(engine: str, platform_name: str | None = None) -> list[Path]:
    os_name = _os_key(platform_name)
    home = Path.home()
    if engine == "llama-server":
        if os_name == "windows":
            local_app = Path(os.environ.get("LOCALAPPDATA") or (home / "AppData" / "Local"))
            prog_files = Path(os.environ.get("ProgramFiles") or "C:\\Program Files")
            return [
                local_app / "Microsoft" / "WinGet" / "Links" / "llama-server.exe",
                local_app / "Programs" / "llama.cpp" / "llama-server.exe",
                prog_files / "llama.cpp" / "llama-server.exe",
                home / ".local" / "bin" / "llama-server.exe",
            ]
        if os_name == "macos":
            return [
                Path("/opt/homebrew/bin/llama-server"),
                Path("/usr/local/bin/llama-server"),
                home / ".local" / "bin" / "llama-server",
            ]
        return [
            home / ".local" / "bin" / "llama-server",
            Path("/usr/local/bin/llama-server"),
            Path("/usr/bin/llama-server"),
        ]
    if engine == "ollama":
        if os_name == "windows":
            local_app = Path(os.environ.get("LOCALAPPDATA") or (home / "AppData" / "Local"))
            prog_files = Path(os.environ.get("ProgramFiles") or "C:\\Program Files")
            return [
                local_app / "Programs" / "Ollama" / "ollama.exe",
                prog_files / "Ollama" / "ollama.exe",
                local_app / "Microsoft" / "WinGet" / "Links" / "ollama.exe",
            ]
        if os_name == "macos":
            return [
                Path("/opt/homebrew/bin/ollama"),
                Path("/usr/local/bin/ollama"),
                Path("/Applications/Ollama.app/Contents/Resources/ollama"),
            ]
        return [
            Path("/usr/local/bin/ollama"),
            Path("/usr/bin/ollama"),
            home / ".local" / "bin" / "ollama",
        ]
    return []


def _executable_ok(path: Path, platform_name: str | None = None) -> bool:
    try:
        if not path.is_file():
            return False
        if _is_windows(platform_name):
            return True
        return os.access(path, os.X_OK)
    except OSError:
        return False


def find_engine_binary(engine: str, *, platform_name: str | None = None) -> str | None:
    """Locate stock `llama-server` or `ollama` on PATH, env override, or standard OS locations."""
    env_map = {
        "llama-server": "TEGPU_LLAMA_SERVER_BIN",
        "ollama": "TEGPU_OLLAMA_BIN",
    }
    env_key = env_map.get(engine)
    if env_key:
        override = str(os.environ.get(env_key) or "").strip()
        if override:
            cand = Path(override).expanduser()
            if _executable_ok(cand, platform_name):
                return str(cand)
            return None

    names = [f"{engine}.exe", engine] if _is_windows(platform_name) else [engine]
    for name in names:
        found = shutil.which(name)
        if found:
            return found

    for cand in _candidate_binary_paths(engine, platform_name):
        if _executable_ok(cand, platform_name):
            return str(cand)
    return None


def _tcp_open(host: str, port: int, timeout: float = 0.35) -> bool:
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False


def _http_json(url: str, timeout: float = 2.0) -> tuple[int | None, dict | list | None, str]:
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200))
            raw = resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")
            try:
                data = json.loads(raw) if raw.strip() else {}
            except ValueError:
                data = None
            return status, data, ""
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read(65536).decode("utf-8", errors="replace")
        except Exception:
            pass
        parsed = None
        try:
            parsed = json.loads(body) if body.strip() else None
        except ValueError:
            pass
        return int(exc.code), parsed, str(exc)
    except (urllib.error.URLError, OSError, TimeoutError) as exc:
        return None, None, str(exc)


def probe_endpoint(port: int, *, host: str = "127.0.0.1", timeout: float = 2.0) -> dict:
    """Health-check a local OpenAI-compatible endpoint via `/v1/models` (and `/health` loading hints)."""
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("Local GPU runner only probes loopback endpoints (127.0.0.1).")
    port_i = int(port)
    endpoint_url = f"http://127.0.0.1:{port_i}/v1"

    status, payload, err = _http_json(f"{endpoint_url}/models", timeout=timeout)
    loading = False
    models: list[str] = []
    if status == 200 and isinstance(payload, dict):
        data = payload.get("data")
        if isinstance(data, list):
            for item in data:
                if isinstance(item, dict) and item.get("id"):
                    models.append(str(item["id"]))
        elif isinstance(payload.get("models"), list):
            for item in payload["models"]:
                if isinstance(item, dict) and (item.get("name") or item.get("model")):
                    models.append(str(item.get("name") or item.get("model")))
        return {
            "ok": True,
            "loading": False,
            "port": port_i,
            "endpoint_url": endpoint_url,
            "models": models,
            "status_code": 200,
            "error": "",
        }

    # llama-server returns 503 with {"error": {"message": "Loading model"}} while warming up.
    if status == 503:
        msg = ""
        if isinstance(payload, dict):
            err_obj = payload.get("error")
            if isinstance(err_obj, dict):
                msg = str(err_obj.get("message") or "")
            else:
                msg = str(payload.get("status") or err_obj or "")
        if "load" in msg.lower() or "start" in msg.lower():
            loading = True

    # Secondary check on /health (llama-server exposes /health even if /v1/models is warming up).
    h_status, h_payload, h_err = _http_json(f"http://127.0.0.1:{port_i}/health", timeout=min(timeout, 1.5))
    if h_status == 200:
        st_val = str(h_payload.get("status") or "").lower() if isinstance(h_payload, dict) else ""
        if st_val in ("loading", "loading model", "starting"):
            loading = True
        else:
            return {
                "ok": True,
                "loading": False,
                "port": port_i,
                "endpoint_url": endpoint_url,
                "models": models,
                "status_code": 200,
                "error": "",
            }
    elif h_status == 503:
        loading = True

    return {
        "ok": False,
        "loading": loading,
        "port": port_i,
        "endpoint_url": endpoint_url,
        "models": [],
        "status_code": status or h_status,
        "error": err or h_err or "Endpoint not reachable",
    }


def _identify_running_engine(port: int, timeout: float = 0.8) -> str:
    if port == OLLAMA_DEFAULT_PORT:
        st, data, _ = _http_json(f"http://127.0.0.1:{port}/api/version", timeout=timeout)
        if st == 200 and isinstance(data, dict) and data.get("version"):
            return "ollama"
    st_h, data_h, _ = _http_json(f"http://127.0.0.1:{port}/health", timeout=timeout)
    if st_h == 200 and isinstance(data_h, dict) and "status" in data_h:
        return "llama-server"
    st_o, data_o, _ = _http_json(f"http://127.0.0.1:{port}/api/version", timeout=timeout)
    if st_o == 200 and isinstance(data_o, dict) and data_o.get("version"):
        return "ollama"
    return "openai-compatible"


def detect_running_servers(
    ports: list[int] | tuple[int, ...] | None = None,
    *,
    timeout: float = 1.2,
    state_path: Path | None = None,
) -> list[dict]:
    """Probe loopback ports for already-running OpenAI-compatible local servers."""
    candidates: list[int] = []
    if ports:
        candidates.extend(int(p) for p in ports if isinstance(p, int) and 1 <= p <= 65535)
    st = load_state(state_path)
    if isinstance(st, dict) and isinstance(st.get("port"), int):
        candidates.append(int(st["port"]))
    candidates.append(default_local_port())
    candidates.extend(COMMON_OPENAI_PORTS)

    seen: set[int] = set()
    ordered: list[int] = []
    for p in candidates:
        if 1 <= p <= 65535 and p not in seen:
            seen.add(p)
            ordered.append(p)

    found: list[dict] = []
    for port in ordered:
        if not _tcp_open("127.0.0.1", port, timeout=0.3):
            continue
        probe = probe_endpoint(port, timeout=timeout)
        if probe["ok"]:
            found.append({
                "port": port,
                "endpoint_url": probe["endpoint_url"],
                "engine": _identify_running_engine(port, timeout=min(timeout, 0.8)),
                "models": probe["models"],
                "healthy": True,
            })
    return found


def detect_local_engines(
    *,
    ports: list[int] | tuple[int, ...] | None = None,
    platform_name: str | None = None,
    probe_running: bool = True,
    state_path: Path | None = None,
) -> dict:
    """Detect available local stock inference engines (`llama-server`, `ollama`) and running loopback servers."""
    llama_bin = find_engine_binary("llama-server", platform_name=platform_name)
    ollama_bin = find_engine_binary("ollama", platform_name=platform_name)
    running = detect_running_servers(ports=ports, state_path=state_path) if probe_running else []

    preferred = None
    if any(srv.get("models") for srv in running):
        preferred = "attach"
    elif llama_bin:
        preferred = "llama-server"
    elif ollama_bin:
        preferred = "ollama"
    elif running:
        preferred = "attach"

    return {
        "llama_server": {"available": bool(llama_bin), "path": llama_bin, "engine": "llama-server"},
        "ollama": {"available": bool(ollama_bin), "path": ollama_bin, "engine": "ollama"},
        "running_servers": running,
        "preferred_engine": preferred,
    }


def install_guidance(gpu: dict | None = None, *, platform_name: str | None = None) -> dict:
    """Return crisp, actionable 1-command install guidance tailored to the user's OS & GPU vendor."""
    os_name = _os_key(platform_name)
    vendor = str((gpu or {}).get("vendor") or "").strip().lower()
    backend = str((gpu or {}).get("backend") or "").strip().lower()
    if not vendor:
        if os_name == "macos" and _platform.machine().lower() in ("arm64", "aarch64"):
            vendor, backend = "apple", "metal"
        else:
            vendor, backend = "unknown", "cpu"
    if not backend:
        backend = {"nvidia": "cuda", "amd": "rocm", "apple": "metal"}.get(vendor, "cpu")

    gpu_text = describe_gpu(gpu) if gpu else f"{os_name.title()} local machine"
    commands: list[dict] = []

    if os_name == "macos":
        commands = [
            {
                "engine": "llama-server",
                "label": "llama.cpp (Apple Metal native via Homebrew)",
                "command": "brew install llama.cpp",
            },
            {
                "engine": "ollama",
                "label": "Ollama (Apple Metal native via Homebrew)",
                "command": "brew install --cask ollama",
            },
        ]
        note = "Apple Silicon Metal GPU acceleration works out of the box with both engines."
    elif os_name == "windows":
        accel = "NVIDIA CUDA" if vendor == "nvidia" else ("AMD Vulkan/ROCm" if vendor == "amd" else "GPU")
        commands = [
            {
                "engine": "llama-server",
                "label": f"llama.cpp ({accel} via WinGet)",
                "command": "winget install ggml.llamacpp",
            },
            {
                "engine": "ollama",
                "label": f"Ollama ({accel} auto-detected via WinGet)",
                "command": "winget install Ollama.Ollama",
            },
        ]
        note = (
            "After installing, re-run `instance-manager local start` (or re-open Instance Manager) — "
            "no SSH or Linux systemd required."
        )
    else:
        if vendor == "nvidia":
            llama_lbl = "llama.cpp (CUDA release or Homebrew)"
            llama_cmd = "brew install llama.cpp  # or CUDA binary: https://github.com/ggml-org/llama.cpp/releases"
            ollama_lbl = "Ollama (auto-configures NVIDIA CUDA)"
        elif vendor == "amd":
            llama_lbl = f"llama.cpp (AMD {backend.upper() or 'ROCm/Vulkan'} release)"
            llama_cmd = "brew install llama.cpp  # or ROCm/Vulkan binary: https://github.com/ggml-org/llama.cpp/releases"
            ollama_lbl = f"Ollama (AMD {backend.upper() or 'ROCm'} acceleration)"
        else:
            llama_lbl = "llama.cpp (Homebrew or GitHub release)"
            llama_cmd = "brew install llama.cpp  # or binary: https://github.com/ggml-org/llama.cpp/releases"
            ollama_lbl = "Ollama (Linux one-line installer)"
        commands = [
            {
                "engine": "ollama",
                "label": ollama_lbl,
                "command": "curl -fsSL https://ollama.com/install.sh | sh",
            },
            {
                "engine": "llama-server",
                "label": llama_lbl,
                "command": llama_cmd,
            },
        ]
        note = "Install either engine, then run `instance-manager local start`."

    primary = commands[0]["command"]
    lines = [
        f"No local model engine found (`llama-server` or `ollama`) for {gpu_text}.",
        "Install one with a single command:",
    ]
    for item in commands:
        lines.append(f"  • {item['label']}: {item['command']}")
    lines.append(note)

    return {
        "os": os_name,
        "vendor": vendor,
        "backend": backend,
        "primary_command": primary,
        "commands": commands,
        "note": note,
        "summary": "\n".join(lines),
    }


def pid_alive(pid: int, *, platform_name: str | None = None) -> bool:
    """Return True if process `pid` is currently running (Win32 and POSIX safe)."""
    try:
        pid_i = int(pid)
    except (TypeError, ValueError):
        return False
    if pid_i <= 0:
        return False

    if _is_windows(platform_name):
        # Avoid POSIX os.kill(pid, 0) on Windows; query Win32 kernel32 first.
        try:
            kernel32 = getattr(ctypes, "windll", None)
            if kernel32 is not None:
                k32 = kernel32.kernel32
                process_query_limited = 0x1000
                still_active = 259
                handle = k32.OpenProcess(process_query_limited, False, pid_i)
                if not handle:
                    return False
                try:
                    exit_code = ctypes.c_ulong()
                    if k32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                        return int(exit_code.value) == still_active
                    return False
                finally:
                    k32.CloseHandle(handle)
        except Exception:
            pass
        try:
            res = subprocess.run(
                ["tasklist", "/FI", f"PID eq {pid_i}", "/NH"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=5,
                creationflags=_win_creation_flags(platform_name=platform_name),
            )
            return str(pid_i) in (res.stdout or "")
        except (OSError, subprocess.SubprocessError):
            return False

    try:
        os.kill(pid_i, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _terminate_process(
    pid: int,
    *,
    pgid: int | None = None,
    grace_s: float = 6.0,
    platform_name: str | None = None,
) -> bool:
    """Cleanly stop a managed background server process (Win32 tree-kill / POSIX process group)."""
    pid_i = int(pid)
    if not pid_alive(pid_i, platform_name=platform_name):
        return True

    if _is_windows(platform_name):
        flags = _win_creation_flags(platform_name=platform_name)
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid_i), "/T"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
                creationflags=flags,
            )
        except (OSError, subprocess.SubprocessError):
            try:
                os.kill(pid_i, signal.SIGTERM)
            except OSError:
                pass
        deadline = time.monotonic() + max(0.2, grace_s)
        while time.monotonic() < deadline:
            if not pid_alive(pid_i, platform_name=platform_name):
                return True
            time.sleep(0.2)
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid_i), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
                creationflags=flags,
            )
        except (OSError, subprocess.SubprocessError):
            try:
                os.kill(pid_i, signal.SIGTERM)
            except OSError:
                pass
        time.sleep(0.25)
        return not pid_alive(pid_i, platform_name=platform_name)

    target_pgid = int(pgid) if isinstance(pgid, int) and pgid > 0 else pid_i
    sigterm = getattr(signal, "SIGTERM", 15)
    sigkill = getattr(signal, "SIGKILL", sigterm)

    def _send(sig: int) -> None:
        if hasattr(os, "killpg"):
            try:
                os.killpg(target_pgid, sig)
                return
            except ProcessLookupError:
                pass
            except PermissionError:
                pass
            except OSError:
                pass
        try:
            os.kill(pid_i, sig)
        except OSError:
            pass

    _send(sigterm)
    deadline = time.monotonic() + max(0.2, grace_s)
    while time.monotonic() < deadline:
        if not pid_alive(pid_i, platform_name=platform_name):
            return True
        time.sleep(0.15)
    _send(sigkill)
    kill_deadline = time.monotonic() + 2.0
    while time.monotonic() < kill_deadline:
        if not pid_alive(pid_i, platform_name=platform_name):
            return True
        time.sleep(0.1)
    return not pid_alive(pid_i, platform_name=platform_name)


def _spawn_background(
    argv: list[str],
    *,
    log_path: Path,
    env: dict[str, str] | None = None,
    platform_name: str | None = None,
) -> subprocess.Popen:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    kwargs: dict = {
        "stdin": subprocess.DEVNULL,
        "close_fds": True,
        "env": env if env is not None else os.environ.copy(),
    }
    if _is_windows(platform_name):
        kwargs["creationflags"] = _win_creation_flags(detached=True, platform_name=platform_name)
    else:
        kwargs["start_new_session"] = True
    with log_path.open("ab") as log_fp:
        kwargs["stdout"] = log_fp
        kwargs["stderr"] = subprocess.STDOUT
        return subprocess.Popen(argv, **kwargs)


def _build_llama_server_cmd(
    binary: str,
    *,
    model: str,
    port: int,
    ctx: int,
    slots: int,
    gpu_layers: int = 99,
    kv_type: str = "f16",
) -> list[str]:
    cmd = [
        str(binary),
        "--host",
        "127.0.0.1",
        "--port",
        str(int(port)),
        "--ctx-size",
        str(int(ctx)),
        "--parallel",
        str(max(1, int(slots))),
        "--n-gpu-layers",
        str(int(gpu_layers)),
    ]
    kv = str(kv_type or "f16").strip().lower()
    if kv != "f16" and kv in ALLOWED_KV_TYPES:
        cmd.extend(["--cache-type-k", kv, "--cache-type-v", kv])
    model_str = str(model).strip()
    if model_str.lower().endswith(".gguf") or Path(model_str).expanduser().is_file():
        cmd.extend(["-m", str(Path(model_str).expanduser())])
    else:
        cmd.extend(["-hf", model_str])
    return cmd


def _ollama_model_present(models: list[str], target: str) -> str | None:
    want = str(target or "").strip().lower()
    if not want:
        return models[0] if models else None
    want_base = want.split(":", 1)[0]
    for m in models:
        ml = str(m).strip().lower()
        if ml == want or (":" not in want and ml == f"{want}:latest"):
            return str(m)
    for m in models:
        ml = str(m).strip().lower()
        if ":" not in want and ml.split(":", 1)[0] == want_base:
            return str(m)
    return None


def _run_ollama_pull(
    ollama_bin: str,
    model: str,
    *,
    port: int,
    on_progress=None,
    cancel_event=None,
    timeout: float = 1800.0,
    platform_name: str | None = None,
) -> dict:
    env = os.environ.copy()
    env["OLLAMA_HOST"] = f"127.0.0.1:{int(port)}"
    _emit_progress(on_progress, "downloading_weights", 45, f"Pulling Ollama model {model}...")
    kwargs: dict = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.STDOUT,
        "text": True,
        "env": env,
    }
    if _is_windows(platform_name):
        kwargs["creationflags"] = _win_creation_flags(platform_name=platform_name)
    proc = subprocess.Popen([str(ollama_bin), "pull", str(model)], **kwargs)
    deadline = time.monotonic() + timeout
    tail: list[str] = []
    try:
        while proc.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                proc.terminate()
                return {"ok": False, "cancelled": True, "code": "CANCELLED", "error": "Model pull cancelled."}
            if time.monotonic() > deadline:
                proc.terminate()
                return {"ok": False, "code": "PULL_TIMEOUT", "error": f"Timed out pulling {model} via Ollama."}
            time.sleep(0.25)
        out = proc.stdout.read() if proc.stdout else ""
        if out:
            tail = [ln.strip() for ln in out.splitlines() if ln.strip()][-8:]
        if proc.returncode != 0:
            return {
                "ok": False,
                "code": "OLLAMA_PULL_FAILED",
                "exit_code": proc.returncode,
                "error": f"Ollama failed to pull {model} (exit {proc.returncode})." + (f" {tail[-1]}" if tail else ""),
            }
        return {"ok": True}
    finally:
        if proc.stdout:
            try:
                proc.stdout.close()
            except OSError:
                pass


def _emit_progress(on_progress, stage: str, pct: int, message: str) -> None:
    if not callable(on_progress):
        return
    try:
        on_progress(stage, pct, message, {"stage": stage, "pct": pct})
    except TypeError:
        try:
            on_progress(stage, pct, message)
        except Exception:
            pass
    except Exception:
        pass


def active_endpoint_port(default_port: int | None = None, *, state_path: Path | None = None) -> int:
    """Return the active loopback port tracked by local-runner state, else default_local_port()."""
    st = load_state(state_path)
    if isinstance(st, dict) and isinstance(st.get("port"), int):
        port = int(st["port"])
        if 1 <= port <= 65535:
            if not st.get("managed"):
                return port
            if isinstance(st.get("pid"), int) and pid_alive(int(st["pid"])):
                return port
    return int(default_port) if default_port is not None else default_local_port()


def start_local_server(
    *,
    gpu: dict | None = None,
    gpu_id: str | None = None,
    engine: str = "auto",
    model: str | None = None,
    port: int | None = None,
    ctx: int | None = None,
    slots: int | None = None,
    kv_type: str | None = None,
    wait_timeout: float = 120.0,
    pull_if_missing: bool = True,
    on_progress=None,
    cancel_event=None,
    state_path: Path | None = None,
    platform_name: str | None = None,
) -> dict:
    """Start or attach to a native local GPU model server without SSH or systemd."""
    eng_req = str(engine or "auto").strip().lower()
    if eng_req not in ALLOWED_ENGINES:
        return {"ok": False, "code": "INVALID_ENGINE", "error": f"Unknown local engine {engine!r}. Choose: {', '.join(ALLOWED_ENGINES)}."}

    req_port = int(port) if port is not None else default_local_port()
    if not (1024 <= req_port <= 65535):
        return {"ok": False, "code": "INVALID_PORT", "error": f"Port must be between 1024 and 65535 (got {req_port})."}

    if kv_type is not None:
        kv_norm = str(kv_type).strip().lower()
        if kv_norm not in ALLOWED_KV_TYPES:
            return {"ok": False, "code": "INVALID_KV_TYPE", "error": f"Unsupported KV cache type {kv_type!r}."}
    else:
        kv_norm = None

    gpus = [dict(gpu)] if isinstance(gpu, dict) else detect_local_gpus()
    selected_gpu = dict(gpu) if isinstance(gpu, dict) else select_primary_gpu(gpus, gpu_id=gpu_id)
    preset = select_local_preset(selected_gpu)

    eff_ctx = int(ctx) if ctx is not None and int(ctx) >= 512 else int(preset["ctx"])
    eff_slots = max(1, min(64, int(slots))) if slots is not None and int(slots) >= 1 else int(preset["slots"])
    eff_kv = kv_norm or str(preset["kv_type"])
    gpu_layers = int(preset.get("gpu_layers", 99))

    # 1. Reuse already-tracked healthy server when compatible.
    existing = load_state(state_path)
    if isinstance(existing, dict) and isinstance(existing.get("port"), int):
        ex_port = int(existing["port"])
        ex_managed = bool(existing.get("managed"))
        ex_pid = existing.get("pid")
        alive_ok = (not ex_managed) or (isinstance(ex_pid, int) and pid_alive(ex_pid, platform_name=platform_name))
        same_engine = eng_req in ("auto", "attach") or existing.get("engine") == eng_req
        same_port = port is None or ex_port == req_port
        same_model = not model or str(existing.get("model") or "") == str(model) or str(existing.get("served_model") or "") == str(model)
        if alive_ok and same_engine and same_port and same_model:
            pr = probe_endpoint(ex_port, timeout=2.0)
            if pr["ok"] and (pr["models"] or existing.get("served_model")):
                served = pr["models"][0] if pr["models"] else str(existing.get("served_model") or existing.get("model") or "")
                _emit_progress(on_progress, "done", 100, f"Local GPU server ready at {pr['endpoint_url']}")
                return {
                    "ok": True,
                    "reused": True,
                    "managed": ex_managed,
                    "engine": str(existing.get("engine") or "attached"),
                    "pid": ex_pid,
                    "port": ex_port,
                    "endpoint_url": pr["endpoint_url"],
                    "model": str(existing.get("model") or served),
                    "served_model": served,
                    "models": pr["models"],
                    "preset": preset,
                    "preset_id": str(existing.get("preset_id") or preset["id"]),
                    "ctx": int(existing.get("ctx") or eff_ctx),
                    "slots": int(existing.get("slots") or eff_slots),
                    "kv_type": str(existing.get("kv_type") or eff_kv),
                    "gpu": selected_gpu or existing.get("gpu"),
                    "message": f"Reusing running local server ({existing.get('engine')}) at {pr['endpoint_url']}.",
                }

    # 2. Detect available engines & running OpenAI-compatible loopback servers.
    _emit_progress(on_progress, "starting_server", 15, "Checking local GPU engines (llama-server, Ollama, local endpoints)...")
    probe_ports = [req_port]
    if port is None:
        probe_ports.extend(COMMON_OPENAI_PORTS)
    engines = detect_local_engines(ports=probe_ports, platform_name=platform_name, probe_running=True, state_path=state_path)
    running_servers = engines["running_servers"]

    wants_gguf_file = bool(model and (str(model).lower().endswith(".gguf") or Path(str(model)).expanduser().is_file()))

    # 3. Attach to an already-running OpenAI-compatible server on 127.0.0.1 when appropriate.
    if eng_req in ("auto", "attach") and not wants_gguf_file:
        attached_srv = None
        for srv in running_servers:
            if port is not None and srv["port"] != req_port:
                continue
            if srv.get("models"):
                if model:
                    matched = _ollama_model_present(srv["models"], model)
                    if matched:
                        attached_srv = (srv, matched)
                        break
                else:
                    attached_srv = (srv, srv["models"][0])
                    break
        if attached_srv is not None:
            srv, served_id = attached_srv
            record = {
                "schema": 1,
                "managed": False,
                "engine": srv["engine"],
                "binary": None,
                "pid": None,
                "pgid": None,
                "port": int(srv["port"]),
                "host": "127.0.0.1",
                "endpoint_url": srv["endpoint_url"],
                "model": served_id,
                "served_model": served_id,
                "preset_id": preset["id"],
                "ctx": eff_ctx,
                "slots": eff_slots,
                "kv_type": eff_kv,
                "gpu": selected_gpu,
                "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            save_state(record, state_path)
            _emit_progress(on_progress, "done", 100, f"Attached to running {srv['engine']} at {srv['endpoint_url']}")
            return {
                "ok": True,
                "reused": True,
                "managed": False,
                "engine": srv["engine"],
                "pid": None,
                "port": int(srv["port"]),
                "endpoint_url": srv["endpoint_url"],
                "model": served_id,
                "served_model": served_id,
                "models": srv["models"],
                "preset": preset,
                "preset_id": preset["id"],
                "ctx": eff_ctx,
                "slots": eff_slots,
                "kv_type": eff_kv,
                "gpu": selected_gpu,
                "message": f"Attached to running local {srv['engine']} server at {srv['endpoint_url']} ({served_id}).",
            }
        if eng_req == "attach":
            return {
                "ok": False,
                "code": "NO_RUNNING_LOCAL_SERVER",
                "gpu": selected_gpu,
                "preset": preset,
                "engines": engines,
                "error": "No running local OpenAI-compatible server found on 127.0.0.1 with a loaded model.",
            }

    # 4. Require a detected local GPU before launching a new local model server.
    if selected_gpu is None:
        return {
            "ok": False,
            "code": "NO_LOCAL_GPU",
            "gpu": None,
            "preset": preset,
            "engines": engines,
            "error": (
                "No local GPU (NVIDIA CUDA, AMD ROCm/Vulkan, or Apple Silicon Metal) was detected on this machine. "
                "Start an existing OpenAI-compatible server on 127.0.0.1, or use Colab / ToolsEnabled GPU Rentals."
            ),
        }

    # 5. Choose engine to spawn.
    llama_bin = engines["llama_server"]["path"]
    ollama_bin = engines["ollama"]["path"]

    chosen_engine = None
    if eng_req == "llama-server" or wants_gguf_file:
        chosen_engine = "llama-server" if llama_bin else None
    elif eng_req == "ollama":
        chosen_engine = "ollama" if ollama_bin else None
    else:
        if llama_bin:
            chosen_engine = "llama-server"
        elif ollama_bin:
            chosen_engine = "ollama"

    if chosen_engine is None:
        guidance = install_guidance(selected_gpu, platform_name=platform_name)
        return {
            "ok": False,
            "code": "NO_LOCAL_ENGINE",
            "gpu": selected_gpu,
            "preset": preset,
            "engines": engines,
            "install_guidance": guidance,
            "error": guidance["summary"],
        }

    # 5b. Stop any conflicting managed local server bound to the target port before starting a new one.
    target_spawn_port = req_port if chosen_engine == "llama-server" else (int(port) if port is not None else OLLAMA_DEFAULT_PORT)
    if isinstance(existing, dict) and existing.get("managed") and existing.get("port") == target_spawn_port:
        ex_pid = existing.get("pid")
        if isinstance(ex_pid, int) and pid_alive(ex_pid, platform_name=platform_name):
            stop_local_server(state_path=state_path, platform_name=platform_name)

    # 6. Launch `llama-server`.
    if chosen_engine == "llama-server":
        model_spec = str(model or preset["hf_repo"]).strip()
        if model_spec.lower().endswith(".gguf"):
            gguf_path = Path(model_spec).expanduser()
            if not gguf_path.is_file():
                return {
                    "ok": False,
                    "code": "MODEL_FILE_NOT_FOUND",
                    "gpu": selected_gpu,
                    "preset": preset,
                    "error": f"Local GGUF file not found: {gguf_path}",
                }
        argv = _build_llama_server_cmd(
            str(llama_bin),
            model=model_spec,
            port=req_port,
            ctx=eff_ctx,
            slots=eff_slots,
            gpu_layers=gpu_layers,
            kv_type=eff_kv,
        )
        lpath = log_file_path(state_path)
        _emit_progress(on_progress, "starting_server", 35, f"Starting llama-server on 127.0.0.1:{req_port} ({preset['label']})...")
        try:
            proc = _spawn_background(argv, log_path=lpath, platform_name=platform_name)
        except OSError as exc:
            return {
                "ok": False,
                "code": "LOCAL_LAUNCH_FAILED",
                "gpu": selected_gpu,
                "preset": preset,
                "error": f"Failed to start llama-server ({llama_bin}): {exc}",
            }

        pgid = proc.pid if not _is_windows(platform_name) else None
        deadline = time.monotonic() + max(1.0, float(wait_timeout))
        last_probe: dict = {}
        while time.monotonic() < deadline:
            if cancel_event is not None and cancel_event.is_set():
                _terminate_process(proc.pid, pgid=pgid, grace_s=3.0, platform_name=platform_name)
                return {"ok": False, "cancelled": True, "code": "CANCELLED", "error": "Local server start cancelled."}
            rc = proc.poll()
            if rc is not None:
                tail = _read_log_tail(lpath)
                return {
                    "ok": False,
                    "code": "LOCAL_SERVER_EXITED",
                    "exit_code": rc,
                    "log_tail": tail,
                    "gpu": selected_gpu,
                    "preset": preset,
                    "error": f"llama-server exited with code {rc} before becoming ready." + (f"\n{tail[-300:]}" if tail else ""),
                }
            last_probe = probe_endpoint(req_port, timeout=2.0)
            if last_probe.get("ok"):
                served = last_probe["models"][0] if last_probe.get("models") else model_spec
                record = {
                    "schema": 1,
                    "managed": True,
                    "engine": "llama-server",
                    "binary": str(llama_bin),
                    "pid": int(proc.pid),
                    "pgid": pgid,
                    "port": req_port,
                    "host": "127.0.0.1",
                    "endpoint_url": last_probe["endpoint_url"],
                    "model": model_spec,
                    "served_model": served,
                    "preset_id": preset["id"],
                    "ctx": eff_ctx,
                    "slots": eff_slots,
                    "kv_type": eff_kv,
                    "gpu": selected_gpu,
                    "log_path": str(lpath),
                    "command": argv,
                    "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                }
                save_state(record, state_path)
                _emit_progress(on_progress, "done", 100, f"Local llama-server ready at {last_probe['endpoint_url']}")
                return {
                    "ok": True,
                    "reused": False,
                    "managed": True,
                    "engine": "llama-server",
                    "pid": int(proc.pid),
                    "port": req_port,
                    "endpoint_url": last_probe["endpoint_url"],
                    "model": model_spec,
                    "served_model": served,
                    "models": last_probe["models"],
                    "preset": preset,
                    "preset_id": preset["id"],
                    "ctx": eff_ctx,
                    "slots": eff_slots,
                    "kv_type": eff_kv,
                    "gpu": selected_gpu,
                    "log_path": str(lpath),
                    "message": f"Started local llama-server on {last_probe['endpoint_url']} ({served}).",
                }
            if last_probe.get("loading"):
                _emit_progress(on_progress, "starting_server", 65, f"Loading {preset['model_label']} onto {describe_gpu(selected_gpu)}...")
            time.sleep(0.35)

        _terminate_process(proc.pid, pgid=pgid, grace_s=3.0, platform_name=platform_name)
        return {
            "ok": False,
            "code": "LOCAL_SERVER_TIMEOUT",
            "gpu": selected_gpu,
            "preset": preset,
            "log_tail": _read_log_tail(lpath),
            "error": f"Timed out after {int(wait_timeout)}s waiting for llama-server on 127.0.0.1:{req_port}/v1/models.",
        }

    # 7. Launch or attach to `ollama`.
    ollama_port = int(port) if port is not None else OLLAMA_DEFAULT_PORT
    ollama_model = str(model or preset["ollama_model"]).strip()
    managed_ollama = False
    proc = None
    pgid = None
    lpath = log_file_path(state_path)

    pr = probe_endpoint(ollama_port, timeout=1.5)
    if not pr["ok"]:
        _emit_progress(on_progress, "starting_server", 30, f"Starting local Ollama server on 127.0.0.1:{ollama_port}...")
        oenv = os.environ.copy()
        oenv["OLLAMA_HOST"] = f"127.0.0.1:{ollama_port}"
        try:
            proc = _spawn_background([str(ollama_bin), "serve"], log_path=lpath, env=oenv, platform_name=platform_name)
        except OSError as exc:
            return {
                "ok": False,
                "code": "LOCAL_LAUNCH_FAILED",
                "gpu": selected_gpu,
                "preset": preset,
                "error": f"Failed to start Ollama ({ollama_bin}): {exc}",
            }
        managed_ollama = True
        pgid = proc.pid if not _is_windows(platform_name) else None
        ready_deadline = time.monotonic() + min(30.0, max(2.0, float(wait_timeout)))
        while time.monotonic() < ready_deadline:
            if cancel_event is not None and cancel_event.is_set():
                _terminate_process(proc.pid, pgid=pgid, grace_s=3.0, platform_name=platform_name)
                return {"ok": False, "cancelled": True, "code": "CANCELLED", "error": "Ollama start cancelled."}
            if proc.poll() is not None:
                return {
                    "ok": False,
                    "code": "LOCAL_SERVER_EXITED",
                    "exit_code": proc.returncode,
                    "log_tail": _read_log_tail(lpath),
                    "gpu": selected_gpu,
                    "preset": preset,
                    "error": f"ollama serve exited with code {proc.returncode}.",
                }
            pr = probe_endpoint(ollama_port, timeout=1.5)
            if pr["ok"]:
                break
            time.sleep(0.3)
        if not pr["ok"]:
            _terminate_process(proc.pid, pgid=pgid, grace_s=3.0, platform_name=platform_name)
            return {
                "ok": False,
                "code": "LOCAL_SERVER_TIMEOUT",
                "gpu": selected_gpu,
                "preset": preset,
                "error": f"Timed out waiting for Ollama on 127.0.0.1:{ollama_port}/v1/models.",
            }

    matched_model = _ollama_model_present(pr.get("models") or [], ollama_model)
    if not matched_model:
        if not pull_if_missing:
            if managed_ollama and proc is not None:
                _terminate_process(proc.pid, pgid=pgid, grace_s=3.0, platform_name=platform_name)
            return {
                "ok": False,
                "code": "MODEL_NOT_PULLED",
                "gpu": selected_gpu,
                "preset": preset,
                "error": f"Ollama model {ollama_model!r} is not pulled yet. Run `ollama pull {ollama_model}` or omit --no-pull.",
            }
        pull_res = _run_ollama_pull(
            str(ollama_bin),
            ollama_model,
            port=ollama_port,
            on_progress=on_progress,
            cancel_event=cancel_event,
            platform_name=platform_name,
        )
        if not pull_res.get("ok"):
            if managed_ollama and proc is not None:
                _terminate_process(proc.pid, pgid=pgid, grace_s=3.0, platform_name=platform_name)
            return {**pull_res, "gpu": selected_gpu, "preset": preset}
        pr = probe_endpoint(ollama_port, timeout=2.0)
        matched_model = _ollama_model_present(pr.get("models") or [], ollama_model) or ollama_model

    record = {
        "schema": 1,
        "managed": managed_ollama,
        "engine": "ollama",
        "binary": str(ollama_bin),
        "pid": int(proc.pid) if proc is not None else None,
        "pgid": pgid,
        "port": ollama_port,
        "host": "127.0.0.1",
        "endpoint_url": pr["endpoint_url"],
        "model": ollama_model,
        "served_model": matched_model,
        "preset_id": preset["id"],
        "ctx": eff_ctx,
        "slots": eff_slots,
        "kv_type": eff_kv,
        "gpu": selected_gpu,
        "log_path": str(lpath) if managed_ollama else None,
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    save_state(record, state_path)
    _emit_progress(on_progress, "done", 100, f"Local Ollama ready at {pr['endpoint_url']} ({matched_model})")
    return {
        "ok": True,
        "reused": not managed_ollama,
        "managed": managed_ollama,
        "engine": "ollama",
        "pid": int(proc.pid) if proc is not None else None,
        "port": ollama_port,
        "endpoint_url": pr["endpoint_url"],
        "model": ollama_model,
        "served_model": matched_model,
        "models": pr.get("models") or [matched_model],
        "preset": preset,
        "preset_id": preset["id"],
        "ctx": eff_ctx,
        "slots": eff_slots,
        "kv_type": eff_kv,
        "gpu": selected_gpu,
        "message": f"Local Ollama ready at {pr['endpoint_url']} ({matched_model}).",
    }


def local_runner_status(
    *,
    port: int | None = None,
    state_path: Path | None = None,
    platform_name: str | None = None,
    include_engines: bool = True,
) -> dict:
    """Report current native local GPU runner status, detected GPUs, preset, and engines."""
    gpus = detect_local_gpus()
    primary_gpu = select_primary_gpu(gpus)
    preset = select_local_preset(primary_gpu)
    ssh_overlay = has_ssh_overlay()
    state = load_state(state_path)

    running = False
    healthy = False
    stale_state = False
    managed = False
    engine = None
    pid = None
    active_port = int(port) if port is not None else default_local_port()
    endpoint_url = f"http://127.0.0.1:{active_port}/v1"
    model = None
    models: list[str] = []

    if isinstance(state, dict):
        managed = bool(state.get("managed"))
        engine = state.get("engine")
        pid = state.get("pid") if isinstance(state.get("pid"), int) else None
        if isinstance(state.get("port"), int):
            active_port = int(state["port"])
            endpoint_url = f"http://127.0.0.1:{active_port}/v1"
        model = state.get("served_model") or state.get("model")
        alive = (not managed) or (pid is not None and pid_alive(pid, platform_name=platform_name))
        pr = probe_endpoint(active_port, timeout=1.5) if alive else {"ok": False, "models": []}
        if alive and pr["ok"]:
            running = True
            healthy = True
            models = list(pr.get("models") or [])
            if not model and models:
                model = models[0]
        elif managed and not alive:
            stale_state = True

    engines = (
        detect_local_engines(
            ports=[active_port, *COMMON_OPENAI_PORTS],
            platform_name=platform_name,
            probe_running=True,
            state_path=state_path,
        )
        if include_engines
        else None
    )

    if not running and isinstance(engines, dict):
        for srv in engines.get("running_servers") or ():
            if port is not None and srv["port"] != int(port):
                continue
            running = True
            healthy = True
            managed = False
            engine = srv["engine"]
            active_port = int(srv["port"])
            endpoint_url = srv["endpoint_url"]
            models = list(srv.get("models") or [])
            model = models[0] if models else None
            break

    guidance = None
    if isinstance(engines, dict) and not running:
        if not engines["llama_server"]["available"] and not engines["ollama"]["available"]:
            guidance = install_guidance(primary_gpu, platform_name=platform_name)

    return {
        "ok": True,
        "running": running,
        "healthy": healthy,
        "managed": managed,
        "stale_state": stale_state,
        "ssh_overlay": ssh_overlay,
        "engine": engine,
        "pid": pid if running else None,
        "port": active_port,
        "endpoint_url": endpoint_url,
        "model": model,
        "models": models,
        "preset_id": (state or {}).get("preset_id") or preset["id"],
        "ctx": (state or {}).get("ctx") or preset["ctx"],
        "slots": (state or {}).get("slots") or preset["slots"],
        "kv_type": (state or {}).get("kv_type") or preset["kv_type"],
        "recommended_preset": preset,
        "gpu": primary_gpu,
        "gpus": gpus,
        "engines": engines,
        "install_guidance": guidance,
    }


def stop_local_server(
    *,
    state_path: Path | None = None,
    grace_s: float = 6.0,
    platform_name: str | None = None,
) -> dict:
    """Cleanly stop the tracked native local GPU server (or detach if unmanaged)."""
    state = load_state(state_path)
    if not isinstance(state, dict):
        return {
            "ok": True,
            "stopped": False,
            "already_stopped": True,
            "detached": False,
            "managed": False,
            "message": "No local GPU server is currently tracked.",
        }

    managed = bool(state.get("managed"))
    engine = str(state.get("engine") or "local")
    port = state.get("port")
    pid = state.get("pid")
    pgid = state.get("pgid") if isinstance(state.get("pgid"), int) else None

    if not managed:
        clear_state(state_path)
        return {
            "ok": True,
            "stopped": False,
            "already_stopped": False,
            "detached": True,
            "managed": False,
            "engine": engine,
            "port": port,
            "message": f"Detached from external local {engine} server on :{port} (left running).",
        }

    if not isinstance(pid, int) or not pid_alive(pid, platform_name=platform_name):
        clear_state(state_path)
        return {
            "ok": True,
            "stopped": False,
            "already_stopped": True,
            "detached": False,
            "managed": True,
            "engine": engine,
            "pid": pid,
            "port": port,
            "message": f"Local {engine} server (PID {pid}) was already stopped; cleaned up state.",
        }

    terminated = _terminate_process(pid, pgid=pgid, grace_s=grace_s, platform_name=platform_name)
    if terminated:
        clear_state(state_path)
        return {
            "ok": True,
            "stopped": True,
            "already_stopped": False,
            "detached": False,
            "managed": True,
            "engine": engine,
            "pid": pid,
            "port": port,
            "message": f"Stopped local {engine} server (PID {pid}, :{port}).",
        }
    return {
        "ok": False,
        "stopped": False,
        "already_stopped": False,
        "detached": False,
        "managed": True,
        "engine": engine,
        "pid": pid,
        "port": port,
        "code": "LOCAL_STOP_FAILED",
        "error": f"Could not confirm termination of local {engine} server (PID {pid}).",
    }


def snapshot_summary(*, state_path: Path | None = None) -> dict:
    """Privacy-safe summary (zero host filesystem paths) for `unified_snapshot()`."""
    st = load_state(state_path)
    running = False
    engine = None
    port = default_local_port()
    model = None
    managed = False
    if isinstance(st, dict) and isinstance(st.get("port"), int):
        port = int(st["port"])
        managed = bool(st.get("managed"))
        pid = st.get("pid")
        alive = (not managed) or (isinstance(pid, int) and pid_alive(pid))
        if alive and _tcp_open("127.0.0.1", port, timeout=0.25):
            pr = probe_endpoint(port, timeout=1.0)
            if pr["ok"]:
                running = True
                engine = st.get("engine")
                model = (pr["models"][0] if pr["models"] else None) or st.get("served_model") or st.get("model")
    avail = []
    if find_engine_binary("llama-server"):
        avail.append("llama-server")
    if find_engine_binary("ollama"):
        avail.append("ollama")
    return {
        "running": running,
        "managed": managed,
        "engine": engine,
        "port": port if running else None,
        "endpoint_url": f"http://127.0.0.1:{port}/v1" if running else None,
        "model": model,
        "available_engines": avail,
    }


def format_status_text(st: dict) -> str:
    lines: list[str] = []
    gpus = st.get("gpus") or []
    if gpus:
        lines.append(f"Local GPUs ({len(gpus)} detected):")
        for g in gpus:
            lines.append(f"  • {g.get('id')}  {describe_gpu(g)}")
    else:
        lines.append("Local GPUs: none detected")

    if st.get("running"):
        mode = "managed" if st.get("managed") else "attached"
        pid_txt = f" · PID {st['pid']}" if st.get("pid") else ""
        model_txt = st.get("model") or "(no model loaded)"
        lines.append(f"Server: running ({st.get('engine')} · {mode}{pid_txt})")
        lines.append(f"  Endpoint: {st.get('endpoint_url')}")
        lines.append(f"  Model:    {model_txt}")
    else:
        lines.append("Server: stopped")
        rec = st.get("recommended_preset")
        if isinstance(rec, dict):
            lines.append(f"  Recommended preset: {rec.get('id')} — {rec.get('label')}")

    engines = st.get("engines")
    if isinstance(engines, dict):
        avail = [name for key, name in (("llama_server", "llama-server"), ("ollama", "ollama")) if engines.get(key, {}).get("available")]
        lines.append(f"Engines: {', '.join(avail) if avail else 'none installed'}")

    guidance = st.get("install_guidance")
    if isinstance(guidance, dict) and guidance.get("summary"):
        lines.append("")
        lines.append(guidance["summary"])
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="instance-manager local",
        description="Start, inspect, or stop a native local GPU model server (no SSH or systemd required).",
    )
    parser.add_argument("--json", dest="top_json", action="store_true", help="machine-readable JSON output")
    sub = parser.add_subparsers(dest="local_action")

    st_p = sub.add_parser("status", help="Show detected local GPUs, engines, and server status")
    st_p.add_argument("--port", type=int, default=None)
    st_p.add_argument("--json", action="store_true")

    go_p = sub.add_parser("start", help="Start or attach a native local GPU model server")
    go_p.add_argument("--engine", choices=ALLOWED_ENGINES, default="auto")
    go_p.add_argument("--model", default=None, help="Local .gguf path, HuggingFace repo:quant, or Ollama model tag")
    go_p.add_argument("--port", type=int, default=None)
    go_p.add_argument("--ctx", type=int, default=None)
    go_p.add_argument("--slots", type=int, default=None)
    go_p.add_argument("--kv-type", choices=ALLOWED_KV_TYPES, default=None)
    go_p.add_argument("--gpu", dest="gpu_id", default=None, help="Local GPU id from `instance-manager local status`")
    go_p.add_argument("--wait", type=float, default=120.0, help="Seconds to wait for /v1/models health")
    go_p.add_argument("--no-pull", action="store_true", help="Do not auto-pull missing Ollama model")
    go_p.add_argument("--json", action="store_true")

    sp_p = sub.add_parser("stop", help="Stop the managed local GPU server (or detach if external)")
    sp_p.add_argument("--json", action="store_true")

    args = parser.parse_args(argv)
    action = args.local_action or "status"
    json_out = bool(getattr(args, "json", False) or getattr(args, "top_json", False))

    if action == "status":
        res = local_runner_status(port=getattr(args, "port", None))
        if json_out:
            print(json.dumps(res, indent=2))
        else:
            print(format_status_text(res))
        return 0

    if action == "start":
        progress_cb = None if json_out else (lambda _s, _p, msg, _i=None: print(f"  {msg}", file=sys.stderr, flush=True))
        res = start_local_server(
            gpu_id=args.gpu_id,
            engine=args.engine,
            model=args.model,
            port=args.port,
            ctx=args.ctx,
            slots=args.slots,
            kv_type=args.kv_type,
            wait_timeout=args.wait,
            pull_if_missing=not args.no_pull,
            on_progress=progress_cb,
        )
        if json_out:
            print(json.dumps(res, indent=2))
        elif res.get("ok"):
            print(res.get("message") or f"Local GPU server ready at {res.get('endpoint_url')}")
            print(f"  Endpoint: {res.get('endpoint_url')}")
            print(f"  Model:    {res.get('served_model') or res.get('model')}")
            if isinstance(res.get("gpu"), dict):
                print(f"  GPU:      {describe_gpu(res['gpu'])}")
        else:
            print(res.get("error") or "Failed to start local GPU server.", file=sys.stderr)
        return 0 if res.get("ok") else 1

    if action == "stop":
        res = stop_local_server()
        if json_out:
            print(json.dumps(res, indent=2))
        elif res.get("ok"):
            print(res.get("message") or "Stopped.")
        else:
            print(res.get("error") or "Failed to stop local GPU server.", file=sys.stderr)
        return 0 if res.get("ok") else 1

    parser.print_help()
    return 0


if __name__ == "__main__":
    _here = str(Path(__file__).resolve().parent)
    if _here not in sys.path:
        sys.path.insert(0, _here)
    raise SystemExit(main(sys.argv[1:]))

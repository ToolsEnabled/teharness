#!/usr/bin/python3
"""Canonical 4-Step Preset Catalog for Instance Manager (and /run-instance).

4-Step Selection Flow:
  1. GPU Card (`desktop`, `t4`, `l4`, `a100-40`, `a100`, `g4`, `h100`)
  2. Base Model (`qwen4-35b-base`, `qwen3.8-flash-next`, `deepseek-v4.1-flash`)
  3. Instance Slots (`instance_slots`: max concurrent windows/leads sharing ONE GPU & preset)
  4. Hand-crafted Pareto-optimal Presets matching exact `(target, model_family, instance_slots)`

Key separation of concerns:
  - `instance_slots`: separate windows/instances attached simultaneously to one GPU/server.
  - `subagents` (`subagents_per_instance`): subagents EACH connected instance is allowed to spawn.
  - `backend_slots` (`slots`, `llama-server -np`): >= `instance_slots * max(1 + subagents, depth_int) + 1`
    so every connected instance + its subagents/depth seats + 1 KV-shield slot fit without starving.
  - `ctx`: total unified `--kv-unified` token pool across all connected instances.
  - `per_instance_ctx`, `parent_comp`, `child_comp`: per-window context ceiling and compaction thresholds.
  - `output_limit`: reply tokens per model call, including thinking, text and tool arguments.
  - `idle_timeout`: idle auto-stop minutes (15m default on cloud/Colab, 0 on local GPU).
  - `inference_engine`: Stock `gguf` (llama.cpp) or `tesolo-v3` (TEQwenQuant).

Pure Python 3 standard library module — strictly generic (zero hardcoded personal data/paths;
optional private local overlay loaded from `~/.config/tegpu/local-gpus.json` when present).
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import Any

_cli_dir = str(Path(__file__).resolve().parent)
if _cli_dir not in sys.path:
    sys.path.insert(0, _cli_dir)
from im_prefill import (
    G4_VRAM_GIB,
    QWEN4_IDX_KIB_PER_TOK,
    QWEN4_KV_SIDE_KIB_PER_TOK,
    QWEN4_STOCK_IDX_KIB_PER_TOK,
    TESOLO_V3_SUPPORTED_TARGETS,
    colab_dynamic_cache_ram_gib,
    estimate_stock_llama_throughput,
    estimate_tesolo_v3_throughput,
    g4_draft_cache_gib,
    g4_draft_fits,
    g4_qwen4_overhead_gib,
    long_context_workspace_gib,
    normalize_tesolo_v3_kv,
    qwen4_draft_vram_gib,
    qwen4_kv_kib_per_tok,
    qwen4_qsa_idx_kib_per_tok,
    qwen4_tgt_n_seq,
    stock_llama_kv_type,
    tesolo_v3_memory_physics,
)

# ---------------------------------------------------------------------------
# Optional Local Private Overlay Loader (zero personal paths/names in code)
# ---------------------------------------------------------------------------
def _load_local_overlay() -> dict[str, Any]:
    for env_key in ("TEGPU_LOCAL_OVERLAY_CONFIG", "TEGPU_LOCAL_GPUS_CONFIG"):
        raw = os.environ.get(env_key, "").strip()
        if raw:
            p = Path(raw).expanduser()
            if p.is_file():
                try:
                    data = json.loads(p.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        return data
                except Exception:
                    return {}
    default_path = Path.home() / ".config/tegpu/local-gpus.json"
    if default_path.is_file():
        try:
            data = json.loads(default_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {}


_LOCAL_OVERLAY: dict[str, Any] = _load_local_overlay()
_OVERLAY_PATHS: dict[str, Any] = _LOCAL_OVERLAY.get("paths") if isinstance(_LOCAL_OVERLAY.get("paths"), dict) else {}
_OVERLAY_GPU: dict[str, Any] = _LOCAL_OVERLAY.get("local_gpu") if isinstance(_LOCAL_OVERLAY.get("local_gpu"), dict) else {}
_OVERLAY_LABELS: dict[str, Any] = _LOCAL_OVERLAY.get("model_labels") if isinstance(_LOCAL_OVERLAY.get("model_labels"), dict) else {}

# ---------------------------------------------------------------------------
# Local 16 GB Desktop GPU Usable VRAM & Parameterized 95%-Quality All-GPU Hook
# ---------------------------------------------------------------------------
# Measured on 16 GB GDDR7 desktop GPU: nvidia-smi total = 16,311 MiB,
# NVIDIA driver/sys reserved = 462 MiB -> real allocatable CUDA0 VRAM = 15,849 MiB (15.48 GiB).
DESKTOP_USABLE_VRAM_MIB: float = float(_OVERLAY_GPU.get("usable_vram_mib") or 15849.0)
DESKTOP_VRAM_CAP_GIB: float = round(DESKTOP_USABLE_VRAM_MIB / 1024.0, 2)  # 15.48 GiB
DESKTOP_SAFE_CEILING_GIB: float = round((DESKTOP_USABLE_VRAM_MIB - 150.0) / 1024.0, 2)  # 15.33 GiB (>112 MiB graph guard)
DESKTOP_QWEN4_CATALOG_MIN_FREE_GIB: float = 0.25  # 256 MiB real free above usable 15.48 GiB CUDA0
DESKTOP_DEFAULT_MTP_KV_TYPE: str = "q4_0"  # lossless to target quality; saves 230 MiB @ 128K vs f16

# Decomposed non-KV Desktop overhead calibrated against measured 16 GB GPU probes
# (116K s2, 128K s3, 64K s2, 96K s5, live 128K s1; exact KV + QSA indexer + MTP KV separated out).
DESKTOP_QWEN4_FIXED_BASE_MIB: float = 340.0       # CUDA ctx + 7 LoRAs (111 MiB) + h_nextn (64) + FP8 ws (32) + base compute
DESKTOP_QWEN4_COMPUTE_PER_TOK_MIB: float = 0.00620  # attention mask/scratch scaling with ctx at ubatch=512
DESKTOP_QWEN4_PER_SLOT_MIB: float = 136.0         # GDN recurrent state + slot buffers
DESKTOP_QWEN4_PEAK_BURST_BASE_MIB: float = 100.0
DESKTOP_QWEN4_PEAK_BURST_PER_SLOT_MIB: float = 39.0



# ---------------------------------------------------------------------------
# Hardware & Model Physics Constants (byte-verified against GGUF repos & #16)
# ---------------------------------------------------------------------------
DEFAULT_MODEL_FAMILY = "qwen4-35b-base"
QWEN4_BASE_MODEL_FAMILY = "qwen4-35b-base"
QWEN4_FAMILIES: tuple[str, ...] = (QWEN4_BASE_MODEL_FAMILY,)
QWEN4_ZERO_LORA_FAMILIES: tuple[str, ...] = (QWEN4_BASE_MODEL_FAMILY,)
FLASH_NEXT_MODEL_FAMILY = "qwen3.8-flash-next"
DEEPSEEK41_MODEL_FAMILY = "deepseek-v4.1-flash"
# What the menus offer, in this order. DEFAULT_MODEL_FAMILY (Qwen with personal adapters) is retired: old records still
# read, nothing offers it.
MODEL_FAMILY_ORDER: tuple[str, ...] = (QWEN4_BASE_MODEL_FAMILY, FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY)

TARGET_ORDER: tuple[str, ...] = ("desktop", "t4", "l4", "a100-40", "a100", "g4", "h100")

TARGETS: list[dict[str, Any]] = [
    {
        "id": "desktop",
        "title": str(_OVERLAY_GPU.get("title") or "Local GPU (16 GB)"),
        "compact_title": str(_OVERLAY_GPU.get("compact_title") or "Local GPU (16G)"),
        "short": str(_OVERLAY_GPU.get("short") or "Local"),
        "subtitle": str(_OVERLAY_GPU.get("subtitle") or "16 GB VRAM · 31 GB RAM · 448 GB/s · Local 24/7"),
        "cost": "0 CU/hr · Local",
        "cost_short": "0 CU/hr",
        "vram_gib": DESKTOP_VRAM_CAP_GIB,
        "ram_gib": float(_OVERLAY_GPU.get("ram_gib") or 31.0),
        "ram_avail_gib": float(_OVERLAY_GPU.get("ram_avail_gib") or 26.0),
        "swap_gib": float(_OVERLAY_GPU.get("swap_gib") or 8.0),
        "bw_gbs": float(_OVERLAY_GPU.get("bw_gbs") or 448.0),
        "cu_low": 0.0,
        "cu_high": 0.0,
        "fp8_native": bool(_OVERLAY_GPU.get("fp8_native", True)),
        "lock_engram": None,
        "default_preset": "desktop-base-balanced",
    },
    {
        "id": "t4",
        "title": "Colab · NVIDIA T4 (High-RAM)",
        "compact_title": "Colab T4 High-RAM (15G/51G)",
        "short": "T4",
        "subtitle": "15 GB GDDR6 · 51 GB RAM · 320 GB/s",
        "cost": "~2.17 CU/hr · ~922h/2k",
        "cost_short": "~2.17 CU/h",
        "vram_gib": 15.0,
        "ram_gib": 51.0,
        "ram_avail_gib": 48.0,
        "swap_gib": 0.0,
        "bw_gbs": 320.0,
        "cu_low": 2.17,
        "cu_high": 2.17,
        "fp8_native": False,
        "lock_engram": None,
        "default_preset": "t4-base-balanced",
    },
    {
        "id": "l4",
        "title": "Colab · NVIDIA L4",
        "compact_title": "Colab L4 Ada (24G/53G)",
        "short": "L4",
        "subtitle": "22.5 GB usable GDDR6 · 53 GB RAM · Ada FP8/BF16",
        "cost": "~2.33-2.73 CU/hr · ~733-858h/2k",
        "cost_short": "~2.73 CU/h",
        "vram_gib": 22.5,
        "ram_gib": 53.0,
        "ram_avail_gib": 50.0,
        "swap_gib": 0.0,
        "bw_gbs": 300.0,
        "cu_low": 2.33,
        "cu_high": 2.73,
        "fp8_native": True,
        "lock_engram": None,
        "default_preset": "l4-base-squad-3bit",
    },
    {
        "id": "a100-40",
        "title": "Colab · NVIDIA A100 40GB (Standard)",
        "compact_title": "Colab A100 40GB Std (40G/83G)",
        "short": "A100-40G",
        "subtitle": "40 GB HBM2e · 83.5 GB RAM · 1.56 TB/s SM80",
        "cost": "~8.16-9.59 CU/hr · ~209-245h/2k",
        "cost_short": "~9.59 CU/h",
        "vram_gib": 40.0,
        "ram_gib": 83.5,
        "ram_avail_gib": 80.0,
        "swap_gib": 0.0,
        "bw_gbs": 1555.0,
        "cu_low": 8.16,
        "cu_high": 9.59,
        "fp8_native": False,
        "lock_engram": None,
        "default_preset": "a100-40-base-balanced",
    },
    {
        "id": "a100",
        "title": "Colab · NVIDIA A100 80GB High-RAM",
        "compact_title": "Colab A100 80GB HR (80G/167G)",
        "short": "A100-80G",
        "subtitle": "80 GB HBM2e · 167 GB RAM · 2.04 TB/s SM80",
        "cost": "~10.99-13.10 CU/hr · ~153-182h/2k",
        "cost_short": "~13.10 CU/h",
        "vram_gib": 80.0,
        "ram_gib": 167.0,
        "ram_avail_gib": 162.0,
        "swap_gib": 0.0,
        "bw_gbs": 2039.0,
        "cu_low": 10.99,
        "cu_high": 13.10,
        "fp8_native": False,
        "lock_engram": None,
        "default_preset": "a100-base-squad-4",
    },
    {
        "id": "g4",
        "title": "Colab · G4 RTX PRO 6000 Blackwell ★ Best Value",
        "compact_title": "Colab G4 RTX PRO 6000 ★ (96G)",
        "short": "G4",
        "subtitle": "96 GB GDDR7 · 96-176 GB RAM · 1.8 TB/s SM120",
        "cost": "~11.20-12.35 CU/hr · ~162-179h/2k",
        "cost_short": "~12.35 CU/h",
        "vram_gib": G4_VRAM_GIB,
        "ram_gib": 96.0,
        "ram_avail_gib": 92.0,
        "swap_gib": 0.0,
        "bw_gbs": 1800.0,
        "cu_low": 11.20,
        "cu_high": 12.35,
        "fp8_native": True,
        "lock_engram": None,
        "default_preset": "g4-base-squad-4",
    },
    {
        "id": "h100",
        "title": "Colab · NVIDIA H100 Hopper",
        "compact_title": "Colab H100 Hopper (80G/176G)",
        "short": "H100",
        "subtitle": "80 GB HBM3 · 176 GB RAM · 3.35 TB/s Max Speed",
        "cost": "~25.62-29.40 CU/hr · ~68-78h/2k",
        "cost_short": "~29.40 CU/h",
        "vram_gib": 80.0,
        "ram_gib": 176.0,
        "ram_avail_gib": 170.0,
        "swap_gib": 0.0,
        "bw_gbs": 3350.0,
        "cu_low": 25.62,
        "cu_high": 29.40,
        "fp8_native": True,
        "lock_engram": None,
        "default_preset": "h100-base-squad-4",
    },
]
TARGET_BY_ID: dict[str, dict[str, Any]] = {t["id"]: t for t in TARGETS}

KV_KIB_PER_TOK: dict[str, float] = {
    "f16": 20.625,
    "f8_e4m3": 10.3125,
    "q8_0": 10.3125,
    "q8_0/q4_0": 8.125,
    "h_q4_0": 5.625,
    "q4_0": 5.15625,
}
FLASH_NEXT_KV_KIB_PER_TOK: dict[str, float] = {
    "f16": 24.0,
    "f8_e4m3": 12.0,
    "q8_0": 12.0,
    "q8_0/q4_0": 9.0,
    "q4_0": 6.0,
}
DEEPSEEK41_KV_KIB_PER_TOK: dict[str, float] = {
    "f16": 36.0,
    "f8_e4m3": 18.0,
    "q8_0": 19.125,
    "q8_0/q4_0": 14.625,
    "q4_0": 10.125,
}

# Exact Qwen4-35B-A3B per-token cache physics imported from im_prefill.py (single source of truth).
# 10 full-attn QSA layers (n_kv=2, head_dim=256) + 10 QSA indexer layers (1 head, 256 elems K-only = 5.0 KiB/tok F16).


def split_kv_type(kv_type: str) -> tuple[str, str]:
    """Split symmetric ('q8_0') or asymmetric ('q8_0/q4_0') KV spec into (type_k, type_v)."""
    s = str(kv_type or "f8_e4m3").strip().lower()
    if s == "h_q4_0":
        return "q4_0", "q4_0"
    if "/" in s:
        tk, tv = s.split("/", 1)
        tk, tv = tk.strip(), tv.strip()
        if tk in QWEN4_KV_SIDE_KIB_PER_TOK and tv in QWEN4_KV_SIDE_KIB_PER_TOK:
            return tk, tv
    base = s if s in QWEN4_KV_SIDE_KIB_PER_TOK else "f8_e4m3"
    return base, base


def qwen4_exact_kv_kib_per_tok(kv_type: str) -> float:
    return qwen4_kv_kib_per_tok(kv_type)


def qwen4_qsa_indexer_kib_per_tok(kv_type: str) -> float:
    return qwen4_qsa_idx_kib_per_tok(kv_type)


def qwen4_mtp_kv_kib_per_tok(mtp_kv_type: str = DESKTOP_DEFAULT_MTP_KV_TYPE) -> float:
    """blk.40 MTP draft has 1 QSA layer + 1 QSA indexer layer (= 0.1x of main 10 QSA layers)."""
    return 0.1 * (qwen4_exact_kv_kib_per_tok(mtp_kv_type) + qwen4_qsa_indexer_kib_per_tok(mtp_kv_type))


def effective_desktop_pool(target_id: str, model_family: str, quant: str, kv_type: str, extra_ot: str, ctx: int) -> int:
    """Match run_backend.sh's 116K (118784) CUDA-graph guard for 100%-GPU UD-IQ2_XS FP8."""
    if (
        str(target_id or "").strip().lower() == "desktop"
        and normalize_model_family(model_family) != FLASH_NEXT_MODEL_FAMILY
        and str(quant or "") == "UD-IQ2_XS"
        and str(kv_type or "") == "f8_e4m3"
        and not str(extra_ot or "").strip()
    ):
        return min(int(ctx), 118784)
    return int(ctx)

def _resolve_overlay_label(key: str, default: str) -> str:
    val = str(_OVERLAY_LABELS.get(key) or "").strip()
    return val or default


PERSONAL_MODEL_MMDD: str = _resolve_overlay_label("qwen4_mmdd", "")
PERSONAL_MODEL_SHORT: str = _resolve_overlay_label("qwen4_short", "Qwen4-35B-A3B")
FLASH_NEXT_PERSONAL_MMDD: str = _resolve_overlay_label("flash_next_mmdd", "")
FLASH_NEXT_PERSONAL_SHORT: str = _resolve_overlay_label("flash_next_short", "Qwen3.8-Flash-Next")



MODEL_FAMILIES: dict[str, dict[str, Any]] = {
    QWEN4_BASE_MODEL_FAMILY: {
        "id": QWEN4_BASE_MODEL_FAMILY,
        "model_id": "qwen4-35b-base",
        "title": "Qwen4 Base (Pure Stock Unmodified GGUF Quants · Zero LoRA · 1M)",
        "compact_title": "Qwen4 Base (Stock GGUF)",
        "short": "Qwen4 Base",
        "badge": "Stock GGUF · Zero-LoRA",
        "hf_repo": "unsloth/Qwen4-35B-A3B-GGUF",
        "compatible_targets": TARGET_ORDER,
        "default_target": "desktop",
        "best_colab_target": "g4",
        "supports_lora": False,
        "supports_gpu_engram": True,
        "n_layers": 40,
        "native_ctx": 1048576,
        "max_ctx": 10485760,
        "kv_kib_per_tok": KV_KIB_PER_TOK,
        "deltanet_gib_per_slot": 0.060,
        "mtp_vram_gib": 0.0,
        "notes": "100% unmodified stock Qwen4-35B-A3B GGUF quants on stock llama.cpp (unmodified open-weight GGUF on stock llama.cpp)",
    },
    FLASH_NEXT_MODEL_FAMILY: {
        "id": FLASH_NEXT_MODEL_FAMILY,
        "model_id": "qwen3.8-flash-next",
        "title": f"{FLASH_NEXT_PERSONAL_SHORT} (125B-A6B + 51B PLE · Deep Brain)",
        "compact_title": f"{FLASH_NEXT_PERSONAL_SHORT} (125B-A6B)",
        "short": FLASH_NEXT_PERSONAL_SHORT,
        "badge": "125B-A6B · Deep Brain",
        "hf_repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
        "compatible_targets": TARGET_ORDER,
        "default_target": "g4",
        "best_colab_target": "g4",
        "supports_lora": True,
        "supports_gpu_engram": False,
        "n_layers": 48,
        "native_ctx": 262144,
        "max_ctx": 10485760,  # menu ceiling; actual fit is per-target VRAM (estimate_resources)
        "kv_kib_per_tok": FLASH_NEXT_KV_KIB_PER_TOK,
        "deltanet_gib_per_slot": 0.120,
        "mtp_vram_gib": 2.60,
        "notes": "Optional LoRA (auto-attached when staged) · Native 256K (YaRN 384K-512K) · G4 Best Fit (hybrid on <=40G)",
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
        "n_layers": 40,
        "native_ctx": 1048576,
        "max_ctx": 10485760,
        "kv_kib_per_tok": DEEPSEEK41_KV_KIB_PER_TOK,
        "deltanet_gib_per_slot": 0.0,
        "mtp_vram_gib": 0.0,
        "notes": "SHA-256 pinned GGUF on upstream ggml-org/llama.cpp b13358 (zero Unsloth code/telemetry, zero LoRA) · MoE RAM offload + Engram SSD mmap · Native 1M ctx",
    },
}

FLASH_NEXT_TIGHT_MTP_SKIP_TARGETS: frozenset[str] = frozenset({"desktop", "t4", "l4", "a100-40"})
FLASH_NEXT_MMAP_PLE_TARGETS: frozenset[str] = frozenset({"desktop", "t4", "l4"})

FLASH_NEXT_PLE_QUANTS: dict[str, dict[str, Any]] = {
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

QUANTS: dict[str, dict[str, Any]] = {
    "UD-IQ2_XS":  {"bpw": "~2.2 bpw", "core_gib": 12.06, "engram_gib": 10.73, "active_gb": 1.15, "quality_pct": 84.0},
    "UD-IQ2_M":   {"bpw": "~2.7 bpw", "core_gib": 14.06, "engram_gib": 10.73, "active_gb": 1.35, "quality_pct": 88.0},
    "UD-Q2_K_XL": {"bpw": "~2.9 bpw", "core_gib": 15.05, "engram_gib": 10.73, "active_gb": 1.42, "quality_pct": 90.0},
    "UD-Q3_K_XL": {"bpw": "~3.4 bpw", "core_gib": 18.03, "engram_gib": 10.73, "active_gb": 1.55, "quality_pct": 92.0},
    "UD-IQ4_XS":  {"bpw": "~4.2 bpw", "core_gib": 19.11, "engram_gib": 10.73, "active_gb": 1.75, "quality_pct": 95.0},
    "UD-Q4_K_XL": {"bpw": "~4.7 bpw", "core_gib": 23.02, "engram_gib": 10.73, "active_gb": 2.00, "quality_pct": 97.0},
    "UD-Q5_K_XL": {"bpw": "~5.5 bpw", "core_gib": 25.93, "engram_gib": 14.31, "active_gb": 2.30, "quality_pct": 99.0},
    "UD-Q6_K_XL": {"bpw": "~6.5 bpw", "core_gib": 28.36, "engram_gib": 20.27, "active_gb": 2.65, "quality_pct": 99.5},
    "Q8_0":       {"bpw": "8.0 bpw",  "core_gib": 35.61, "engram_gib": 20.27, "active_gb": 3.25, "quality_pct": 99.9},
    "UD-Q8_K_XL": {"bpw": "~8.5 bpw", "core_gib": 37.75, "engram_gib": 20.27, "active_gb": 3.45, "quality_pct": 99.95},
    # Full-size unquantized weights (2026-12-10, owner asked for the 100% model): 66.91 GiB core + 38.15 GiB
    # BF16 engram. Only the 80-96 GB cards hold the core; the engram always stays in CPU RAM.
    "BF16":       {"bpw": "16 bpw",   "core_gib": 66.91, "engram_gib": 38.15, "active_gb": 6.50, "quality_pct": 100.0},
}
QUANT_ORDER: list[str] = list(QUANTS.keys())

# Exact Desktop GGUF tensor layout (Shard 1 of Qwen4-35B-A3B quants; Shard 2 PLE = 10.73 GiB on CPU).
# GPU weights = total - token_embd (kept on CPU_Mapped by llama-server) - offloaded routed MoE layers.
# `blk40` (MTP draft layer) is included inside `total` and tracked explicitly for slim-MTP budgeting.
DESKTOP_QWEN4_GGUF_MIB: dict[str, dict[str, Any]] = {
    "UD-IQ2_XS": {
        "total": 12343.5, "token_embd": 272.8, "blk40": 464.2,
        "experts": [230.0] * 24 + [262.0] * 16,
    },
    "UD-IQ2_M": {
        "total": 14383.1, "token_embd": 272.8, "blk40": 464.2,
        "experts": [262.0] * 8 + [306.0] * 32,
    },
    "UD-Q2_K_XL": {
        "total": 15402.3, "token_embd": 272.8, "blk40": 464.2,
        "experts": [306.0] * 16 + [332.0] * 8 + [306.0] * 8 + [332.0] * 8,
    },
    "UD-Q3_K_XL": {
        "total": 18453.3, "token_embd": 272.8, "blk40": 464.2,
        "experts": [364.0] * 24 + [416.0] * 16,
    },
    "UD-IQ4_XS": {
        "total": 19555.4, "token_embd": 333.4, "blk40": 566.4,
        "experts": [416.0] * 40,
    },
    "UD-Q4_K_XL": {
        "total": 23563.5, "token_embd": 272.8, "blk40": 566.4,
        "experts": [464.0] * 16 + [498.0] * 8 + [562.0] * 16,
    },
    "UD-Q5_K_XL": {
        "total": 26538.5, "token_embd": 397.9, "blk40": 674.9,
        "experts": [562.0] * 32 + [630.0] * 8,
    },
}

FLASH_NEXT_QUANTS: dict[str, dict[str, Any]] = {
    "UD-IQ1_S":   {"bpw": "~1.6 bpw", "core_gib": 35.00, "engram_gib": 26.82, "shards": 3, "active_gb": 1.80, "quality_pct": 78.0},
    "UD-IQ1_M":   {"bpw": "~1.8 bpw", "core_gib": 36.51, "engram_gib": 26.82, "shards": 3, "active_gb": 1.95, "quality_pct": 81.0},
    "UD-Q2_0":    {"bpw": "~2.0 bpw", "core_gib": 38.88, "engram_gib": 26.82, "shards": 3, "active_gb": 2.10, "quality_pct": 83.0},
    "UD-IQ2_XS":  {"bpw": "~2.3 bpw", "core_gib": 43.80, "engram_gib": 26.82, "shards": 3, "active_gb": 2.35, "quality_pct": 86.0},
    "UD-Q2_K_XL": {"bpw": "~2.6 bpw", "core_gib": 47.30, "engram_gib": 26.82, "shards": 4, "active_gb": 2.55, "quality_pct": 88.5},
    "UD-IQ3_XXS": {"bpw": "~3.0 bpw", "core_gib": 51.06, "engram_gib": 26.82, "shards": 4, "active_gb": 2.80, "quality_pct": 90.5},
    "UD-Q3_K_XL": {"bpw": "~3.4 bpw", "core_gib": 56.50, "engram_gib": 26.82, "shards": 4, "active_gb": 3.10, "quality_pct": 92.5},
    "UD-IQ4_XS":  {"bpw": "~4.2 bpw", "core_gib": 60.42, "engram_gib": 26.82, "shards": 4, "active_gb": 3.55, "quality_pct": 95.0},
    "UD-Q4_K_XL": {"bpw": "~4.7 bpw", "core_gib": 76.87, "engram_gib": 26.82, "shards": 4, "active_gb": 4.10, "quality_pct": 97.5},
}
FLASH_NEXT_QUANT_ORDER: list[str] = list(FLASH_NEXT_QUANTS.keys())

# Verified directly from HF GGUF v3 binary headers (rev d84dcdef7b153330554f89c54070152486b12b8f):
DEEPSEEK41_QUANTS: dict[str, dict[str, Any]] = {
    "UD-IQ1_S": {
        "bpw": "~1.6 bpw", "core_gib": 113.98, "dense_gib": 6.66, "moe_gib": 107.31,
        "engram_gib": 103.00, "shards": 5, "active_gb": 7.60, "quality_pct": 91.0,
    },
    "UD-IQ1_M": {
        "bpw": "~1.8 bpw", "core_gib": 130.21, "dense_gib": 7.07, "moe_gib": 123.13,
        "engram_gib": 103.00, "shards": 5, "active_gb": 8.60, "quality_pct": 94.0,
    },
    "UD-IQ2_XXS": {
        "bpw": "~2.2 bpw", "core_gib": 153.95, "dense_gib": 7.84, "moe_gib": 146.11,
        "engram_gib": 125.89, "shards": 6, "active_gb": 10.20, "quality_pct": 96.8,
    },
}
DEEPSEEK41_QUANT_ORDER: list[str] = list(DEEPSEEK41_QUANTS.keys())

# Ladder continues past 1M for small/hybrid models and multi-M KV pools. Which choices fit
# is decided per target by the VRAM estimator (estimate_preset_resources -> risk_level), never
# by a hard ctx ceiling here: a 10M choice simply reports GPU VRAM OVERFLOW on a card that can't
# hold KV + indexer + weights. Values are MiB multiples so YaRN factors (ctx / native_ctx) stay round.
CTX_OPTIONS: list[tuple[int, str]] = [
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
VALID_CTX_VALUES: frozenset[int] = frozenset(v for v, _ in CTX_OPTIONS)

COMP_OPTIONS: list[tuple[int, str]] = [
    (7000, "7K"), (8000, "8K"), (10000, "10K"), (12000, "12K"), (14000, "14K"),
    (16000, "16K"), (18000, "18K"), (20000, "20K"), (22000, "22K"), (24000, "24K"),
    (26000, "26K"), (28000, "28K"), (32000, "32K"), (36000, "36K"), (39000, "39K"),
    (40000, "40K"), (42000, "42K"), (48000, "48K"), (52000, "52K"), (56000, "56K"),
    (64000, "64K"), (72000, "72K"), (78000, "78K"), (96000, "96K"), (104000, "104K"),
    (112000, "112K"), (120000, "120K"), (128000, "128K"), (140000, "140K"), (156000, "156K"),
    (160000, "160K"), (180000, "180K"), (192000, "192K"), (208000, "208K"), (240000, "240K"),
    (256000, "256K"), (384000, "384K"), (524288, "512K"), (786432, "768K"), (1048576, "1M"),
    (1572864, "1.5M"), (2097152, "2M"), (2621440, "2.5M"), (3145728, "3M"), (4194304, "4M"),
    (5242880, "5M"), (6291456, "6M"), (8388608, "8M"), (10485760, "10M"),
]
VALID_COMP_VALUES: frozenset[int] = frozenset(v for v, _ in COMP_OPTIONS)

# Valid `instance_slots` choices per `(target, model_family)`
VALID_INSTANCE_SLOTS: dict[tuple[str, str], tuple[int, ...]] = {
    ("desktop", "__disabled_stock__"): (1, 2, 3, 4, 8),
    ("l4", "__disabled_stock__"): (1, 2, 3, 4, 8),
    ("g4", "__disabled_stock__"): (1, 2, 3, 4, 6, 8),
    ("desktop", DEFAULT_MODEL_FAMILY): (1, 2, 3, 4, 8),
    ("desktop", "__disabled_quantized__"): (1, 2, 3, 4, 8),
    ("desktop", QWEN4_BASE_MODEL_FAMILY): (1, 2, 3),
    ("desktop", FLASH_NEXT_MODEL_FAMILY): (1,),
    ("t4", DEFAULT_MODEL_FAMILY): (1, 2),
    ("t4", QWEN4_BASE_MODEL_FAMILY): (1, 2),
    ("t4", FLASH_NEXT_MODEL_FAMILY): (1,),
    ("l4", DEFAULT_MODEL_FAMILY): (1, 2, 3, 4),
    ("l4", "__disabled_quantized__"): (1,),
    ("l4", QWEN4_BASE_MODEL_FAMILY): (1, 2, 3, 4),
    ("l4", FLASH_NEXT_MODEL_FAMILY): (1, 2),
    ("a100-40", DEFAULT_MODEL_FAMILY): (1, 2, 3, 4),
    ("a100-40", QWEN4_BASE_MODEL_FAMILY): (1, 2, 3, 4),
    ("a100-40", FLASH_NEXT_MODEL_FAMILY): (1, 2),
    ("a100", DEFAULT_MODEL_FAMILY): (1, 2, 3, 4, 6),
    ("a100", QWEN4_BASE_MODEL_FAMILY): (1, 2, 3, 4, 6),
    ("a100", FLASH_NEXT_MODEL_FAMILY): (1, 2, 3, 4),
    ("a100", DEEPSEEK41_MODEL_FAMILY): (1, 2),
    ("g4", DEFAULT_MODEL_FAMILY): (1, 2, 3, 4, 6, 8),
    ("g4", "__disabled_quantized__"): (1,),
    ("g4", QWEN4_BASE_MODEL_FAMILY): (1, 2, 3, 4, 6, 8),
    ("g4", FLASH_NEXT_MODEL_FAMILY): (1, 2, 3, 4),
    ("g4", DEEPSEEK41_MODEL_FAMILY): (1, 2),
    ("h100", DEFAULT_MODEL_FAMILY): (1, 2, 3, 4, 6),
    ("h100", QWEN4_BASE_MODEL_FAMILY): (1, 2, 3, 4, 6),
    ("h100", FLASH_NEXT_MODEL_FAMILY): (1, 2, 3, 4),
    ("h100", DEEPSEEK41_MODEL_FAMILY): (1, 2),
}


def normalize_model_family(val: str | None) -> str:
    s = str(val or "").strip().lower()
    if s in ("qwen4-35b-base", "qwen4-base", "base-qwen4", "qwen4_35b_base", "qwen4-35b-unadapted"):
        return QWEN4_BASE_MODEL_FAMILY
    if s in ("qwen3.8-flash-next", "flash-next", "flash_next", "qwen38-flash-next", "fn", "125b"):
        return FLASH_NEXT_MODEL_FAMILY
    if s in (
        "deepseek-v4.1-flash", "deepseek-v4.1-flash-1214", "deepseek41", "ds41",
        "deepseek-v4.1", "deepseek_v4.1_flash", "unsloth/deepseek-v4.1-flash-1214-gguf",
    ):
        return DEEPSEEK41_MODEL_FAMILY
    return DEFAULT_MODEL_FAMILY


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


def _make_ot(start_layer: int, end_layer: int) -> str:
    """Build llama-server -ot regex offloading routed MoE layers [start_layer..end_layer] to CPU."""
    if start_layer > end_layer:
        return ""
    return r"blk\.(" + "|".join(str(i) for i in range(start_layer, end_layer + 1)) + r")\.ffn_.*_exps=CPU"


def _make_q4_ot(offloaded_layers: int) -> str:
    """Offload the tail `offloaded_layers` (out of 40) of Qwen4-35B routed MoE experts to CPU."""
    if offloaded_layers <= 0:
        return ""
    return _make_ot(40 - offloaded_layers, 39)


def _make_fn_ot(offloaded_layers: int) -> str:
    """Offload the tail `offloaded_layers` (out of 48) of Flash-Next routed MoE experts to CPU."""
    if offloaded_layers <= 0:
        return ""
    return _make_ot(48 - offloaded_layers, 47)


def offloaded_moe_layer_set(extra_ot: str = "", *, n_layers: int = 40) -> set[int]:
    """Return distinct transformer layer indices (0..n_layers-1) whose routed MoE experts are offloaded via -ot."""
    s = str(extra_ot or "").strip()
    if not s or "=CPU" not in s.upper():
        return set()
    layers: set[int] = set()
    for part in s.split(","):
        part = part.strip()
        if "=CPU" not in part.upper():
            continue
        pat = part.split("=", 1)[0].strip()
        if not pat:
            continue
        try:
            rx = re.compile(pat)
        except re.error:
            continue
        for idx in range(n_layers):
            if rx.search(f"blk.{idx}.ffn_gate_exps.weight") or rx.search(f"blk.{idx}.ffn_up_exps.weight"):
                layers.add(idx)
    return layers


def count_offloaded_moe_layers(extra_ot: str = "", *, n_layers: int = 40) -> int:
    """Count distinct transformer layers (0..n_layers-1) whose routed MoE experts are offloaded via -ot."""
    return len(offloaded_moe_layer_set(extra_ot, n_layers=n_layers))


def default_output_limit(window: int, parent_comp: int) -> int:
    """Leave room for an answer at this preset's expected compaction point."""
    room = max(1, int(window) - int(parent_comp))
    return next((n * 1024 for n in (32, 24, 16, 12, 8, 6, 4, 2, 1) if n * 1024 <= room), room)


INFERENCE_ENGINES = {
    "gguf": "Stock llama.cpp",
    "tesolo-v3": "TESolo v3 (Our Port)",
}
DESKTOP_ENGINES = dict(INFERENCE_ENGINES)
_ALL_KNOWN_ENGINES = {
    **INFERENCE_ENGINES,
    "tesolo-v2": "TESolo v2 (Legacy)",
    "gguf": "TESolo Stock",
    "transformers-packed": "CPU preview",
    "transformers-mixed": "CPU + GPU preview",
}


def engine_fields(preset: dict[str, Any]) -> dict[str, Any]:
    """Serialize inference engine options across Desktop and Colab (warnings only, zero hard blocks)."""
    engine = str(preset.get("inference_engine") or "gguf").strip()
    if engine not in _ALL_KNOWN_ENGINES:
        raise ValueError("Choose gguf (Stock llama.cpp) or tesolo-v3 (TESolo v3 Our Port).")
    if engine != "transformers-mixed":
        return dict(inference_engine=engine)
    budget = preset.get("device_budget_mib", 2048)
    experts = preset.get("cpu_experts", False)
    if type(budget) is not int or not 1 <= budget <= 2147483647:
        raise ValueError("Enter a positive whole number for GPU placement in MiB.")
    if type(experts) is not bool:
        raise ValueError("Choose auto or cpu for expert placement.")
    return dict(inference_engine=engine, device_budget_mib=budget, cpu_experts=experts)


def _preset(
    *,
    id: str,
    target: str,
    model_family: str,
    instance_slots: int,
    label: str,
    badge: str,
    tier: str,
    quant: str,
    engram: str,
    ctx: int,
    per_instance_ctx: int,
    kv_type: str,
    parent_comp: int,
    subagents: int = 0,
    child_comp: int = 0,
    depth: str = "1",
    default: bool = False,
    ple_quant: str = "",
    extra_ot: str = "",
    mmap_ple: bool | None = None,
    use_mtp: bool | None = None,
    slots: int | None = None,
    output_limit: int | None = None,
    idle_timeout: int | None = None,
    inference_engine: str = "gguf",
    device_budget_mib: int | None = None,
    cpu_experts: bool | None = None,
    idx_kv_type: str | None = None,
    mtp_kv_type: str | None = None,
    batch: int | None = None,
    ubatch: int | None = None,
    mtp_ubatch: int | None = None,
    tight_rs: bool | None = None,
    llama_dir: str | None = None,
    teq_preset: str | None = None,
    v2_gpu_hot_kv_mib: str | None = None,
    v2_total_cache_tokens: int | None = None,
    v2_gdn_state_dtype: str | None = None,
    v2_gdn_rollback_mode: str | None = None,
    v2_max_batch_size: int | None = None,
    v2_mtp_nmax: int | None = None,
    aliases: list[str] | None = None,
) -> dict[str, Any]:
    mf = normalize_model_family(model_family)
    is_fn = mf == FLASH_NEXT_MODEL_FAMILY
    is_ds41 = mf == DEEPSEEK41_MODEL_FAMILY
    eff_ple = normalize_ple_quant(ple_quant, mf)
    eff_engram = "cpu" if (is_fn or is_ds41) else engram
    eff_mmap = (
        True if is_ds41
        else ((target in FLASH_NEXT_MMAP_PLE_TARGETS) if (is_fn and mmap_ple is None) else bool(mmap_ple if is_fn else False))
    )
    eff_mtp = (
        False if is_ds41
        else ((target not in FLASH_NEXT_TIGHT_MTP_SKIP_TARGETS) if (is_fn and use_mtp is None) else bool(True if not is_fn else use_mtp))
    )
    depth_int = int(depth) if str(depth).isdigit() else 1
    eff_streams_per_inst = max(1 + subagents, depth_int)
    min_active = instance_slots * eff_streams_per_inst
    min_np = min_active + 1
    eff_slots = max(min_active, int(slots)) if slots is not None else min_np
    spawn_depth = 0 if subagents == 0 else (1 if subagents <= 3 else 2)
    eff_child_comp = 0 if subagents == 0 else int(child_comp)
    settings = dict(target=target, model_family=mf, inference_engine=inference_engine)
    if device_budget_mib is not None:
        settings["device_budget_mib"] = device_budget_mib
    if cpu_experts is not None:
        settings["cpu_experts"] = cpu_experts
    eff_eng = str(inference_engine or "gguf").strip().lower()
    if eff_eng == "gguf":
        eff_kv = stock_llama_kv_type(kv_type)
        eff_label = (
            str(label)
            .replace("f8_e4m3", "q8_0")
            .replace("FP8-KV", "Q8-KV")
            .replace("FP8 KV", "Q8 KV")
        )
    elif eff_eng == "tesolo-v3":
        eff_kv = normalize_tesolo_v3_kv(kv_type)
        eff_label = str(label)
    else:
        eff_kv = kv_type
        eff_label = str(label)
    out = {
        **engine_fields(settings),
        "id": id,
        "aliases": list(aliases or []),
        "target": target,
        "model_family": mf,
        "instance_slots": int(instance_slots),
        "label": eff_label,
        "badge": badge,
        "tier": tier,
        "default": bool(default),
        "quant": quant,
        "engram": eff_engram,
        "ple_quant": eff_ple,
        "ctx": int(ctx),
        "per_instance_ctx": int(per_instance_ctx),
        "output_limit": int(output_limit or default_output_limit(per_instance_ctx, parent_comp)),
        "idle_timeout": int(idle_timeout) if idle_timeout is not None else (0 if target == "desktop" else 15),
        "kv_type": eff_kv,
        "slots": eff_slots,
        "backend_slots": eff_slots,
        "subagents": int(subagents),
        "subagents_per_instance": int(subagents),
        "spawn_depth": spawn_depth,
        "depth": str(depth),
        "parent_comp": int(parent_comp),
        "child_comp": eff_child_comp,
        "extra_ot": str(extra_ot or ""),
        "mmap_ple": eff_mmap,
        "use_mtp": eff_mtp,
    }
    if idx_kv_type is not None:
        out["idx_kv_type"] = str(idx_kv_type)
    if mtp_kv_type is not None:
        out["mtp_kv_type"] = str(mtp_kv_type)
    if batch is not None:
        out["batch"] = int(batch)
    if ubatch is not None:
        out["ubatch"] = int(ubatch)
    if mtp_ubatch is not None:
        out["mtp_ubatch"] = int(mtp_ubatch)
    if tight_rs is not None:
        out["tight_rs"] = bool(tight_rs)
    if llama_dir is not None:
        out["llama_dir"] = str(llama_dir)
    if teq_preset is not None:
        out["teq_preset"] = str(teq_preset)
    if v2_gpu_hot_kv_mib is not None:
        out["v2_gpu_hot_kv_mib"] = str(v2_gpu_hot_kv_mib)
    if v2_total_cache_tokens is not None:
        out["v2_total_cache_tokens"] = int(v2_total_cache_tokens)
    if v2_gdn_state_dtype is not None:
        out["v2_gdn_state_dtype"] = str(v2_gdn_state_dtype)
    if v2_gdn_rollback_mode is not None:
        out["v2_gdn_rollback_mode"] = str(v2_gdn_rollback_mode)
    if v2_max_batch_size is not None:
        out["v2_max_batch_size"] = int(v2_max_batch_size)
    if v2_mtp_nmax is not None:
        out["v2_mtp_nmax"] = int(v2_mtp_nmax)
    return out


# ---------------------------------------------------------------------------
# Hand-Crafted Pareto-Optimal Presets Across All 7 GPUs × 2 Models × Valid Slots
# ---------------------------------------------------------------------------
def _build_qwen4_presets() -> list[dict[str, Any]]:
    mf = DEFAULT_MODEL_FAMILY
    P: list[dict[str, Any]] = []

    # =========================================================================
    # DESKTOP · 16 GB Desktop GPU (15.48 GiB usable VRAM / 31.0 GiB RAM / 448 GB/s / 0 CU)
    # Valid instance_slots: (1, 2, 3, 4, 8) · TESolo v3 quantized-v7 1M default + Stock b13358
    # =========================================================================
    # --- Desktop · Qwen4 · 1 Instance ---
    P.extend([
        _preset(
            id="desktop-quantized-1m-8slot", target="desktop", model_family=mf, instance_slots=1,
            label="TESolo v3 · quantized 1M (8×128K · v7 · CUDA Graphs + 4-Way)", badge="Default · TESolo v3", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=7, slots=8, parent_comp=108000, child_comp=24000, output_limit=16384,
            inference_engine="tesolo-v3",
            teq_preset="1m-8slot-h4",
            v2_gpu_hot_kv_mib="",
            v2_total_cache_tokens=1048576,
            v2_gdn_state_dtype="",
            v2_gdn_rollback_mode="readonly_base",
            v2_max_batch_size=8,
            v2_mtp_nmax=5,
            aliases=["desktop-stock-quantized", "desktop-1m-8slot", "desktop-quantized", "desktop-tesolo-v3-8slot"],
        ),
        _preset(
            id="desktop-iq2m-allgpu", target="desktop", model_family=mf, instance_slots=1,
            label="UD-IQ2_M All-GPU (Community · 32K K8/V4 · Stock b13358)",
            badge="Community · Stock",
            tier="precision",
            quant="UD-IQ2_M",
            engram="cpu",
            ctx=32768,
            per_instance_ctx=32768,
            kv_type="q8_0/q4_0",
            subagents=0,
            slots=1,
            parent_comp=26000,
            output_limit=12288,
            extra_ot=r"token_embd\.weight=CPU",
            idx_kv_type="q4_0",
            mtp_kv_type="q4_0",
            batch=256,
            ubatch=128,
            mtp_ubatch=8,
            tight_rs=True,
            llama_dir=str(""),
        ),
        _preset(
            id="desktop-quantized-16slot", target="desktop", model_family=mf, instance_slots=1,
            label="TESolo v3 · 16-Slot (quantized v7 · 16×128K · 1M Squad)", badge="TESolo v3 · 16-Slot", tier="squad",
            quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=15, slots=16, parent_comp=108000, child_comp=24000, output_limit=16384,
            inference_engine="tesolo-v3",
            teq_preset="1m-16slot-h4",
            v2_gpu_hot_kv_mib="64",
            v2_total_cache_tokens=1048576,
            v2_gdn_state_dtype="q8_0",
            v2_gdn_rollback_mode="readonly_base",
            v2_max_batch_size=16,
            v2_mtp_nmax=3,
            aliases=["desktop-1m-16slot", "desktop-quantized-squad", "desktop-tesolo-v3-16slot"],
        ),
        _preset(
            id="desktop-balanced", target="desktop", model_family=mf, instance_slots=1,
            label="Legacy IQ2_XS Balanced · 96K (2 Subagents · Stock b13358)", badge="Legacy · IQ2_XS", tier="balanced",
            quant="UD-IQ2_XS", engram="cpu", ctx=98304, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=2, parent_comp=78000, child_comp=18000,
            aliases=["desktop-squad"],
        ),
        _preset(
            id="desktop-solo-fp8kv", target="desktop", model_family=mf, instance_slots=1,
            label="Legacy IQ2_XS Solo · 128K (100% GPU · Stock b13358)", badge="Legacy · 128K", tier="long_ctx",
            quant="UD-IQ2_XS", engram="cpu", ctx=131072, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000,
            aliases=["desktop-solo"],
        ),
        _preset(
            id="desktop-solo-deep", target="desktop", model_family=mf, instance_slots=1,
            label="Legacy IQ2_XS Deep · 64K (4-Seat · Stock b13358)", badge="Legacy · Depth 4", tier="deep",
            quant="UD-IQ2_XS", engram="cpu", ctx=65536, per_instance_ctx=65536,
            kv_type="f8_e4m3", subagents=0, depth="4", parent_comp=52000,
        ),
        _preset(
            id="desktop-q3kxl-solo", target="desktop", model_family=mf, instance_slots=1,
            label="Legacy 3-Bit XL Hybrid · 64K (16L RAM · Stock b13358)", badge="Legacy · 3-Bit", tier="precision",
            quant="UD-Q3_K_XL", engram="cpu", ctx=65536, per_instance_ctx=65536,
            kv_type="f8_e4m3", subagents=0, parent_comp=52000, extra_ot=_make_q4_ot(16),
            aliases=["desktop-iq2m-solo", "desktop-q2kxl-solo"],
        ),
    ])
    # --- Desktop · Qwen4 · 2 Instances ---
    P.extend([
        _preset(
            id="desktop-q4-i2-quantized", target="desktop", model_family=mf, instance_slots=2,
            label="2× TESolo v3 · 1M (quantized v7 · 128K/win · +3 Sub/win)", badge="Default · TESolo v3", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=3, slots=8, parent_comp=108000, child_comp=24000, output_limit=16384,
            inference_engine="tesolo-v3",
            teq_preset="1m-8slot-h4",
            v2_gpu_hot_kv_mib="",
            v2_total_cache_tokens=1048576,
            v2_gdn_state_dtype="",
            v2_gdn_rollback_mode="readonly_base",
            v2_max_batch_size=8,
            v2_mtp_nmax=5,
        ),
        _preset(
            id="desktop-q4-i2-solo", target="desktop", model_family=mf, instance_slots=2,
            label="2× Legacy IQ2_XS Fast (100% GPU · 48K/win)", badge="2× Legacy", tier="balanced",
            quant="UD-IQ2_XS", engram="cpu", ctx=98304, per_instance_ctx=49152,
            kv_type="f8_e4m3", subagents=0, parent_comp=39000,
        ),
        _preset(
            id="desktop-q4-i2-team", target="desktop", model_family=mf, instance_slots=2,
            label="2× Legacy IQ2_XS Team (+1 Sub/win · 48K/win)", badge="2× Team", tier="team",
            quant="UD-IQ2_XS", engram="cpu", ctx=98304, per_instance_ctx=49152,
            kv_type="f8_e4m3", subagents=1, parent_comp=32000, child_comp=12000,
        ),
        _preset(
            id="desktop-q4-i2-sharp", target="desktop", model_family=mf, instance_slots=2,
            label="2× Legacy IQ2_M Hybrid (8L RAM · 64K/win)", badge="2× Hybrid", tier="precision",
            quant="UD-IQ2_M", engram="cpu", ctx=131072, per_instance_ctx=65536,
            kv_type="f8_e4m3", subagents=0, parent_comp=52000, extra_ot=_make_q4_ot(8),
        ),
    ])
    # --- Desktop · Qwen4 · 3 Instances ---
    P.extend([
        _preset(
            id="desktop-q4-i3-quantized", target="desktop", model_family=mf, instance_slots=3,
            label="3× TESolo v3 · 1M (quantized v7 · 128K/win · +1 Sub/win)", badge="Default · TESolo v3", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=1, slots=8, parent_comp=108000, child_comp=24000, output_limit=16384,
            inference_engine="tesolo-v3",
            teq_preset="1m-8slot-h4",
            v2_gpu_hot_kv_mib="",
            v2_total_cache_tokens=1048576,
            v2_gdn_state_dtype="",
            v2_gdn_rollback_mode="readonly_base",
            v2_max_batch_size=8,
            v2_mtp_nmax=5,
        ),
        _preset(
            id="desktop-q4-i3-solo", target="desktop", model_family=mf, instance_slots=3,
            label="3× Legacy IQ2_XS Fast (100% GPU · 32K/win)", badge="3× Legacy", tier="balanced",
            quant="UD-IQ2_XS", engram="cpu", ctx=98304, per_instance_ctx=32768,
            kv_type="f8_e4m3", subagents=0, parent_comp=26000,
        ),
        _preset(
            id="desktop-q4-i3-long", target="desktop", model_family=mf, instance_slots=3,
            label="3× Legacy IQ2_XS 48K Hybrid (3L RAM · 128K pool)", badge="3× 48K/win", tier="long_ctx",
            quant="UD-IQ2_XS", engram="cpu", ctx=131072, per_instance_ctx=49152,
            kv_type="f8_e4m3", subagents=0, parent_comp=36000, extra_ot=_make_q4_ot(3),
        ),
        _preset(
            id="desktop-q4-i3-sharp", target="desktop", model_family=mf, instance_slots=3,
            label="3× Legacy IQ2_M Hybrid (9L RAM · 48K/win)", badge="3× Hybrid", tier="precision",
            quant="UD-IQ2_M", engram="cpu", ctx=131072, per_instance_ctx=49152,
            kv_type="f8_e4m3", subagents=0, parent_comp=36000, extra_ot=_make_q4_ot(9),
        ),
    ])
    # --- Desktop · Qwen4 · 4 Instances ---
    P.extend([
        _preset(
            id="desktop-q4-i4-quantized", target="desktop", model_family=mf, instance_slots=4,
            label="4× TESolo v3 · 1M (quantized v7 · 128K/win · +1 Sub/win)", badge="Default · TESolo v3", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=1, slots=8, parent_comp=108000, child_comp=24000, output_limit=16384,
            inference_engine="tesolo-v3",
            teq_preset="1m-8slot-h4",
            v2_gpu_hot_kv_mib="",
            v2_total_cache_tokens=1048576,
            v2_gdn_state_dtype="",
            v2_gdn_rollback_mode="readonly_base",
            v2_max_batch_size=8,
            v2_mtp_nmax=5,
        ),
        _preset(
            id="desktop-q4-i4-quantized-squad", target="desktop", model_family=mf, instance_slots=4,
            label="4× TESolo v3 Squad (quantized v7 · 16-Slot · +3 Sub/win)", badge="4× Squad · 16-Slot", tier="squad",
            quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=3, slots=16, parent_comp=108000, child_comp=24000, output_limit=16384,
            inference_engine="tesolo-v3",
            teq_preset="1m-16slot-h4",
            v2_gpu_hot_kv_mib="64",
            v2_total_cache_tokens=1048576,
            v2_gdn_state_dtype="q8_0",
            v2_gdn_rollback_mode="readonly_base",
            v2_max_batch_size=16,
            v2_mtp_nmax=3,
        ),
    ])
    # --- Desktop · Qwen4 · 8 Instances ---
    P.extend([
        _preset(
            id="desktop-q4-i8-quantized", target="desktop", model_family=mf, instance_slots=8,
            label="8× TESolo v3 · 1M (quantized v7 · 128K/win · 8 Concurrent)", badge="Default · 8× 128K", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=0, slots=8, parent_comp=108000, output_limit=16384,
            inference_engine="tesolo-v3",
            teq_preset="1m-8slot-h4",
            v2_gpu_hot_kv_mib="",
            v2_total_cache_tokens=1048576,
            v2_gdn_state_dtype="",
            v2_gdn_rollback_mode="readonly_base",
            v2_max_batch_size=8,
            v2_mtp_nmax=5,
        ),
        _preset(
            id="desktop-q4-i8-quantized-team", target="desktop", model_family=mf, instance_slots=8,
            label="8× TESolo v3 Team (quantized v7 · 16-Slot · +1 Sub/win)", badge="8× Team · 16-Slot", tier="squad",
            quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=1, slots=16, parent_comp=108000, child_comp=24000, output_limit=16384,
            inference_engine="tesolo-v3",
            teq_preset="1m-16slot-h4",
            v2_gpu_hot_kv_mib="64",
            v2_total_cache_tokens=1048576,
            v2_gdn_state_dtype="q8_0",
            v2_gdn_rollback_mode="readonly_base",
            v2_max_batch_size=16,
            v2_mtp_nmax=3,
        ),
    ])

    # =========================================================================
    # COLAB T4 HIGH-RAM (15.0 GiB VRAM / 51.0 GiB RAM / 320 GB/s / 2.17 CU/hr)
    # Valid instance_slots: (1, 2) · Turing (NO FP8 — use q8_0)
    # =========================================================================
    # --- T4 · Qwen4 · 1 Instance ---
    P.extend([
        _preset(
            id="t4-balanced", target="t4", model_family=mf, instance_slots=1,
            label="Budget 2-Agent (2L RAM · 48K q8)", badge="Default · Cheap", tier="balanced",
            default=True, quant="UD-IQ2_XS", engram="cpu", ctx=49152, per_instance_ctx=49152,
            kv_type="q8_0", subagents=2, parent_comp=39000, child_comp=12000, extra_ot=_make_q4_ot(2),
            aliases=["t4-squad"],
        ),
        _preset(
            id="t4-solo", target="t4", model_family=mf, instance_slots=1,
            label="Budget Solo 100% GPU (32K q8 · Fastest)", badge="Solo · 100% GPU", tier="turbo",
            quant="UD-IQ2_XS", engram="cpu", ctx=32768, per_instance_ctx=32768,
            kv_type="q8_0", subagents=0, parent_comp=26000,
        ),
        _preset(
            id="t4-solo-deep", target="t4", model_family=mf, instance_slots=1,
            label="Budget Solo Deep (3-Seat · 2L RAM · 48K)", badge="Solo · Depth 3", tier="deep",
            quant="UD-IQ2_XS", engram="cpu", ctx=49152, per_instance_ctx=49152,
            kv_type="q8_0", subagents=0, depth="3", parent_comp=39000, extra_ot=_make_q4_ot(2),
        ),
        _preset(
            id="t4-solo-long", target="t4", model_family=mf, instance_slots=1,
            label="Budget Solo Long (5L RAM · 96K q8)", badge="Solo · 96K", tier="long_ctx",
            quant="UD-IQ2_XS", engram="cpu", ctx=98304, per_instance_ctx=98304,
            kv_type="q8_0", subagents=0, parent_comp=78000, extra_ot=_make_q4_ot(5),
        ),
    ])
    # --- T4 · Qwen4 · 2 Instances ---
    P.extend([
        _preset(
            id="t4-q4-i2-solo", target="t4", model_family=mf, instance_slots=2,
            label="2× Solo Budget (3L RAM · 32K/win q8)", badge="Default · ~1.1 CU/w", tier="balanced",
            default=True, quant="UD-IQ2_XS", engram="cpu", ctx=65536, per_instance_ctx=32768,
            kv_type="q8_0", subagents=0, parent_comp=26000, extra_ot=_make_q4_ot(3),
        ),
        _preset(
            id="t4-q4-i2-long", target="t4", model_family=mf, instance_slots=2,
            label="2× Solo 48K (6L RAM · 96K pool q8)", badge="2× 48K/win", tier="long_ctx",
            quant="UD-IQ2_XS", engram="cpu", ctx=98304, per_instance_ctx=49152,
            kv_type="q8_0", subagents=0, parent_comp=39000, extra_ot=_make_q4_ot(6),
        ),
        _preset(
            id="t4-q4-i2-team", target="t4", model_family=mf, instance_slots=2,
            label="2× Light Team (+1 Sub/win · 5L RAM · 32K)", badge="2× Team", tier="team",
            quant="UD-IQ2_XS", engram="cpu", ctx=65536, per_instance_ctx=32768,
            kv_type="q8_0", subagents=1, parent_comp=24000, child_comp=10000, extra_ot=_make_q4_ot(5),
        ),
    ])

    # =========================================================================
    # COLAB L4 ADA (22.5 GiB VRAM / 53.0 GiB RAM / 300 GB/s / 2.33-2.73 CU/hr)
    # Valid instance_slots: (1, 2, 3, 4) · Native Ada FP8 KV (f8_e4m3)
    # =========================================================================
    # --- L4 · Qwen4 · 1 Instance ---
    P.extend([
        _preset(
            id="l4-balanced-4bit", target="l4", model_family=mf, instance_slots=1,
            label="Cheapest Strong (4-Bit 3L RAM · 2 Agents)", badge="Default · 4-Bit", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ctx=65536, per_instance_ctx=65536,
            kv_type="f8_e4m3", subagents=2, parent_comp=52000, child_comp=18000, extra_ot=_make_q4_ot(3),
            aliases=["l4-solo-deep"],
        ),
        _preset(
            id="l4-solo-fp8kv", target="l4", model_family=mf, instance_slots=1,
            label="Solo 4-Bit 100% GPU (32K FP8)", badge="Solo · 4-Bit GPU", tier="precision",
            quant="UD-IQ4_XS", engram="cpu", ctx=32768, per_instance_ctx=32768,
            kv_type="f8_e4m3", subagents=0, parent_comp=26000,
            aliases=["l4-solo-4bit"],
        ),
        _preset(
            id="l4-squad-3bit", target="l4", model_family=mf, instance_slots=1,
            label="4-Agent Squad (3-Bit XL 4L RAM · 96K)", badge="4-Agent Squad", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ctx=98304, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=4, parent_comp=78000, child_comp=18000, extra_ot=_make_q4_ot(4),
        ),
        _preset(
            id="l4-swarm-2bit", target="l4", model_family=mf, instance_slots=1,
            label="6-Agent Swarm (2-Bit · 192K q8)", badge="6-Agent 192K", tier="turbo",
            quant="UD-IQ2_XS", engram="cpu", ctx=196608, per_instance_ctx=196608,
            kv_type="q8_0", subagents=6, parent_comp=140000, child_comp=18000,
        ),
        _preset(
            id="l4-tesolo-v3-8slot", target="l4", model_family=mf, instance_slots=1,
            label="TESolo v3 quantized Swarm (8-Slot · 512K h_q4 · Our Port)", badge="TESolo v3 · GPU-Hot", tier="team",
            quant="UD-IQ4_XS", engram="cpu", ctx=524288, per_instance_ctx=131072,
            kv_type="h_q4_0", subagents=7, slots=8, parent_comp=108000, child_comp=24000,
            inference_engine="tesolo-v3",
        ),
    ])
    # --- L4 · Qwen4 · 2 Instances ---
    P.extend([
        _preset(
            id="l4-q4-i2-3bit", target="l4", model_family=mf, instance_slots=2,
            label="2× Solo 3-Bit XL (100% GPU · 32K/win)", badge="Default · ~1.3 CU/w", tier="balanced",
            default=True, quant="UD-Q3_K_XL", engram="cpu", ctx=65536, per_instance_ctx=32768,
            kv_type="f8_e4m3", subagents=0, parent_comp=26000,
        ),
        _preset(
            id="l4-q4-i2-4bit", target="l4", model_family=mf, instance_slots=2,
            label="2× Solo 4-Bit Hybrid (6L RAM · 64K/win)", badge="2× 4-Bit", tier="precision",
            quant="UD-IQ4_XS", engram="cpu", ctx=131072, per_instance_ctx=65536,
            kv_type="f8_e4m3", subagents=0, parent_comp=52000, extra_ot=_make_q4_ot(6),
        ),
        _preset(
            id="l4-q4-i2-team", target="l4", model_family=mf, instance_slots=2,
            label="2× 2-Agent Team (2-Bit · 96K/win FP8)", badge="2× Team", tier="team",
            quant="UD-IQ2_XS", engram="cpu", ctx=196608, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=2, parent_comp=64000, child_comp=16000,
        ),
    ])
    # --- L4 · Qwen4 · 3 Instances ---
    P.extend([
        _preset(
            id="l4-q4-i3-3bit", target="l4", model_family=mf, instance_slots=3,
            label="3× Solo 3-Bit XL (2L RAM · 32K/win)", badge="Default · ~0.9 CU/w", tier="balanced",
            default=True, quant="UD-Q3_K_XL", engram="cpu", ctx=98304, per_instance_ctx=32768,
            kv_type="f8_e4m3", subagents=0, parent_comp=26000, extra_ot=_make_q4_ot(2),
        ),
        _preset(
            id="l4-q4-i3-long", target="l4", model_family=mf, instance_slots=3,
            label="3× Solo Long (2-Bit · 96K/win FP8)", badge="3× 96K/win", tier="long_ctx",
            quant="UD-IQ2_XS", engram="cpu", ctx=262144, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=0, parent_comp=72000,
        ),
        _preset(
            id="l4-q4-i3-team", target="l4", model_family=mf, instance_slots=3,
            label="3× 2-Agent Team (2-Bit · 64K/win FP8)", badge="3× Team", tier="team",
            quant="UD-IQ2_XS", engram="cpu", ctx=196608, per_instance_ctx=65536,
            kv_type="f8_e4m3", subagents=2, parent_comp=48000, child_comp=12000,
        ),
    ])
    # --- L4 · Qwen4 · 4 Instances ---
    P.extend([
        _preset(
            id="l4-q4-i4-solo", target="l4", model_family=mf, instance_slots=4,
            label="4× Solo Long (2-Bit · 64K/win FP8)", badge="Default · ~0.6 CU/w", tier="balanced",
            default=True, quant="UD-IQ2_XS", engram="cpu", ctx=262144, per_instance_ctx=65536,
            kv_type="f8_e4m3", subagents=0, parent_comp=52000,
        ),
        _preset(
            id="l4-q4-i4-3bit", target="l4", model_family=mf, instance_slots=4,
            label="4× Solo 3-Bit Hybrid (5L RAM · 32K/win)", badge="4× 3-Bit", tier="precision",
            quant="UD-Q3_K_XL", engram="cpu", ctx=131072, per_instance_ctx=32768,
            kv_type="f8_e4m3", subagents=0, parent_comp=26000, extra_ot=_make_q4_ot(5),
        ),
        _preset(
            id="l4-q4-i4-team", target="l4", model_family=mf, instance_slots=4,
            label="4× Light Team (+1 Sub/win · 2-Bit · 48K)", badge="4× Team", tier="team",
            quant="UD-IQ2_XS", engram="cpu", ctx=196608, per_instance_ctx=49152,
            kv_type="f8_e4m3", subagents=1, parent_comp=36000, child_comp=10000,
        ),
    ])

    # =========================================================================
    # COLAB A100-40G STD (40.0 GiB VRAM / 83.5 GiB RAM / 1555 GB/s / 8.16-9.59 CU)
    # Valid instance_slots: (1, 2, 3, 4) · Ampere (NO FP8 — use f16 or q8_0)
    # =========================================================================
    # --- A100-40G · Qwen4 · 1 Instance ---
    P.extend([
        _preset(
            id="a100-40-balanced", target="a100-40", model_family=mf, instance_slots=1,
            label="Balanced 2-Agent (6-Bit · 256K q8)", badge="Default · 6-Bit", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="cpu", ctx=262144, per_instance_ctx=262144,
            kv_type="q8_0", subagents=2, parent_comp=208000, child_comp=42000,
        ),
        _preset(
            id="a100-40-precision-solo", target="a100-40", model_family=mf, instance_slots=1,
            label="Solo Precision (6-Bit · 192K f16)", badge="Solo · 6-Bit f16", tier="precision",
            quant="UD-Q6_K_XL", engram="cpu", ctx=196608, per_instance_ctx=196608,
            kv_type="f16", subagents=0, parent_comp=156000,
        ),
        _preset(
            id="a100-40-turbo-solo", target="a100-40", model_family=mf, instance_slots=1,
            label="Solo Turbo (4-Bit GPU PLE · 96K q8)", badge="Solo · GPU PLE", tier="turbo",
            quant="UD-Q4_K_XL", engram="gpu", ctx=98304, per_instance_ctx=98304,
            kv_type="q8_0", subagents=0, parent_comp=78000,
        ),
        _preset(
            id="a100-40-squad-4", target="a100-40", model_family=mf, instance_slots=1,
            label="4-Agent Squad (5-Bit · 256K q8)", badge="4-Agent Squad", tier="team",
            quant="UD-Q5_K_XL", engram="cpu", ctx=262144, per_instance_ctx=262144,
            kv_type="q8_0", subagents=4, parent_comp=208000, child_comp=32000,
            aliases=["a100-40-team-6"],
        ),
    ])
    # --- A100-40G · Qwen4 · 2 Instances ---
    P.extend([
        _preset(
            id="a100-40-q4-i2-q6", target="a100-40", model_family=mf, instance_slots=2,
            label="2× Solo 6-Bit (128K/win q8)", badge="Default · ~4.5 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="cpu", ctx=262144, per_instance_ctx=131072,
            kv_type="q8_0", subagents=0, parent_comp=104000,
        ),
        _preset(
            id="a100-40-q4-i2-turbo", target="a100-40", model_family=mf, instance_slots=2,
            label="2× Solo Turbo (4-Bit GPU PLE · 48K/win)", badge="2× GPU PLE", tier="turbo",
            quant="UD-Q4_K_XL", engram="gpu", ctx=98304, per_instance_ctx=49152,
            kv_type="q8_0", subagents=0, parent_comp=39000,
        ),
        _preset(
            id="a100-40-q4-i2-deep", target="a100-40", model_family=mf, instance_slots=2,
            label="2× Solo Deep (5-Bit · 4-Seat · 128K/win)", badge="2× Depth 4", tier="deep",
            quant="UD-Q5_K_XL", engram="cpu", ctx=262144, per_instance_ctx=131072,
            kv_type="q8_0", subagents=0, depth="4", parent_comp=104000,
        ),
        _preset(
            id="a100-40-q4-i2-team", target="a100-40", model_family=mf, instance_slots=2,
            label="2× 2-Agent Team (5-Bit · 128K/win q8)", badge="2× Team", tier="team",
            quant="UD-Q5_K_XL", engram="cpu", ctx=262144, per_instance_ctx=131072,
            kv_type="q8_0", subagents=2, parent_comp=96000, child_comp=24000,
        ),
    ])
    # --- A100-40G · Qwen4 · 3 Instances ---
    P.extend([
        _preset(
            id="a100-40-q4-i3-q6", target="a100-40", model_family=mf, instance_slots=3,
            label="3× Solo 6-Bit (96K/win q8)", badge="Default · ~3.0 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="cpu", ctx=262144, per_instance_ctx=98304,
            kv_type="q8_0", subagents=0, parent_comp=72000,
        ),
        _preset(
            id="a100-40-q4-i3-q5", target="a100-40", model_family=mf, instance_slots=3,
            label="3× Solo Long 5-Bit (128K/win · 384K pool)", badge="3× 128K/win", tier="long_ctx",
            quant="UD-Q5_K_XL", engram="cpu", ctx=393216, per_instance_ctx=131072,
            kv_type="q8_0", subagents=0, parent_comp=104000,
        ),
        _preset(
            id="a100-40-q4-i3-team", target="a100-40", model_family=mf, instance_slots=3,
            label="3× 2-Agent Team (4-Bit · 96K/win q8)", badge="3× Team", tier="team",
            quant="UD-Q4_K_XL", engram="cpu", ctx=262144, per_instance_ctx=98304,
            kv_type="q8_0", subagents=2, parent_comp=64000, child_comp=18000,
        ),
    ])
    # --- A100-40G · Qwen4 · 4 Instances ---
    P.extend([
        _preset(
            id="a100-40-q4-i4-q6", target="a100-40", model_family=mf, instance_slots=4,
            label="4× Solo 6-Bit (64K/win · 256K pool)", badge="Default · ~2.2 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="cpu", ctx=262144, per_instance_ctx=65536,
            kv_type="q8_0", subagents=0, parent_comp=52000,
        ),
        _preset(
            id="a100-40-q4-i4-team", target="a100-40", model_family=mf, instance_slots=4,
            label="4× Light Team (+1 Sub/win · 5-Bit · 64K)", badge="4× Team", tier="team",
            quant="UD-Q5_K_XL", engram="cpu", ctx=262144, per_instance_ctx=65536,
            kv_type="q8_0", subagents=1, parent_comp=48000, child_comp=12000,
        ),
        _preset(
            id="a100-40-q4-i4-squad", target="a100-40", model_family=mf, instance_slots=4,
            label="4× 2-Agent Squad (4-Bit · 64K/win)", badge="4× Squad", tier="turbo",
            quant="UD-Q4_K_XL", engram="cpu", ctx=262144, per_instance_ctx=65536,
            kv_type="q8_0", subagents=2, parent_comp=48000, child_comp=12000,
        ),
    ])

    # =========================================================================
    # COLAB A100-80G HR (80.0 GiB VRAM / 167.0 GiB RAM / 2039 GB/s / 11-13.1 CU)
    # Valid instance_slots: (1, 2, 3, 4, 6) · Ampere (NO FP8 — use f16 or q8_0)
    # =========================================================================
    # --- A100-80G · Qwen4 · 1 Instance ---
    P.extend([
        _preset(
            id="a100-squad-4", target="a100", model_family=mf, instance_slots=1,
            label="4-Agent Squad (6-Bit GPU PLE · 512K f16)", badge="Default · 4-Agent", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=4, parent_comp=208000, child_comp=52000,
        ),
        _preset(
            id="a100-ref-q8-solo", target="a100", model_family=mf, instance_slots=1,
            label="Solo Reference (8-Bit GPU PLE · 256K f16)", badge="Solo · 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=262144, per_instance_ctx=262144,
            kv_type="f16", subagents=0, parent_comp=208000,
            aliases=["a100-precision-solo", "a100-turbo-solo"],
        ),
        _preset(
            id="a100-solo-deep", target="a100", model_family=mf, instance_slots=1,
            label="Solo Deep (6-Bit · 4-Seat · 384K f16)", badge="Solo · Depth 4", tier="deep",
            quant="UD-Q6_K_XL", engram="gpu", ctx=393216, per_instance_ctx=393216,
            kv_type="f16", subagents=0, depth="4", parent_comp=208000,
        ),
        _preset(
            id="a100-swarm-12", target="a100", model_family=mf, instance_slots=1,
            label="12-Agent Swarm (5-Bit · 512K q8)", badge="12-Agent Swarm", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="q8_0", subagents=12, parent_comp=208000, child_comp=32000,
            aliases=["a100-team-8"],
        ),
        _preset(
            id="a100-full-bf16", target="a100", model_family=mf, instance_slots=1,
            label="Full Model 100% (BF16 · CPU PLE · 256K q8)", badge="Full · 16-Bit", tier="precision",
            quant="BF16", engram="cpu", ctx=262144, per_instance_ctx=262144,
            kv_type="q8_0", subagents=0, parent_comp=208000,
            aliases=["a100-bf16"],
        ),
    ])
    # --- A100-80G · Qwen4 · 2 Instances ---
    P.extend([
        _preset(
            id="a100-q4-i2-q6-team", target="a100", model_family=mf, instance_slots=2,
            label="2× 2-Agent Team (6-Bit · 256K/win f16)", badge="Default · ~6.0 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=2, parent_comp=180000, child_comp=48000,
        ),
        _preset(
            id="a100-q4-i2-q8", target="a100", model_family=mf, instance_slots=2,
            label="2× Solo Max (8-Bit · 256K/win q8)", badge="2× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="q8_0", subagents=0, parent_comp=208000,
        ),
        _preset(
            id="a100-q4-i2-deep", target="a100", model_family=mf, instance_slots=2,
            label="2× Solo Deep (6-Bit · 4-Seat · 256K/win)", badge="2× Depth 4", tier="deep",
            quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=0, depth="4", parent_comp=208000,
        ),
        _preset(
            id="a100-q4-i2-squad", target="a100", model_family=mf, instance_slots=2,
            label="2× 4-Agent Squad (5-Bit · 256K/win · 1M)", badge="2× Squad", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="q8_0", subagents=4, parent_comp=208000, child_comp=48000,
        ),
    ])
    # --- A100-80G · Qwen4 · 3 Instances ---
    P.extend([
        _preset(
            id="a100-q4-i3-q6-team", target="a100", model_family=mf, instance_slots=3,
            label="3× 2-Agent Team (6-Bit · 192K/win q8)", badge="Default · ~4.0 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=196608,
            kv_type="q8_0", subagents=2, parent_comp=128000, child_comp=32000,
        ),
        _preset(
            id="a100-q4-i3-q8", target="a100", model_family=mf, instance_slots=3,
            label="3× Solo Max (8-Bit · 192K/win q8)", badge="3× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=196608,
            kv_type="q8_0", subagents=0, parent_comp=140000,
        ),
        _preset(
            id="a100-q4-i3-squad", target="a100", model_family=mf, instance_slots=3,
            label="3× 4-Agent Squad (5-Bit · 256K/win · 768K)", badge="3× Squad", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=786432, per_instance_ctx=262144,
            kv_type="q8_0", subagents=4, parent_comp=180000, child_comp=40000,
        ),
    ])
    # --- A100-80G · Qwen4 · 4 Instances ---
    P.extend([
        _preset(
            id="a100-q4-i4-q6-team", target="a100", model_family=mf, instance_slots=4,
            label="4× 2-Agent Team (6-Bit · 128K/win · 512K)", badge="Default · ~3.0 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=131072,
            kv_type="q8_0", subagents=2, parent_comp=96000, child_comp=24000,
        ),
        _preset(
            id="a100-q4-i4-q8", target="a100", model_family=mf, instance_slots=4,
            label="4× Solo Max (8-Bit · 128K/win q8)", badge="4× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=131072,
            kv_type="q8_0", subagents=0, parent_comp=104000,
        ),
        _preset(
            id="a100-q4-i4-q6-long", target="a100", model_family=mf, instance_slots=4,
            label="4× Solo Long (6-Bit · 256K/win · 1M)", badge="4× 256K/win", tier="long_ctx",
            quant="UD-Q6_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="q8_0", subagents=0, parent_comp=208000,
        ),
        _preset(
            id="a100-q4-i4-squad", target="a100", model_family=mf, instance_slots=4,
            label="4× 4-Agent Turbo Squad (4-Bit · 768K q8)", badge="4× Squad", tier="turbo",
            quant="UD-Q4_K_XL", engram="gpu", ctx=786432, per_instance_ctx=196608,
            kv_type="q8_0", subagents=4, parent_comp=140000, child_comp=32000,
        ),
    ])
    # --- A100-80G · Qwen4 · 6 Instances ---
    P.extend([
        _preset(
            id="a100-q4-i6-q6-long", target="a100", model_family=mf, instance_slots=6,
            label="6× Solo Long (6-Bit · 128K/win · 768K)", badge="Default · ~2.0 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=786432, per_instance_ctx=131072,
            kv_type="q8_0", subagents=0, parent_comp=104000,
        ),
        _preset(
            id="a100-q4-i6-q8", target="a100", model_family=mf, instance_slots=6,
            label="6× Solo Max (8-Bit · 96K/win q8)", badge="6× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=98304,
            kv_type="q8_0", subagents=0, parent_comp=72000,
        ),
        _preset(
            id="a100-q4-i6-team", target="a100", model_family=mf, instance_slots=6,
            label="6× 2-Agent Team (5-Bit · 96K/win · 512K)", badge="6× Team", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=524288, per_instance_ctx=98304,
            kv_type="q8_0", subagents=2, parent_comp=64000, child_comp=16000,
        ),
    ])

    # =========================================================================
    # COLAB G4 BLACKWELL (96.0 GiB VRAM / 96.0 GiB RAM / 1800 GB/s / 11.2-12.4 CU)
    # Valid instance_slots: (1, 2, 3, 4, 6, 8) · Native Blackwell FP8 KV
    # =========================================================================
    # --- G4 · Qwen4 · 1 Instance ---
    P.extend([
        _preset(
            id="g4-squad-4", target="g4", model_family=mf, instance_slots=1,
            label="4-Agent Squad (6-Bit GPU PLE · 512K f16)", badge="Default · 4-Agent", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=4, parent_comp=208000, child_comp=64000,
            aliases=["g4-balanced-2", "g4-turbo-squad-4"],
        ),
        _preset(
            id="g4-solo-max", target="g4", model_family=mf, instance_slots=1,
            label="Solo Max (8-Bit GPU PLE · 512K f16)", badge="Solo · 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=524288,
            kv_type="f16", subagents=0, parent_comp=208000,
            aliases=["g4-turbo-solo", "g4-turbo-fp8kv"],
        ),
        _preset(
            id="g4-solo-deep", target="g4", model_family=mf, instance_slots=1,
            label="Solo Deep (8-Bit · 4-Seat · 384K f16)", badge="Solo · Depth 4", tier="deep",
            quant="UD-Q8_K_XL", engram="gpu", ctx=393216, per_instance_ctx=393216,
            kv_type="f16", subagents=0, depth="4", parent_comp=208000,
        ),
        _preset(
            id="g4-big-swarm-16", target="g4", model_family=mf, instance_slots=1,
            label="Big Swarm (16 Agents · 5-Bit · 1M q8 · Stock)", badge="16-Agent 1M", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="q8_0", subagents=16, parent_comp=208000, child_comp=42000,
            aliases=["g4-swarm-8"],
        ),
        _preset(
            id="g4-tesolo-v3-16slot", target="g4", model_family=mf, instance_slots=1,
            label="TESolo v3 quantized Big Swarm (16 Agents · 1M h_q4 · Our Port)", badge="TESolo v3 · Turbo", tier="turbo",
            quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="h_q4_0", subagents=16, slots=18, parent_comp=208000, child_comp=42000,
            inference_engine="tesolo-v3",
            aliases=["g4-tesolo-v3", "g4-quantized-16slot"],
        ),
        _preset(
            id="g4-full-bf16", target="g4", model_family=mf, instance_slots=1,
            label="Full Model 100% (BF16 · CPU PLE · 256K FP8)", badge="Full · 16-Bit", tier="precision",
            quant="BF16", engram="cpu", ctx=262144, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=0, parent_comp=208000,
            aliases=["g4-bf16"],
        ),
        _preset(
            id="g4-full-bf16-squad", target="g4", model_family=mf, instance_slots=1,
            label="Full Model Squad (BF16 · 2 Agents · 512K FP8)", badge="Full · 2-Agent", tier="balanced",
            quant="BF16", engram="cpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=2, parent_comp=208000, child_comp=52000,
        ),
        _preset(
            id="g4-full-bf16-1m", target="g4", model_family=mf, instance_slots=1,
            label="Full Model Solo Long (BF16 · 1M pool · 840K compact)", badge="Full · 1M Solo", tier="long_ctx",
            quant="BF16", engram="cpu", ctx=1048576, per_instance_ctx=1048576,
            kv_type="f8_e4m3", subagents=0, parent_comp=840000,
        ),
    ])
    # --- G4 · Qwen4 · 2 Instances ---
    P.extend([
        _preset(
            id="g4-q4-i2-q8-team", target="g4", model_family=mf, instance_slots=2,
            label="2× 2-Agent Team (8-Bit · 256K/win FP8)", badge="Default · ~5.9 CU/w", tier="balanced",
            default=True, quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=2, parent_comp=180000, child_comp=48000,
        ),
        _preset(
            id="g4-q4-i2-q8", target="g4", model_family=mf, instance_slots=2,
            label="2× Solo Max (8-Bit · 256K/win f16)", badge="2× 8-Bit f16", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=0, parent_comp=208000,
        ),
        _preset(
            id="g4-q4-i2-deep", target="g4", model_family=mf, instance_slots=2,
            label="2× Solo Deep (8-Bit · 4-Seat · 256K/win)", badge="2× Depth 4", tier="deep",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=0, depth="4", parent_comp=208000,
        ),
        _preset(
            id="g4-q4-i2-q6-squad", target="g4", model_family=mf, instance_slots=2,
            label="2× 4-Agent Squad (6-Bit · 256K/win · 1M)", badge="2× Squad", tier="team",
            quant="UD-Q6_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=4, parent_comp=208000, child_comp=56000,
        ),
    ])
    # --- G4 · Qwen4 · 3 Instances ---
    P.extend([
        _preset(
            id="g4-q4-i3-q6-team", target="g4", model_family=mf, instance_slots=3,
            label="3× 2-Agent Team (6-Bit · 256K/win · 1M)", badge="Default · ~3.9 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=2, parent_comp=180000, child_comp=48000,
        ),
        _preset(
            id="g4-q4-i3-q8", target="g4", model_family=mf, instance_slots=3,
            label="3× Solo Max (8-Bit · 256K/win · 1M FP8)", badge="3× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=0, parent_comp=208000,
        ),
        _preset(
            id="g4-q4-i3-q5-squad", target="g4", model_family=mf, instance_slots=3,
            label="3× 4-Agent Squad (5-Bit · 256K/win · 1M)", badge="3× Squad", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=4, parent_comp=180000, child_comp=42000,
        ),
    ])
    # --- G4 · Qwen4 · 4 Instances ---
    P.extend([
        _preset(
            id="g4-q4-i4-q6-team", target="g4", model_family=mf, instance_slots=4,
            label="4× 2-Agent Team (6-Bit · 256K/win · 1M)", badge="Default · ~2.9 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=2, parent_comp=160000, child_comp=42000,
        ),
        _preset(
            id="g4-q4-i4-q8", target="g4", model_family=mf, instance_slots=4,
            label="4× Solo Max (8-Bit · 256K/win · 1M FP8)", badge="4× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=0, parent_comp=208000,
        ),
        _preset(
            id="g4-q4-i4-deep", target="g4", model_family=mf, instance_slots=4,
            label="4× Solo Deep (6-Bit · 4-Seat · 192K/win)", badge="4× Depth 4", tier="deep",
            quant="UD-Q6_K_XL", engram="gpu", ctx=786432, per_instance_ctx=196608,
            kv_type="f8_e4m3", subagents=0, depth="4", parent_comp=156000,
        ),
        _preset(
            id="g4-q4-i4-squad", target="g4", model_family=mf, instance_slots=4,
            label="4× 4-Agent Squad (5-Bit · 192K/win · 768K)", badge="4× Squad", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=786432, per_instance_ctx=196608,
            kv_type="f8_e4m3", subagents=4, parent_comp=140000, child_comp=32000,
        ),
    ])
    # --- G4 · Qwen4 · 6 Instances ---
    P.extend([
        _preset(
            id="g4-q4-i6-q6-team", target="g4", model_family=mf, instance_slots=6,
            label="6× 2-Agent Team (6-Bit · 128K/win · 768K)", badge="Default · ~2.0 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=786432, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=2, parent_comp=96000, child_comp=24000,
        ),
        _preset(
            id="g4-q4-i6-q8", target="g4", model_family=mf, instance_slots=6,
            label="6× Solo Max (8-Bit · 192K/win · 1M FP8)", badge="6× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=1048576, per_instance_ctx=196608,
            kv_type="f8_e4m3", subagents=0, parent_comp=140000,
        ),
        _preset(
            id="g4-q4-i6-squad", target="g4", model_family=mf, instance_slots=6,
            label="6× 3-Agent Turbo Squad (4-Bit · 768K FP8)", badge="6× Squad", tier="turbo",
            quant="UD-Q4_K_XL", engram="gpu", ctx=786432, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=3, parent_comp=96000, child_comp=20000,
        ),
    ])
    # --- G4 · Qwen4 · 8 Instances ---
    P.extend([
        _preset(
            id="g4-q4-i8-q6-team", target="g4", model_family=mf, instance_slots=8,
            label="8× Light Team (+1 Sub/win · 6-Bit · 768K)", badge="Default · ~1.5 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=786432, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=1, parent_comp=72000, child_comp=18000,
        ),
        _preset(
            id="g4-q4-i8-q8", target="g4", model_family=mf, instance_slots=8,
            label="8× Solo Max (8-Bit · 96K/win · 768K FP8)", badge="8× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=786432, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=0, parent_comp=78000,
        ),
        _preset(
            id="g4-q4-i8-q5-team", target="g4", model_family=mf, instance_slots=8,
            label="8× 2-Agent Team (5-Bit · 96K/win · 768K)", badge="8× Team", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=786432, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=2, parent_comp=72000, child_comp=16000,
        ),
        _preset(
            id="g4-q4-i8-turbo", target="g4", model_family=mf, instance_slots=8,
            label="8× 2-Agent Turbo (4-Bit · 96K/win · 768K)", badge="8× Turbo", tier="turbo",
            quant="UD-Q4_K_XL", engram="gpu", ctx=786432, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=2, parent_comp=72000, child_comp=16000,
        ),
    ])

    # =========================================================================
    # COLAB H100 HOPPER (80.0 GiB VRAM / 176.0 GiB RAM / 3350 GB/s / 25.6-29.4 CU)
    # Valid instance_slots: (1, 2, 3, 4, 6) · Native Hopper FP8 KV (f8_e4m3)
    # =========================================================================
    # --- H100 · Qwen4 · 1 Instance ---
    P.extend([
        _preset(
            id="h100-squad-4", target="h100", model_family=mf, instance_slots=1,
            label="4-Agent Turbo Squad (6-Bit · 512K f16)", badge="Default · Turbo Squad", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=4, parent_comp=208000, child_comp=52000,
            aliases=["h100-balanced-2"],
        ),
        _preset(
            id="h100-solo-beast", target="h100", model_family=mf, instance_slots=1,
            label="Solo Max (8-Bit · 384K f16 · 540+ t/s)", badge="Solo · 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=393216, per_instance_ctx=393216,
            kv_type="f16", subagents=0, parent_comp=208000,
            aliases=["h100-turbo-solo", "h100-turbo-fp8kv"],
        ),
        _preset(
            id="h100-solo-deep", target="h100", model_family=mf, instance_slots=1,
            label="Solo Deep (8-Bit · 4-Seat · 256K f16)", badge="Solo · Depth 4", tier="deep",
            quant="UD-Q8_K_XL", engram="gpu", ctx=262144, per_instance_ctx=262144,
            kv_type="f16", subagents=0, depth="4", parent_comp=208000,
        ),
        _preset(
            id="h100-big-swarm-12", target="h100", model_family=mf, instance_slots=1,
            label="Hyper Swarm (12 Agents · 5-Bit · 512K FP8)", badge="12-Agent Hyper", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=12, parent_comp=208000, child_comp=32000,
            aliases=["h100-swarm-8"],
        ),
        _preset(
            id="h100-full-bf16", target="h100", model_family=mf, instance_slots=1,
            label="Full Model 100% (BF16 · CPU PLE · 256K FP8)", badge="Full · 16-Bit", tier="precision",
            quant="BF16", engram="cpu", ctx=262144, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=0, parent_comp=208000,
            aliases=["h100-bf16"],
        ),
    ])
    # --- H100 · Qwen4 · 2 Instances ---
    P.extend([
        _preset(
            id="h100-q4-i2-q6-team", target="h100", model_family=mf, instance_slots=2,
            label="2× 2-Agent Turbo Team (6-Bit · 256K f16)", badge="Default · ~13.8 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=2, parent_comp=180000, child_comp=48000,
        ),
        _preset(
            id="h100-q4-i2-q8", target="h100", model_family=mf, instance_slots=2,
            label="2× Solo Max (8-Bit · 256K/win FP8)", badge="2× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=0, parent_comp=208000,
        ),
        _preset(
            id="h100-q4-i2-deep", target="h100", model_family=mf, instance_slots=2,
            label="2× Solo Deep (6-Bit · 4-Seat · 256K f16)", badge="2× Depth 4", tier="deep",
            quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f16", subagents=0, depth="4", parent_comp=208000,
        ),
        _preset(
            id="h100-q4-i2-squad", target="h100", model_family=mf, instance_slots=2,
            label="2× 4-Agent Squad (5-Bit · 256K/win · 768K)", badge="2× Squad", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=786432, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=4, parent_comp=208000, child_comp=48000,
        ),
    ])
    # --- H100 · Qwen4 · 3 Instances ---
    P.extend([
        _preset(
            id="h100-q4-i3-q6-team", target="h100", model_family=mf, instance_slots=3,
            label="3× 2-Agent Team (6-Bit · 192K/win FP8)", badge="Default · ~9.2 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=196608,
            kv_type="f8_e4m3", subagents=2, parent_comp=128000, child_comp=32000,
        ),
        _preset(
            id="h100-q4-i3-q8", target="h100", model_family=mf, instance_slots=3,
            label="3× Solo Max (8-Bit · 192K/win FP8)", badge="3× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=196608,
            kv_type="f8_e4m3", subagents=0, parent_comp=140000,
        ),
        _preset(
            id="h100-q4-i3-squad", target="h100", model_family=mf, instance_slots=3,
            label="3× 4-Agent Squad (5-Bit · 256K/win · 768K)", badge="3× Squad", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=786432, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=4, parent_comp=180000, child_comp=40000,
        ),
    ])
    # --- H100 · Qwen4 · 4 Instances ---
    P.extend([
        _preset(
            id="h100-q4-i4-q6-team", target="h100", model_family=mf, instance_slots=4,
            label="4× 2-Agent Team (6-Bit · 128K/win · 512K)", badge="Default · ~6.9 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=524288, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=2, parent_comp=96000, child_comp=24000,
        ),
        _preset(
            id="h100-q4-i4-q8", target="h100", model_family=mf, instance_slots=4,
            label="4× Solo Max (8-Bit · 128K/win FP8)", badge="4× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000,
        ),
        _preset(
            id="h100-q4-i4-q6-long", target="h100", model_family=mf, instance_slots=4,
            label="4× Solo Long (6-Bit · 192K/win · 768K)", badge="4× 192K/win", tier="long_ctx",
            quant="UD-Q6_K_XL", engram="gpu", ctx=786432, per_instance_ctx=196608,
            kv_type="f8_e4m3", subagents=0, parent_comp=156000,
        ),
        _preset(
            id="h100-q4-i4-squad", target="h100", model_family=mf, instance_slots=4,
            label="4× 4-Agent Turbo Squad (4-Bit · 768K FP8)", badge="4× Squad", tier="turbo",
            quant="UD-Q4_K_XL", engram="gpu", ctx=786432, per_instance_ctx=196608,
            kv_type="f8_e4m3", subagents=4, parent_comp=140000, child_comp=32000,
        ),
    ])
    # --- H100 · Qwen4 · 6 Instances ---
    P.extend([
        _preset(
            id="h100-q4-i6-q6-long", target="h100", model_family=mf, instance_slots=6,
            label="6× Solo Long (6-Bit · 128K/win · 768K)", badge="Default · ~4.6 CU/w", tier="balanced",
            default=True, quant="UD-Q6_K_XL", engram="gpu", ctx=786432, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000,
        ),
        _preset(
            id="h100-q4-i6-q8", target="h100", model_family=mf, instance_slots=6,
            label="6× Solo Max (8-Bit · 96K/win FP8)", badge="6× 8-Bit", tier="precision",
            quant="UD-Q8_K_XL", engram="gpu", ctx=524288, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=0, parent_comp=72000,
        ),
        _preset(
            id="h100-q4-i6-team", target="h100", model_family=mf, instance_slots=6,
            label="6× 2-Agent Team (5-Bit · 96K/win · 512K)", badge="6× Team", tier="team",
            quant="UD-Q5_K_XL", engram="gpu", ctx=524288, per_instance_ctx=98304,
            kv_type="f8_e4m3", subagents=2, parent_comp=64000, child_comp=16000,
        ),
    ])

    return P


def _build_flash_next_presets() -> list[dict[str, Any]]:
    mf = FLASH_NEXT_MODEL_FAMILY
    P: list[dict[str, Any]] = []

    # =========================================================================
    # DESKTOP · 16 GB Desktop GPU (15.93 GiB VRAM / 31.0 GiB RAM / mmap PLE / no MTP)
    # Valid instance_slots: (1,) — 2× 125B hybrid would exceed 26G avail RAM
    # =========================================================================
    P.extend([
        _preset(
            id="desktop-fn-iq1s-solo", target="desktop", model_family=mf, instance_slots=1,
            label="Solo Hybrid 32K (IQ1_S · 14L GPU + 34L RAM)", badge="Default · Free", tier="hybrid",
            default=True, quant="UD-IQ1_S", engram="cpu", ple_quant="iq4_nl",
            ctx=32768, per_instance_ctx=32768, kv_type="f8_e4m3",
            subagents=0, parent_comp=26000, extra_ot=_make_fn_ot(34), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="desktop-fn-iq1s-64k", target="desktop", model_family=mf, instance_slots=1,
            label="Solo Hybrid 64K (IQ1_S · 13L GPU + 35L RAM)", badge="Hybrid · 64K", tier="long_ctx",
            quant="UD-IQ1_S", engram="cpu", ple_quant="iq4_nl",
            ctx=65536, per_instance_ctx=65536, kv_type="f8_e4m3",
            subagents=0, parent_comp=52000, extra_ot=_make_fn_ot(35), mmap_ple=True, use_mtp=False,
        ),
    ])

    # =========================================================================
    # COLAB T4 HIGH-RAM (15.0 GiB VRAM / 51.0 GiB RAM / mmap PLE / no MTP)
    # Valid instance_slots: (1,) · Turing (NO FP8 — use q8_0)
    # =========================================================================
    P.extend([
        _preset(
            id="t4-fn-iq1m-solo", target="t4", model_family=mf, instance_slots=1,
            label="Budget Hybrid (IQ1_M · 11L GPU + 37L RAM · 64K)", badge="Default · Cheap", tier="hybrid",
            default=True, quant="UD-IQ1_M", engram="cpu", ple_quant="iq4_nl",
            ctx=65536, per_instance_ctx=65536, kv_type="q8_0",
            subagents=0, parent_comp=52000, extra_ot=_make_fn_ot(37), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="t4-fn-iq2xs-solo", target="t4", model_family=mf, instance_slots=1,
            label="Budget 2.3-Bit (IQ2_XS · 9L GPU + 39L RAM · 48K)", badge="Hybrid · 2.3b", tier="precision",
            quant="UD-IQ2_XS", engram="cpu", ple_quant="iq4_nl",
            ctx=49152, per_instance_ctx=49152, kv_type="q8_0",
            subagents=0, parent_comp=39000, extra_ot=_make_fn_ot(39), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="t4-fn-iq1m-long", target="t4", model_family=mf, instance_slots=1,
            label="Budget Long 96K (IQ1_M · 10L GPU + 38L RAM)", badge="Hybrid · 96K", tier="long_ctx",
            quant="UD-IQ1_M", engram="cpu", ple_quant="iq4_nl",
            ctx=98304, per_instance_ctx=98304, kv_type="q8_0",
            subagents=0, parent_comp=78000, extra_ot=_make_fn_ot(38), mmap_ple=True, use_mtp=False,
        ),
    ])

    # =========================================================================
    # COLAB L4 ADA (22.5 GiB VRAM / 53.0 GiB RAM / mmap PLE / no MTP / FP8 KV)
    # Valid instance_slots: (1, 2)
    # =========================================================================
    # --- L4 · Flash-Next · 1 Instance ---
    P.extend([
        _preset(
            id="l4-fn-iq1m-solo", target="l4", model_family=mf, instance_slots=1,
            label="Fast Hybrid 96K (IQ1_M · 21L GPU + 27L RAM)", badge="Default · 96K", tier="hybrid",
            default=True, quant="UD-IQ1_M", engram="cpu", ple_quant="iq4_nl",
            ctx=98304, per_instance_ctx=98304, kv_type="f8_e4m3",
            subagents=0, parent_comp=78000, extra_ot=_make_fn_ot(27), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="l4-fn-iq2xs-solo", target="l4", model_family=mf, instance_slots=1,
            label="Sharp 2.3-Bit (IQ2_XS · 17L GPU + 31L RAM · 64K)", badge="Hybrid · 2.3b", tier="balanced",
            quant="UD-IQ2_XS", engram="cpu", ple_quant="iq4_nl",
            ctx=65536, per_instance_ctx=65536, kv_type="f8_e4m3",
            subagents=0, parent_comp=52000, extra_ot=_make_fn_ot(31), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="l4-fn-q2kxl-solo", target="l4", model_family=mf, instance_slots=1,
            label="XL 2.6-Bit (Q2_K_XL · 15L GPU + 33L RAM · 64K)", badge="Hybrid · 2.6b", tier="precision",
            quant="UD-Q2_K_XL", engram="cpu", ple_quant="iq4_nl",
            ctx=65536, per_instance_ctx=65536, kv_type="f8_e4m3",
            subagents=0, parent_comp=52000, extra_ot=_make_fn_ot(33), mmap_ple=True, use_mtp=False,
        ),
    ])
    # --- L4 · Flash-Next · 2 Instances ---
    P.extend([
        _preset(
            id="l4-fn-i2-iq1m", target="l4", model_family=mf, instance_slots=2,
            label="2× Fast Hybrid (IQ1_M · 20L GPU · 64K/win)", badge="Default · ~1.3 CU/w", tier="balanced",
            default=True, quant="UD-IQ1_M", engram="cpu", ple_quant="iq4_nl",
            ctx=131072, per_instance_ctx=65536, kv_type="f8_e4m3",
            subagents=0, parent_comp=52000, extra_ot=_make_fn_ot(28), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="l4-fn-i2-iq2xs", target="l4", model_family=mf, instance_slots=2,
            label="2× Sharp 2.3-Bit (IQ2_XS · 16L GPU · 48K/win)", badge="2× 2.3-Bit", tier="precision",
            quant="UD-IQ2_XS", engram="cpu", ple_quant="iq4_nl",
            ctx=98304, per_instance_ctx=49152, kv_type="f8_e4m3",
            subagents=0, parent_comp=39000, extra_ot=_make_fn_ot(32), mmap_ple=True, use_mtp=False,
        ),
    ])

    # =========================================================================
    # COLAB A100-40G STD (40.0 GiB VRAM / 83.5 GiB RAM / RAM PLE / no MTP / q8_0)
    # Valid instance_slots: (1, 2)
    # =========================================================================
    # --- A100-40G · Flash-Next · 1 Instance ---
    P.extend([
        _preset(
            id="a100-40-fn-iq1s-gpu", target="a100-40", model_family=mf, instance_slots=1,
            label="All-GPU Fast (IQ1_S · 100% HBM · 64K q8)", badge="Default · 100% GPU", tier="turbo",
            default=True, quant="UD-IQ1_S", engram="cpu", ple_quant="iq4_nl",
            ctx=65536, per_instance_ctx=65536, kv_type="q8_0",
            subagents=0, parent_comp=52000, mmap_ple=False, use_mtp=False,
            aliases=["a100-40-fn-iq1m-gpu"],
        ),
        _preset(
            id="a100-40-fn-iq2xs-hybrid", target="a100-40", model_family=mf, instance_slots=1,
            label="Sharp 2.3-Bit (IQ2_XS · 36L GPU + 12L RAM · 128K)", badge="Hybrid · 128K", tier="balanced",
            quant="UD-IQ2_XS", engram="cpu", ple_quant="iq4_nl",
            ctx=131072, per_instance_ctx=131072, kv_type="q8_0",
            subagents=0, parent_comp=104000, extra_ot=_make_fn_ot(12), mmap_ple=False, use_mtp=False,
        ),
        _preset(
            id="a100-40-fn-iq4xs-hybrid", target="a100-40", model_family=mf, instance_slots=1,
            label="4-Bit Precision (IQ4_XS · 24L GPU + 24L RAM · 128K)", badge="Hybrid · 4-Bit", tier="precision",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="iq4_nl",
            ctx=131072, per_instance_ctx=131072, kv_type="q8_0",
            subagents=0, parent_comp=104000, extra_ot=_make_fn_ot(24), mmap_ple=False, use_mtp=False,
        ),
    ])
    # --- A100-40G · Flash-Next · 2 Instances ---
    P.extend([
        _preset(
            id="a100-40-fn-i2-iq1s", target="a100-40", model_family=mf, instance_slots=2,
            label="2× Fast Hybrid (IQ1_S · 46L GPU · 64K/win)", badge="Default · ~4.5 CU/w", tier="balanced",
            default=True, quant="UD-IQ1_S", engram="cpu", ple_quant="iq4_nl",
            ctx=131072, per_instance_ctx=65536, kv_type="q8_0",
            subagents=0, parent_comp=52000, extra_ot=_make_fn_ot(2), mmap_ple=False, use_mtp=False,
        ),
        _preset(
            id="a100-40-fn-i2-iq2xs", target="a100-40", model_family=mf, instance_slots=2,
            label="2× Sharp 2.3-Bit (IQ2_XS · 34L GPU · 96K/win)", badge="2× 96K/win", tier="long_ctx",
            quant="UD-IQ2_XS", engram="cpu", ple_quant="iq4_nl",
            ctx=196608, per_instance_ctx=98304, kv_type="q8_0",
            subagents=0, parent_comp=78000, extra_ot=_make_fn_ot(14), mmap_ple=False, use_mtp=False,
        ),
        _preset(
            id="a100-40-fn-i2-iq4xs", target="a100-40", model_family=mf, instance_slots=2,
            label="2× 4-Bit Precision (IQ4_XS · 23L GPU · 64K/win)", badge="2× 4-Bit", tier="precision",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="iq4_nl",
            ctx=131072, per_instance_ctx=65536, kv_type="q8_0",
            subagents=0, parent_comp=52000, extra_ot=_make_fn_ot(25), mmap_ple=False, use_mtp=False,
        ),
    ])

    # =========================================================================
    # COLAB A100-80G HR (80.0 GiB VRAM / 167.0 GiB RAM / Q8 PLE / MTP / q8_0+f16)
    # Valid instance_slots: (1, 2, 3, 4)
    # =========================================================================
    # --- A100-80G · Flash-Next · 1 Instance ---
    P.extend([
        _preset(
            id="a100-fn-solo-max", target="a100", model_family=mf, instance_slots=1,
            label="Solo Max (IQ4_XS + Q8 PLE · 256K f16)", badge="Default · Q8 PLE", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=262144, kv_type="f16",
            subagents=0, parent_comp=208000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-q4kxl-hybrid", target="a100", model_family=mf, instance_slots=1,
            label="Solo XL Hybrid (Q4_K_XL · 38L GPU + Q8 PLE)", badge="Solo · Q4_K_XL", tier="precision",
            quant="UD-Q4_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=262144, kv_type="f16",
            subagents=0, parent_comp=208000, extra_ot=_make_fn_ot(10), mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-solo-long", target="a100", model_family=mf, instance_slots=1,
            label="Solo Long 512K (IQ4_XS + Q8 PLE · YaRN q8)", badge="Solo · 512K YaRN", tier="long_ctx",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=524288, kv_type="q8_0",
            subagents=0, parent_comp=384000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-squad-4", target="a100", model_family=mf, instance_slots=1,
            label="4-Agent Squad (Q3_K_XL + Q8 PLE · 384K q8)", badge="4-Agent Squad", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=393216, per_instance_ctx=262144, kv_type="q8_0",
            subagents=4, parent_comp=208000, child_comp=64000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- A100-80G · Flash-Next · 2 Instances ---
    P.extend([
        _preset(
            id="a100-fn-i2-max", target="a100", model_family=mf, instance_slots=2,
            label="2× Solo 4-Bit (IQ4_XS + Q8 PLE · 256K/win)", badge="Default · ~6.0 CU/w", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=262144, kv_type="q8_0",
            subagents=0, parent_comp=208000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-i2-f16", target="a100", model_family=mf, instance_slots=2,
            label="2× Native f16-KV (IQ4_XS + Q8 PLE · 128K/w)", badge="2× Native f16", tier="precision",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=131072, kv_type="f16",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-i2-deep", target="a100", model_family=mf, instance_slots=2,
            label="2× Deep 4-Seat (Q3_K_XL + Q8 PLE · 192K/w)", badge="2× Depth 4", tier="deep",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=393216, per_instance_ctx=196608, kv_type="q8_0",
            subagents=0, depth="4", parent_comp=156000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-i2-team", target="a100", model_family=mf, instance_slots=2,
            label="2× 2-Agent Team (Q3_K_XL + Q8 PLE · 256K/w)", badge="2× Team", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=262144, kv_type="q8_0",
            subagents=2, parent_comp=160000, child_comp=40000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- A100-80G · Flash-Next · 3 Instances ---
    P.extend([
        _preset(
            id="a100-fn-i3-iq4", target="a100", model_family=mf, instance_slots=3,
            label="3× Solo 4-Bit (IQ4_XS + Q8 PLE · 192K/win)", badge="Default · ~4.0 CU/w", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="q8_0",
            subagents=0, parent_comp=140000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-i3-f16", target="a100", model_family=mf, instance_slots=3,
            label="3× Lossless KV (Q3_K_XL + Q8 PLE · 128K f16)", badge="3× f16 KV", tier="precision",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=393216, per_instance_ctx=131072, kv_type="f16",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-i3-deep", target="a100", model_family=mf, instance_slots=3,
            label="3× Deep 4-Seat (Q3_K_XL + Q8 PLE · 192K/w)", badge="3× Depth 4", tier="deep",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="q8_0",
            subagents=0, depth="4", parent_comp=140000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-i3-team", target="a100", model_family=mf, instance_slots=3,
            label="3× 2-Agent Team (Q3_K_XL + Q8 PLE · 192K/w)", badge="3× Team", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="q8_0",
            subagents=2, parent_comp=120000, child_comp=28000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- A100-80G · Flash-Next · 4 Instances ---
    P.extend([
        _preset(
            id="a100-fn-i4-iq4", target="a100", model_family=mf, instance_slots=4,
            label="4× Solo 4-Bit (IQ4_XS + Q8 PLE · 128K/win)", badge="Default · ~3.0 CU/w", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="q8_0",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-i4-q3", target="a100", model_family=mf, instance_slots=4,
            label="4× Solo 3-Bit XL (Q3_K_XL + Q8 PLE · 128K)", badge="4× 3-Bit Fast", tier="turbo",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="q8_0",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="a100-fn-i4-team", target="a100", model_family=mf, instance_slots=4,
            label="4× 2-Agent Team (Q3_K_XL + Q8 PLE · 128K/w)", badge="4× Team", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="q8_0",
            subagents=2, parent_comp=96000, child_comp=24000, mmap_ple=False, use_mtp=True,
        ),
    ])

    # =========================================================================
    # COLAB G4 BLACKWELL (96.0 GiB VRAM / 96.0 GiB RAM / Q8 PLE / MTP / FP8 KV)
    # ★ BEST FIT FOR 125B FLASH-NEXT · Valid instance_slots: (1, 2, 3, 4)
    # =========================================================================
    # --- G4 · Flash-Next · 1 Instance ---
    P.extend([
        _preset(
            id="g4-fn-solo-max", target="g4", model_family=mf, instance_slots=1,
            label="Solo Max (Q4_K_XL + Q8 PLE · 256K f16)", badge="Default · Flagship", tier="precision",
            default=True, quant="UD-Q4_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=262144, kv_type="f16",
            subagents=0, parent_comp=208000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-solo-long", target="g4", model_family=mf, instance_slots=1,
            label="Solo Long 512K (Q4_K_XL + Q8 PLE · FP8-KV)", badge="Solo · 512K YaRN", tier="long_ctx",
            quant="UD-Q4_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=524288, kv_type="f8_e4m3",
            subagents=0, parent_comp=384000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-solo-deep", target="g4", model_family=mf, instance_slots=1,
            label="Solo Deep (IQ4_XS + Q8 PLE · 4-Seat f16)", badge="Solo · Depth 4", tier="deep",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=262144, kv_type="f16",
            subagents=0, depth="4", parent_comp=208000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-squad-4", target="g4", model_family=mf, instance_slots=1,
            label="4-Agent Squad (IQ4_XS + Q8 PLE · 384K FP8)", badge="4-Agent Squad", tier="team",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=393216, per_instance_ctx=262144, kv_type="f8_e4m3",
            subagents=4, parent_comp=208000, child_comp=64000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- G4 · Flash-Next · 2 Instances ---
    P.extend([
        _preset(
            id="g4-fn-i2-max", target="g4", model_family=mf, instance_slots=2,
            label="2× Flagship (Q4_K_XL + Q8 PLE · 256K/win)", badge="Default · ~5.9 CU/w", tier="precision",
            default=True, quant="UD-Q4_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=262144, kv_type="f8_e4m3",
            subagents=0, parent_comp=208000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-i2-f16", target="g4", model_family=mf, instance_slots=2,
            label="2× Lossless KV (Q4_K_XL + Q8 PLE · 128K f16)", badge="2× f16 KV", tier="balanced",
            quant="UD-Q4_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=131072, kv_type="f16",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-i2-deep", target="g4", model_family=mf, instance_slots=2,
            label="2× Deep 4-Seat (IQ4_XS + Q8 PLE · 256K/win)", badge="2× Depth 4", tier="deep",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=262144, kv_type="f8_e4m3",
            subagents=0, depth="4", parent_comp=208000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-i2-team", target="g4", model_family=mf, instance_slots=2,
            label="2× 2-Agent Team (IQ4_XS + Q8 PLE · 256K/w)", badge="2× Team", tier="team",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=262144, kv_type="f8_e4m3",
            subagents=2, parent_comp=160000, child_comp=40000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- G4 · Flash-Next · 3 Instances ---
    P.extend([
        _preset(
            id="g4-fn-i3-max", target="g4", model_family=mf, instance_slots=3,
            label="3× Flagship (Q4_K_XL + Q8 PLE · 192K/win)", badge="Default · ~3.9 CU/w", tier="precision",
            default=True, quant="UD-Q4_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="f8_e4m3",
            subagents=0, parent_comp=140000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-i3-f16", target="g4", model_family=mf, instance_slots=3,
            label="3× Lossless KV (IQ4_XS + Q8 PLE · 128K f16)", badge="3× f16 KV", tier="balanced",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=393216, per_instance_ctx=131072, kv_type="f16",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-i3-deep", target="g4", model_family=mf, instance_slots=3,
            label="3× Deep 4-Seat (IQ4_XS + Q8 PLE · 192K/w)", badge="3× Depth 4", tier="deep",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="f8_e4m3",
            subagents=0, depth="4", parent_comp=140000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-i3-team", target="g4", model_family=mf, instance_slots=3,
            label="3× 2-Agent Team (IQ4_XS + Q8 PLE · 192K/w)", badge="3× Team", tier="team",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="f8_e4m3",
            subagents=2, parent_comp=120000, child_comp=28000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- G4 · Flash-Next · 4 Instances ---
    P.extend([
        _preset(
            id="g4-fn-i4-max", target="g4", model_family=mf, instance_slots=4,
            label="4× Flagship (Q4_K_XL + Q8 PLE · 128K/win)", badge="Default · ~2.9 CU/w", tier="precision",
            default=True, quant="UD-Q4_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="f8_e4m3",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-i4-f16", target="g4", model_family=mf, instance_slots=4,
            label="4× Lossless KV (IQ4_XS + Q8 PLE · 128K f16)", badge="4× f16 KV", tier="balanced",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="f16",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="g4-fn-i4-team", target="g4", model_family=mf, instance_slots=4,
            label="4× 2-Agent Team (IQ4_XS + Q8 PLE · 128K/w)", badge="4× Team", tier="team",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="f8_e4m3",
            subagents=2, parent_comp=96000, child_comp=24000, mmap_ple=False, use_mtp=True,
        ),
    ])

    # =========================================================================
    # COLAB H100 HOPPER (80.0 GiB VRAM / 176.0 GiB RAM / Q8 PLE / MTP / FP8 KV)
    # Valid instance_slots: (1, 2, 3, 4)
    # =========================================================================
    # --- H100 · Flash-Next · 1 Instance ---
    P.extend([
        _preset(
            id="h100-fn-solo-max", target="h100", model_family=mf, instance_slots=1,
            label="Solo Max (IQ4_XS + Q8 PLE · 256K f16)", badge="Default · 277 t/s", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=262144, kv_type="f16",
            subagents=0, parent_comp=208000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-q4kxl-hybrid", target="h100", model_family=mf, instance_slots=1,
            label="Solo XL Hybrid (Q4_K_XL · 38L GPU + Q8 PLE)", badge="Solo · Q4_K_XL", tier="precision",
            quant="UD-Q4_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=262144, kv_type="f16",
            subagents=0, parent_comp=208000, extra_ot=_make_fn_ot(10), mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-solo-long", target="h100", model_family=mf, instance_slots=1,
            label="Solo Long 512K (IQ4_XS + Q8 PLE · FP8-KV)", badge="Solo · 512K YaRN", tier="long_ctx",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=524288, kv_type="f8_e4m3",
            subagents=0, parent_comp=384000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-squad-4", target="h100", model_family=mf, instance_slots=1,
            label="4-Agent Squad (Q3_K_XL + Q8 PLE · 384K FP8)", badge="4-Agent Squad", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=393216, per_instance_ctx=262144, kv_type="f8_e4m3",
            subagents=4, parent_comp=208000, child_comp=64000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- H100 · Flash-Next · 2 Instances ---
    P.extend([
        _preset(
            id="h100-fn-i2-max", target="h100", model_family=mf, instance_slots=2,
            label="2× Solo 4-Bit (IQ4_XS + Q8 PLE · 256K/win)", badge="Default · ~13.8 CU/w", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=262144, kv_type="f8_e4m3",
            subagents=0, parent_comp=208000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-i2-f16", target="h100", model_family=mf, instance_slots=2,
            label="2× Native f16-KV (IQ4_XS + Q8 PLE · 128K/w)", badge="2× Native f16", tier="precision",
            quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=262144, per_instance_ctx=131072, kv_type="f16",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-i2-deep", target="h100", model_family=mf, instance_slots=2,
            label="2× Deep 4-Seat (Q3_K_XL + Q8 PLE · 192K/w)", badge="2× Depth 4", tier="deep",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=393216, per_instance_ctx=196608, kv_type="f8_e4m3",
            subagents=0, depth="4", parent_comp=156000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-i2-team", target="h100", model_family=mf, instance_slots=2,
            label="2× 2-Agent Team (Q3_K_XL + Q8 PLE · 256K/w)", badge="2× Team", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=262144, kv_type="f8_e4m3",
            subagents=2, parent_comp=160000, child_comp=40000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- H100 · Flash-Next · 3 Instances ---
    P.extend([
        _preset(
            id="h100-fn-i3-iq4", target="h100", model_family=mf, instance_slots=3,
            label="3× Solo 4-Bit (IQ4_XS + Q8 PLE · 192K/win)", badge="Default · ~9.2 CU/w", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="f8_e4m3",
            subagents=0, parent_comp=140000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-i3-f16", target="h100", model_family=mf, instance_slots=3,
            label="3× Lossless KV (Q3_K_XL + Q8 PLE · 128K f16)", badge="3× f16 KV", tier="precision",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=393216, per_instance_ctx=131072, kv_type="f16",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-i3-deep", target="h100", model_family=mf, instance_slots=3,
            label="3× Deep 4-Seat (Q3_K_XL + Q8 PLE · 192K/w)", badge="3× Depth 4", tier="deep",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="f8_e4m3",
            subagents=0, depth="4", parent_comp=140000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-i3-team", target="h100", model_family=mf, instance_slots=3,
            label="3× 2-Agent Team (Q3_K_XL + Q8 PLE · 192K/w)", badge="3× Team", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=196608, kv_type="f8_e4m3",
            subagents=2, parent_comp=120000, child_comp=28000, mmap_ple=False, use_mtp=True,
        ),
    ])
    # --- H100 · Flash-Next · 4 Instances ---
    P.extend([
        _preset(
            id="h100-fn-i4-iq4", target="h100", model_family=mf, instance_slots=4,
            label="4× Solo 4-Bit (IQ4_XS + Q8 PLE · 128K/win)", badge="Default · ~6.9 CU/w", tier="balanced",
            default=True, quant="UD-IQ4_XS", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="f8_e4m3",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-i4-q3", target="h100", model_family=mf, instance_slots=4,
            label="4× Solo 3-Bit XL (Q3_K_XL + Q8 PLE · 128K)", badge="4× 3-Bit Fast", tier="turbo",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="f8_e4m3",
            subagents=0, parent_comp=104000, mmap_ple=False, use_mtp=True,
        ),
        _preset(
            id="h100-fn-i4-team", target="h100", model_family=mf, instance_slots=4,
            label="4× 2-Agent Team (Q3_K_XL + Q8 PLE · 128K/w)", badge="4× Team", tier="team",
            quant="UD-Q3_K_XL", engram="cpu", ple_quant="q8_0",
            ctx=524288, per_instance_ctx=131072, kv_type="f8_e4m3",
            subagents=2, parent_comp=96000, child_comp=24000, mmap_ple=False, use_mtp=True,
        ),
    ])

    return P


def _build_deepseek41_presets() -> list[dict[str, Any]]:
    """Hand-crafted Pareto presets for DeepSeek-V4.1-Flash-1214 GGUF on Colab G4 / H100 / A100-80G.

    Uses upstream ggml-org/llama.cpp b13358 MoE CPU offloading (-ncmoe + SLRU GPU cache) + lazy
    Engram SSD streaming (--load-mode mmap --lazy-mode on -ot per_layer_token_embd.weight=CPU).
    UD-IQ1_S (217 GiB total) is the default because it fits Colab's /dev/shm + /content split cleanly.
    """
    mf = DEEPSEEK41_MODEL_FAMILY
    P: list[dict[str, Any]] = []

    # --- G4 RTX PRO 6000 (96 GiB VRAM / 96-176 GiB RAM) · 1 Instance ---
    P.extend([
        _preset(
            id="g4-ds41-balanced", target="g4", model_family=mf, instance_slots=1,
            label="Balanced 1-Bit S (128K FP8 · 14L RAM · Engram SSD)", badge="Default · Fits Colab", tier="balanced",
            default=True, quant="UD-IQ1_S", engram="cpu", ctx=131072, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(14), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="g4-ds41-deep", target="g4", model_family=mf, instance_slots=1,
            label="Deep Context 1-Bit S (256K FP8 · 16L RAM)", badge="256K · Agents", tier="long_ctx",
            quant="UD-IQ1_S", engram="cpu", ctx=262144, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=1, parent_comp=192000, child_comp=48000, output_limit=24576,
            extra_ot=_make_q4_ot(16), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="g4-ds41-1m", target="g4", model_family=mf, instance_slots=1,
            label="Native 1M Context 1-Bit S (1M K8/V4 · 18L RAM)", badge="1M Native", tier="ultra_ctx",
            quant="UD-IQ1_S", engram="cpu", ctx=1048576, per_instance_ctx=1048576,
            kv_type="q8_0/q4_0", subagents=0, parent_comp=786432, output_limit=32768,
            extra_ot=_make_q4_ot(18), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="g4-ds41-iq1m", target="g4", model_family=mf, instance_slots=1,
            label="Higher-Quality 1-Bit M (128K FP8 · 19L RAM · 233G disk)", badge="IQ1_M · High-Disk", tier="precision",
            quant="UD-IQ1_M", engram="cpu", ctx=131072, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(19), mmap_ple=True, use_mtp=False,
        ),
    ])
    # --- G4 · 2 Instances ---
    P.extend([
        _preset(
            id="g4-ds41-i2-balanced", target="g4", model_family=mf, instance_slots=2,
            label="2× Shared 1-Bit S (128K/win · 256K Pool · 16L RAM)", badge="Default · 2 Win", tier="balanced",
            default=True, quant="UD-IQ1_S", engram="cpu", ctx=262144, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(16), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="g4-ds41-i2-deep", target="g4", model_family=mf, instance_slots=2,
            label="2× Deep 1-Bit S (256K/win · 512K Pool · 17L RAM)", badge="2× 256K", tier="long_ctx",
            quant="UD-IQ1_S", engram="cpu", ctx=524288, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=0, parent_comp=208000, output_limit=24576,
            extra_ot=_make_q4_ot(17), mmap_ple=True, use_mtp=False,
        ),
    ])

    # --- H100 Hopper (80 GiB VRAM / 176 GiB RAM) · 1 Instance ---
    P.extend([
        _preset(
            id="h100-ds41-balanced", target="h100", model_family=mf, instance_slots=1,
            label="Balanced 1-Bit S (128K FP8 · 20L RAM · Engram SSD)", badge="Default · Fits Colab", tier="balanced",
            default=True, quant="UD-IQ1_S", engram="cpu", ctx=131072, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(20), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="h100-ds41-deep", target="h100", model_family=mf, instance_slots=1,
            label="Deep Context 1-Bit S (256K FP8 · 22L RAM)", badge="256K · Agents", tier="long_ctx",
            quant="UD-IQ1_S", engram="cpu", ctx=262144, per_instance_ctx=262144,
            kv_type="f8_e4m3", subagents=1, parent_comp=192000, child_comp=48000, output_limit=24576,
            extra_ot=_make_q4_ot(22), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="h100-ds41-1m", target="h100", model_family=mf, instance_slots=1,
            label="Native 1M Context 1-Bit S (1M K8/V4 · 24L RAM)", badge="1M Native", tier="ultra_ctx",
            quant="UD-IQ1_S", engram="cpu", ctx=1048576, per_instance_ctx=1048576,
            kv_type="q8_0/q4_0", subagents=0, parent_comp=786432, output_limit=32768,
            extra_ot=_make_q4_ot(24), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="h100-ds41-iq1m", target="h100", model_family=mf, instance_slots=1,
            label="Higher-Quality 1-Bit M (128K FP8 · 23L RAM · 233G disk)", badge="IQ1_M · High-Disk", tier="precision",
            quant="UD-IQ1_M", engram="cpu", ctx=131072, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(23), mmap_ple=True, use_mtp=False,
        ),
    ])
    # --- H100 · 2 Instances ---
    P.extend([
        _preset(
            id="h100-ds41-i2-balanced", target="h100", model_family=mf, instance_slots=2,
            label="2× Shared 1-Bit S (128K/win · 256K Pool · 22L RAM)", badge="Default · 2 Win", tier="balanced",
            default=True, quant="UD-IQ1_S", engram="cpu", ctx=262144, per_instance_ctx=131072,
            kv_type="f8_e4m3", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(22), mmap_ple=True, use_mtp=False,
        ),
    ])

    # --- A100-80G High-RAM (80 GiB VRAM / 167 GiB RAM) · 1 Instance ---
    P.extend([
        _preset(
            id="a100-ds41-balanced", target="a100", model_family=mf, instance_slots=1,
            label="Balanced 1-Bit S (128K Q8 · 20L RAM · Engram SSD)", badge="Default · Fits Colab", tier="balanced",
            default=True, quant="UD-IQ1_S", engram="cpu", ctx=131072, per_instance_ctx=131072,
            kv_type="q8_0", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(20), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="a100-ds41-deep", target="a100", model_family=mf, instance_slots=1,
            label="Deep Context 1-Bit S (256K Q8 · 22L RAM)", badge="256K · Agents", tier="long_ctx",
            quant="UD-IQ1_S", engram="cpu", ctx=262144, per_instance_ctx=262144,
            kv_type="q8_0", subagents=1, parent_comp=192000, child_comp=48000, output_limit=24576,
            extra_ot=_make_q4_ot(22), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="a100-ds41-1m", target="a100", model_family=mf, instance_slots=1,
            label="Native 1M Context 1-Bit S (1M K8/V4 · 24L RAM)", badge="1M Native", tier="ultra_ctx",
            quant="UD-IQ1_S", engram="cpu", ctx=1048576, per_instance_ctx=1048576,
            kv_type="q8_0/q4_0", subagents=0, parent_comp=786432, output_limit=32768,
            extra_ot=_make_q4_ot(24), mmap_ple=True, use_mtp=False,
        ),
        _preset(
            id="a100-ds41-iq1m", target="a100", model_family=mf, instance_slots=1,
            label="Higher-Quality 1-Bit M (128K Q8 · 23L RAM · 233G disk)", badge="IQ1_M · High-Disk", tier="precision",
            quant="UD-IQ1_M", engram="cpu", ctx=131072, per_instance_ctx=131072,
            kv_type="q8_0", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(23), mmap_ple=True, use_mtp=False,
        ),
    ])
    # --- A100-80G · 2 Instances ---
    P.extend([
        _preset(
            id="a100-ds41-i2-balanced", target="a100", model_family=mf, instance_slots=2,
            label="2× Shared 1-Bit S (128K/win · 256K Pool · 22L RAM)", badge="Default · 2 Win", tier="balanced",
            default=True, quant="UD-IQ1_S", engram="cpu", ctx=262144, per_instance_ctx=131072,
            kv_type="q8_0", subagents=0, parent_comp=104000, output_limit=16384,
            extra_ot=_make_q4_ot(22), mmap_ple=True, use_mtp=False,
        ),
    ])

    return P


def _is_custom_te_preset(p: dict[str, Any]) -> bool:
    eng = str(p.get("inference_engine") or "gguf").strip().lower()
    q = str(p.get("quant") or "").strip().upper()
    return eng != "gguf" or q in ("UD-IQ4_XS", "UD-IQ4_XS")



def _build_qwen4_base_presets(qwen4_presets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Mirror ONLY pure unmodified stock Qwen4 GGUF presets (ZERO quantized, ZERO UD-IQ4_XS, ZERO LoRAs)."""
    out: list[dict[str, Any]] = []
    by_cell: dict[tuple[str, int], list[dict[str, Any]]] = {}
    for p in qwen4_presets:
        if _is_custom_te_preset(p):
            continue
        cp = dict(p)
        pid = str(p["id"])
        tgt = str(p["target"])
        cp["id"] = f"{tgt}-base-{pid[len(tgt) + 1:]}" if pid.startswith(tgt + "-") else f"{pid}-base"
        cp["model_family"] = QWEN4_BASE_MODEL_FAMILY
        cp["aliases"] = []
        lbl = str(cp.get("label") or "")
        for pref in ("Legacy ", "2× Legacy ", "3× Legacy "):
            if lbl.startswith(pref):
                lbl = pref.replace("Legacy ", "") + lbl[len(pref):]
        cp["label"] = lbl
        out.append(cp)
        by_cell.setdefault((tgt, int(cp["instance_slots"])), []).append(cp)
    for cell_list in by_cell.values():
        if not any(x.get("default") for x in cell_list):
            cell_list[0]["default"] = True
    return out


def _top_up_seven_presets(catalog: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Ensure every compatible (target, model_family, instance_slots=1) cell has >= 7 distinct presets.

    Preserves 100% of existing curated presets, defaults, and aliases; adds tuned distinct
    archetype presets (e.g. TEQwenQuant on desktop/L4/G4, ultra-context, solo-speed, low-VRAM)
    where a cell previously had fewer than 7 quick-start options.
    """
    out = list(catalog)
    used_ids = {p["id"] for p in out}
    by_cell: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for p in out:
        if int(p["instance_slots"]) == 1:
            by_cell.setdefault((str(p["target"]), str(p["model_family"])), []).append(p)

    def _sig(p: dict[str, Any]) -> tuple[Any, ...]:
        return (
            str(p.get("inference_engine") or "gguf"),
            str(p["quant"]),
            str(p["kv_type"]),
            int(p["ctx"]),
            int(p["slots"]),
            int(p["subagents"]),
            str(p["engram"]),
            str(p.get("extra_ot") or ""),
        )

    def _add(tid: str, mf: str, items: list[dict[str, Any]]) -> None:
        cell = by_cell.setdefault((tid, mf), [])
        sigs = {_sig(p) for p in cell}
        for p in items:
            if len(cell) >= 7:
                break
            if p["id"] in used_ids or _sig(p) in sigs:
                continue
            used_ids.add(p["id"])
            sigs.add(_sig(p))
            cell.append(p)
            out.append(p)

    # 1. TEQwenQuant (qwen4-35b-base): top up desktop (2->7), l4 (1->7), g4 (1->7)
    for tid in ("desktop", "l4", "g4"):
        is_dt = tid == "desktop"
        is_g4 = tid == "g4"
        _add(tid, "__disabled_quantized__", [
            _preset(
                id=f"{tid}-quantizedm-solo-turbo", target=tid, model_family="__disabled_quantized__", instance_slots=1,
                label="TESolo v3 · Solo Turbo (256K h_q4_0 · 1-Slot)", badge="Fastest Solo", tier="speed",
                quant="UD-IQ4_XS", engram="cpu", ctx=262144 if not is_dt else 131072, per_instance_ctx=262144 if not is_dt else 131072,
                kv_type="h_q4_0", subagents=0, slots=1, parent_comp=204000 if not is_dt else 104000, output_limit=24576,
                inference_engine="tesolo-v3", teq_preset="stock-quantized",
            ),
            _preset(
                id=f"{tid}-quantizedm-max-quality-fp16", target=tid, model_family="__disabled_quantized__", instance_slots=1,
                label="TESolo v3 · Max Quality (FP16 KV · Lossless)", badge="Best Quality", tier="precision",
                quant="UD-IQ4_XS", engram="cpu", ctx=262144 if is_g4 else (131072 if not is_dt else 65536),
                per_instance_ctx=262144 if is_g4 else (131072 if not is_dt else 65536),
                kv_type="fp16", subagents=0, slots=2, parent_comp=204000 if is_g4 else (104000 if not is_dt else 52000),
                output_limit=24576 if not is_dt else 12288, inference_engine="tesolo-v3",
            ),
            _preset(
                id=f"{tid}-quantizedm-deep-q8", target=tid, model_family="__disabled_quantized__", instance_slots=1,
                label="TESolo v3 · Deep Context (Q8_0 KV · 4-Slot)", badge="Deep Context", tier="context",
                quant="UD-IQ4_XS", engram="cpu", ctx=524288 if not is_dt else 262144,
                per_instance_ctx=262144 if not is_dt else 131072,
                kv_type="q8_0", subagents=1, slots=4, parent_comp=192000 if not is_dt else 104000, child_comp=48000 if not is_dt else 24000,
                output_limit=32768 if not is_dt else 16384, inference_engine="tesolo-v3",
            ),
            _preset(
                id=f"{tid}-quantizedm-ultra-1m-solo", target=tid, model_family="__disabled_quantized__", instance_slots=1,
                label="TESolo v3 · Ultra 1M Solo (1M h_q4_0 · 2-Slot)", badge="Max Window", tier="context",
                quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=1048576,
                kv_type="h_q4_0", subagents=0, slots=2, parent_comp=786432, output_limit=32768,
                inference_engine="tesolo-v3",
            ),
            _preset(
                id=f"{tid}-quantizedm-compact-4slot", target=tid, model_family="__disabled_quantized__", instance_slots=1,
                label="TESolo v3 · Compact 4-Slot (Q8_0 KV · Low RAM)", badge="Compact", tier="balanced",
                quant="UD-IQ4_XS", engram="cpu", ctx=131072 if not is_dt else 98304,
                per_instance_ctx=98304 if not is_dt else 65536,
                kv_type="q8_0", subagents=3, slots=4, parent_comp=48000, child_comp=16000,
                output_limit=16384 if not is_dt else 12288, inference_engine="tesolo-v3",
            ),
            _preset(
                id=f"{tid}-quantizedm-squad-8slot", target=tid, model_family="__disabled_quantized__", instance_slots=1,
                label="TESolo v3 · Balanced 8-Slot (1M h_q4_0)", badge="8-Slot", tier="balanced",
                quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
                kv_type="h_q4_0", subagents=7, slots=8, parent_comp=108000, child_comp=24000,
                output_limit=16384, inference_engine="tesolo-v3",
            ),
            _preset(
                id=f"{tid}-quantizedm-swarm-16slot", target=tid, model_family="__disabled_quantized__", instance_slots=1,
                label="TESolo v3 · 16-Slot Swarm (1M h_q4_0)", badge="Swarm", tier="squad",
                quant="UD-IQ4_XS", engram="cpu", ctx=1048576, per_instance_ctx=131072,
                kv_type="h_q4_0", subagents=15, slots=16, parent_comp=108000, child_comp=24000,
                output_limit=16384, inference_engine="tesolo-v3",
            ),
        ])

    # 2. Qwen4 (qwen4-35b & qwen4-35b-base) stock GGUF top-ups per card
    q4_extras: dict[str, list[dict[str, Any]]] = {
        "desktop": [
            {"s": "ultra-192k", "label": "Ultra Context 192K (UD-IQ2_XS · Q4_0 KV)", "badge": "Max Window", "tier": "context", "quant": "UD-IQ2_XS", "engram": "cpu", "ctx": 196608, "pctx": 196608, "kv": "q4_0", "sub": 0, "slots": 1, "pc": 156000, "out": 24576},
            {"s": "compact-swarm", "label": "Compact 4-Agent Swarm (UD-IQ2_XS · 96K K8/V4)", "badge": "Swarm", "tier": "squad", "quant": "UD-IQ2_XS", "engram": "cpu", "ctx": 98304, "pctx": 65536, "kv": "q8_0/q4_0", "sub": 3, "slots": 5, "pc": 42000, "cc": 16000, "out": 12288},
        ],
        "t4": [
            {"s": "ultra-128k", "label": "Ultra Context 128K (UD-IQ2_XS · Q4_0 KV · 6L RAM)", "badge": "Max Window", "tier": "context", "quant": "UD-IQ2_XS", "engram": "cpu", "ctx": 131072, "pctx": 131072, "kv": "q4_0", "sub": 0, "slots": 2, "pc": 104000, "out": 16384, "ot": _make_q4_ot(6)},
            {"s": "max-q3-hybrid", "label": "Max Quality Hybrid (UD-Q3_K_XL · 64K · 18L RAM)", "badge": "Best Quality", "tier": "precision", "quant": "UD-Q3_K_XL", "engram": "cpu", "ctx": 65536, "pctx": 65536, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 52000, "out": 12288, "ot": _make_q4_ot(18)},
            {"s": "compact-lowvram", "label": "Compact Low-VRAM (UD-IQ2_XS · 64K Q4_0 · 6L RAM)", "badge": "Compact", "tier": "speed", "quant": "UD-IQ2_XS", "engram": "cpu", "ctx": 65536, "pctx": 49152, "kv": "q4_0", "sub": 1, "slots": 3, "pc": 36000, "cc": 12000, "out": 12288, "ot": _make_q4_ot(6)},
        ],
        "l4": [
            {"s": "deep-128k", "label": "Deep Context 128K (UD-Q3_K_XL · Q8_0 · 4L RAM)", "badge": "Deep Context", "tier": "context", "quant": "UD-Q3_K_XL", "engram": "cpu", "ctx": 131072, "pctx": 131072, "kv": "q8_0", "sub": 1, "slots": 3, "pc": 96000, "cc": 24000, "out": 24576, "ot": _make_q4_ot(4)},
            {"s": "ultra-384k", "label": "Ultra Context 384K (UD-IQ2_XS · Q4_0 KV)", "badge": "Max Window", "tier": "context", "quant": "UD-IQ2_XS", "engram": "cpu", "ctx": 393216, "pctx": 393216, "kv": "q4_0", "sub": 0, "slots": 2, "pc": 312000, "out": 32768},
            {"s": "max-q4kxl", "label": "Max Quality Hybrid (UD-Q4_K_XL · 32K · 8L RAM)", "badge": "Best Quality", "tier": "precision", "quant": "UD-Q4_K_XL", "engram": "cpu", "ctx": 32768, "pctx": 32768, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 24000, "out": 8192, "ot": _make_q4_ot(8)},
        ],
        "a100-40": [
            {"s": "deep-384k", "label": "Deep Context 384K (UD-Q5_K_XL · Q8_0 KV)", "badge": "Deep Context", "tier": "context", "quant": "UD-Q5_K_XL", "engram": "cpu", "ctx": 393216, "pctx": 393216, "kv": "q8_0", "sub": 1, "slots": 3, "pc": 288000, "cc": 64000, "out": 32768},
            {"s": "ultra-768k", "label": "Ultra Context 768K (UD-Q4_K_XL · K8/V4 KV)", "badge": "Max Window", "tier": "context", "quant": "UD-Q4_K_XL", "engram": "cpu", "ctx": 786432, "pctx": 786432, "kv": "q8_0/q4_0", "sub": 0, "slots": 2, "pc": 620000, "out": 32768},
            {"s": "max-q8", "label": "Max Quality Solo (Q8_0 · 64K Q8_0 KV)", "badge": "Best Quality", "tier": "precision", "quant": "Q8_0", "engram": "cpu", "ctx": 65536, "pctx": 65536, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 52000, "out": 12288},
        ],
        "a100": [
            {"s": "solo-turbo", "label": "Solo Max Speed (UD-Q4_K_XL · GPU Engram · 256K)", "badge": "Fastest Solo", "tier": "speed", "quant": "UD-Q4_K_XL", "engram": "gpu", "ctx": 262144, "pctx": 262144, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 208000, "out": 32768},
            {"s": "ultra-1m", "label": "Ultra Context 1M (UD-Q5_K_XL · K8/V4 · GPU Engram)", "badge": "Max Window", "tier": "context", "quant": "UD-Q5_K_XL", "engram": "gpu", "ctx": 1048576, "pctx": 1048576, "kv": "q8_0/q4_0", "sub": 0, "slots": 2, "pc": 786432, "out": 32768},
        ],
        "h100": [
            {"s": "solo-turbo", "label": "Solo Max Speed (UD-Q4_K_XL · GPU Engram · 256K)", "badge": "Fastest Solo", "tier": "speed", "quant": "UD-Q4_K_XL", "engram": "gpu", "ctx": 262144, "pctx": 262144, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 208000, "out": 32768},
            {"s": "ultra-1m", "label": "Ultra Context 1M (UD-Q5_K_XL · K8/V4 · GPU Engram)", "badge": "Max Window", "tier": "context", "quant": "UD-Q5_K_XL", "engram": "gpu", "ctx": 1048576, "pctx": 1048576, "kv": "q8_0/q4_0", "sub": 0, "slots": 2, "pc": 786432, "out": 32768},
        ],
    }
    for mf in (DEFAULT_MODEL_FAMILY, QWEN4_BASE_MODEL_FAMILY):
        pfx = "base-" if mf == QWEN4_BASE_MODEL_FAMILY else ""
        for tid, specs in q4_extras.items():
            _add(tid, mf, [
                _preset(
                    id=f"{tid}-{pfx}{sp['s']}", target=tid, model_family=mf, instance_slots=1,
                    label=sp["label"], badge=sp["badge"], tier=sp["tier"],
                    quant=sp["quant"], engram=sp["engram"], ctx=sp["ctx"], per_instance_ctx=sp["pctx"],
                    kv_type=sp["kv"], subagents=sp["sub"], slots=sp["slots"],
                    parent_comp=sp["pc"], child_comp=sp.get("cc", 0), output_limit=sp["out"],
                    extra_ot=sp.get("ot", ""),
                )
                for sp in specs
            ])

    # 3. Flash-Next (qwen3.8-flash-next) top-ups to 7 per card
    fn_extras: dict[str, list[dict[str, Any]]] = {
        "desktop": [
            {"s": "fn-solo-32k", "label": "Solo Fast Hybrid (UD-IQ1_S · 32K · 34L RAM)", "badge": "Fastest Solo", "tier": "speed", "quant": "UD-IQ1_S", "ctx": 32768, "kv": "q8_0", "sub": 0, "slots": 1, "pc": 24000, "out": 8192, "ot": _make_fn_ot(34)},
            {"s": "fn-max-iq1m", "label": "Max Quality Hybrid (UD-IQ1_M · 48K · 36L RAM)", "badge": "Best Quality", "tier": "precision", "quant": "UD-IQ1_M", "ctx": 49152, "kv": "q8_0", "sub": 0, "slots": 1, "pc": 39000, "out": 8192, "ot": _make_fn_ot(36)},
            {"s": "fn-deep-96k", "label": "Deep Context 96K (UD-IQ1_S · Q8_0 · 36L RAM)", "badge": "Deep Context", "tier": "context", "quant": "UD-IQ1_S", "ctx": 98304, "kv": "q8_0", "sub": 0, "slots": 1, "pc": 78000, "out": 16384, "ot": _make_fn_ot(36)},
            {"s": "fn-ultra-128k", "label": "Ultra Context 128K (UD-IQ1_S · Q4_0 · 36L RAM)", "badge": "Max Window", "tier": "context", "quant": "UD-IQ1_S", "ctx": 131072, "kv": "q4_0", "sub": 0, "slots": 1, "pc": 104000, "out": 16384, "ot": _make_fn_ot(36)},
            {"s": "fn-compact-64k", "label": "Compact Low-VRAM (UD-IQ1_S · 64K Q4_0 · 37L RAM)", "badge": "Compact", "tier": "balanced", "quant": "UD-IQ1_S", "ctx": 65536, "kv": "q4_0", "sub": 0, "slots": 1, "pc": 52000, "out": 12288, "ot": _make_fn_ot(37)},
        ],
        "t4": [
            {"s": "fn-solo-32k", "label": "Solo Fast Hybrid (UD-IQ1_S · 32K · 36L RAM)", "badge": "Fastest Solo", "tier": "speed", "quant": "UD-IQ1_S", "ctx": 32768, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 24000, "out": 8192, "ot": _make_fn_ot(36)},
            {"s": "fn-deep-96k", "label": "Deep Context 96K (UD-IQ1_S · Q8_0 · 40L RAM)", "badge": "Deep Context", "tier": "context", "quant": "UD-IQ1_S", "ctx": 98304, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 78000, "out": 16384, "ot": _make_fn_ot(40)},
            {"s": "fn-ultra-128k", "label": "Ultra Context 128K (UD-IQ1_S · Q4_0 · 40L RAM)", "badge": "Max Window", "tier": "context", "quant": "UD-IQ1_S", "ctx": 131072, "kv": "q4_0", "sub": 0, "slots": 2, "pc": 104000, "out": 16384, "ot": _make_fn_ot(40)},
            {"s": "fn-swarm-2", "label": "2-Agent Hybrid (UD-IQ1_S · 96K Q4_0 · 40L RAM)", "badge": "Swarm", "tier": "squad", "quant": "UD-IQ1_S", "ctx": 98304, "kv": "q4_0", "sub": 1, "slots": 3, "pc": 64000, "cc": 20000, "out": 12288, "ot": _make_fn_ot(40)},
        ],
        "l4": [
            {"s": "fn-solo-32k", "label": "Solo Fast Hybrid (UD-IQ1_S · 32K · 24L RAM)", "badge": "Fastest Solo", "tier": "speed", "quant": "UD-IQ1_S", "ctx": 32768, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 24000, "out": 8192, "ot": _make_fn_ot(24)},
            {"s": "fn-deep-128k", "label": "Deep Context 128K (UD-IQ1_M · Q8_0 · 34L RAM)", "badge": "Deep Context", "tier": "context", "quant": "UD-IQ1_M", "ctx": 131072, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 104000, "out": 16384, "ot": _make_fn_ot(34)},
            {"s": "fn-ultra-192k", "label": "Ultra Context 192K (UD-IQ1_S · Q4_0 · 34L RAM)", "badge": "Max Window", "tier": "context", "quant": "UD-IQ1_S", "ctx": 196608, "kv": "q4_0", "sub": 0, "slots": 2, "pc": 156000, "out": 24576, "ot": _make_fn_ot(34)},
            {"s": "fn-swarm-3", "label": "3-Agent Hybrid (UD-IQ1_M · 96K Q8_0 · 34L RAM)", "badge": "Swarm", "tier": "squad", "quant": "UD-IQ1_M", "ctx": 98304, "kv": "q8_0", "sub": 2, "slots": 4, "pc": 52000, "cc": 16000, "out": 12288, "ot": _make_fn_ot(34)},
        ],
        "a100-40": [
            {"s": "fn-deep-256k", "label": "Deep Context 256K (UD-IQ2_XS · Q8_0 · 18L RAM)", "badge": "Deep Context", "tier": "context", "quant": "UD-IQ2_XS", "ctx": 262144, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 208000, "out": 24576, "ot": _make_fn_ot(18)},
            {"s": "fn-ultra-384k", "label": "Ultra Context 384K (UD-IQ1_M · Q4_0 · 12L RAM)", "badge": "Max Window", "tier": "context", "quant": "UD-IQ1_M", "ctx": 393216, "kv": "q4_0", "sub": 0, "slots": 2, "pc": 312000, "out": 32768, "ot": _make_fn_ot(12)},
            {"s": "fn-swarm-4", "label": "4-Agent Hybrid (UD-IQ1_M · 192K Q8_0 · 12L RAM)", "badge": "Swarm", "tier": "squad", "quant": "UD-IQ1_M", "ctx": 196608, "kv": "q8_0", "sub": 3, "slots": 5, "pc": 96000, "cc": 24000, "out": 16384, "ot": _make_fn_ot(12)},
            {"s": "fn-compact-q20", "label": "Compact Fast (UD-Q2_0 · 96K Q8_0 · 10L RAM)", "badge": "Compact", "tier": "speed", "quant": "UD-Q2_0", "ctx": 98304, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 78000, "out": 16384, "ot": _make_fn_ot(10)},
        ],
        "a100": [
            {"s": "fn-solo-speed", "label": "Solo Max Speed (UD-Q3_K_XL · 128K Q8_0)", "badge": "Fastest Solo", "tier": "speed", "quant": "UD-Q3_K_XL", "ctx": 131072, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 104000, "out": 24576},
            {"s": "fn-ultra-768k", "label": "Ultra Context 768K (UD-Q3_K_XL · Q4_0 · YaRN)", "badge": "Max Window", "tier": "context", "quant": "UD-Q3_K_XL", "ctx": 786432, "kv": "q4_0", "sub": 0, "slots": 2, "pc": 620000, "out": 32768},
            {"s": "fn-compact-iq3", "label": "Compact Fast (UD-IQ3_XXS · 256K Q8_0 · 2 Sub)", "badge": "Compact", "tier": "balanced", "quant": "UD-IQ3_XXS", "ctx": 262144, "kv": "q8_0", "sub": 2, "slots": 4, "pc": 160000, "cc": 40000, "out": 24576},
        ],
        "g4": [
            {"s": "fn-solo-speed", "label": "Solo Max Speed (UD-IQ4_XS · 128K Q8_0)", "badge": "Fastest Solo", "tier": "speed", "quant": "UD-IQ4_XS", "ctx": 131072, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 104000, "out": 24576},
            {"s": "fn-ultra-768k", "label": "Ultra Context 768K (UD-IQ4_XS · Q4_0 · YaRN)", "badge": "Max Window", "tier": "context", "quant": "UD-IQ4_XS", "ctx": 786432, "kv": "q4_0", "sub": 0, "slots": 2, "pc": 620000, "out": 32768},
            {"s": "fn-compact-q3", "label": "Compact Fast (UD-Q3_K_XL · 256K Q8_0 · 2 Sub)", "badge": "Compact", "tier": "balanced", "quant": "UD-Q3_K_XL", "ctx": 262144, "kv": "q8_0", "sub": 2, "slots": 4, "pc": 160000, "cc": 40000, "out": 24576},
        ],
        "h100": [
            {"s": "fn-solo-speed", "label": "Solo Max Speed (UD-Q3_K_XL · 128K Q8_0)", "badge": "Fastest Solo", "tier": "speed", "quant": "UD-Q3_K_XL", "ctx": 131072, "kv": "q8_0", "sub": 0, "slots": 2, "pc": 104000, "out": 24576},
            {"s": "fn-ultra-768k", "label": "Ultra Context 768K (UD-Q3_K_XL · Q4_0 · YaRN)", "badge": "Max Window", "tier": "context", "quant": "UD-Q3_K_XL", "ctx": 786432, "kv": "q4_0", "sub": 0, "slots": 2, "pc": 620000, "out": 32768},
            {"s": "fn-compact-iq3", "label": "Compact Fast (UD-IQ3_XXS · 256K Q8_0 · 2 Sub)", "badge": "Compact", "tier": "balanced", "quant": "UD-IQ3_XXS", "ctx": 262144, "kv": "q8_0", "sub": 2, "slots": 4, "pc": 160000, "cc": 40000, "out": 24576},
        ],
    }
    for tid, specs in fn_extras.items():
        _add(tid, FLASH_NEXT_MODEL_FAMILY, [
            _preset(
                id=f"{tid}-{sp['s']}", target=tid, model_family=FLASH_NEXT_MODEL_FAMILY, instance_slots=1,
                label=sp["label"], badge=sp["badge"], tier=sp["tier"],
                quant=sp["quant"], engram="cpu", ctx=sp["ctx"], per_instance_ctx=sp["ctx"],
                kv_type=sp["kv"], subagents=sp["sub"], slots=sp["slots"],
                parent_comp=sp["pc"], child_comp=sp.get("cc", 0), output_limit=sp["out"],
                extra_ot=sp.get("ot", ""),
            )
            for sp in specs
        ])

    # 4. DeepSeek-V4.1-Flash top-ups (4 -> 7) on A100/G4/H100
    for tid in ("a100", "g4", "h100"):
        off_s = 16 if tid == "g4" else 21
        off_m = 20 if tid == "g4" else 24
        _add(tid, DEEPSEEK41_MODEL_FAMILY, [
            _preset(
                id=f"{tid}-ds41-solo-fast", target=tid, model_family=DEEPSEEK41_MODEL_FAMILY, instance_slots=1,
                label="Solo Max Speed (UD-IQ1_S · 64K Q8_0)", badge="Fastest Solo", tier="speed",
                quant="UD-IQ1_S", engram="cpu", ctx=65536, per_instance_ctx=65536,
                kv_type="q8_0", subagents=0, slots=2, parent_comp=52000, output_limit=12288,
                extra_ot=_make_q4_ot(off_s - 2), mmap_ple=True, use_mtp=False,
            ),
            _preset(
                id=f"{tid}-ds41-swarm-3", target=tid, model_family=DEEPSEEK41_MODEL_FAMILY, instance_slots=1,
                label="3-Agent Swarm (UD-IQ1_S · 256K Q8_0)", badge="Swarm", tier="squad",
                quant="UD-IQ1_S", engram="cpu", ctx=262144, per_instance_ctx=131072,
                kv_type="q8_0", subagents=2, slots=4, parent_comp=104000, child_comp=32000, output_limit=24576,
                extra_ot=_make_q4_ot(off_s), mmap_ple=True, use_mtp=False,
            ),
            _preset(
                id=f"{tid}-ds41-iq1m-deep", target=tid, model_family=DEEPSEEK41_MODEL_FAMILY, instance_slots=1,
                label="Deep 1-Bit M (UD-IQ1_M · 256K K8/V4)", badge="Deep Context", tier="context",
                quant="UD-IQ1_M", engram="cpu", ctx=262144, per_instance_ctx=262144,
                kv_type="q8_0/q4_0", subagents=0, slots=2, parent_comp=208000, output_limit=32768,
                extra_ot=_make_q4_ot(off_m), mmap_ple=True, use_mtp=False,
            ),
        ])

    return out






_QWEN4_CURATED_PRESETS = _build_qwen4_presets()
CATALOG_PRESETS: list[dict[str, Any]] = _top_up_seven_presets(
    _build_qwen4_base_presets(_QWEN4_CURATED_PRESETS)
    + _build_flash_next_presets()
    + _build_deepseek41_presets()
)

PRESET_BY_ID: dict[str, dict[str, Any]] = {}
LEGACY_PRESET_ALIASES: dict[str, str] = {}
PRESETS_BY_KEY: dict[tuple[str, str, int], list[dict[str, Any]]] = {}

for _pr in CATALOG_PRESETS:
    _pid = _pr["id"]
    if _pid in PRESET_BY_ID:
        raise ValueError(f"Duplicate canonical preset id: {_pid}")
    PRESET_BY_ID[_pid] = _pr
    _k = (_pr["target"], _pr["model_family"], int(_pr["instance_slots"]))
    PRESETS_BY_KEY.setdefault(_k, []).append(_pr)
    for _al in _pr.get("aliases") or []:
        if _al in PRESET_BY_ID or _al in LEGACY_PRESET_ALIASES:
            raise ValueError(f"Duplicate preset alias: {_al}")
        LEGACY_PRESET_ALIASES[_al] = _pid

ALL_PRESET_LOOKUP: dict[str, dict[str, Any]] = dict(PRESET_BY_ID)
for _al, _canon in LEGACY_PRESET_ALIASES.items():
    ALL_PRESET_LOOKUP[_al] = PRESET_BY_ID[_canon]


# ---------------------------------------------------------------------------
# Public Query & Contract Helpers (consumed by TUI & Colab Manager)
# ---------------------------------------------------------------------------

def valid_instance_slots(target_id: str, model_family: str = DEFAULT_MODEL_FAMILY) -> tuple[int, ...]:
    tid = str(target_id or "").strip().lower()
    mf = normalize_model_family(model_family)
    return VALID_INSTANCE_SLOTS.get((tid, mf), (1,))


def default_instance_slots_for(target_id: str, model_family: str = DEFAULT_MODEL_FAMILY) -> int:
    opts = valid_instance_slots(target_id, model_family)
    return opts[0] if opts else 1


def presets_for(
    target_id: str,
    model_family: str = DEFAULT_MODEL_FAMILY,
    instance_slots: int | None = None,
) -> list[dict[str, Any]]:
    tid = str(target_id or "").strip().lower()
    mf = normalize_model_family(model_family)
    if instance_slots is not None:
        return [dict(p) for p in PRESETS_BY_KEY.get((tid, mf, int(instance_slots)), [])]
    out: list[dict[str, Any]] = []
    for n in valid_instance_slots(tid, mf):
        out.extend(dict(p) for p in PRESETS_BY_KEY.get((tid, mf, n), []))
    return out


def default_preset_id_for(
    target_id: str,
    model_family: str = DEFAULT_MODEL_FAMILY,
    instance_slots: int = 1,
) -> str | None:
    plist = presets_for(target_id, model_family, instance_slots=instance_slots)
    if not plist:
        return None
    for p in plist:
        if p.get("default"):
            return str(p["id"])
    return str(plist[0]["id"])


def resolve_preset(preset_id: str) -> dict[str, Any] | None:
    pid = str(preset_id or "").strip().lower()
    if pid in PRESET_BY_ID:
        return dict(PRESET_BY_ID[pid])
    canon = LEGACY_PRESET_ALIASES.get(pid)
    if canon and canon in PRESET_BY_ID:
        return dict(PRESET_BY_ID[canon])
    return None


def preset_to_locked_config(preset: dict[str, Any]) -> dict[str, Any]:
    """Return the exact JSON-serializable locked preset payload stored in colab-slot-<N>.json."""
    mf = normalize_model_family(preset.get("model_family"))
    out = {
        **engine_fields(preset),
        "id": str(preset["id"]),
        "target": str(preset["target"]),
        "model_family": mf,
        "model_id": str(MODEL_FAMILIES[mf]["model_id"]),
        "instance_slots": int(preset["instance_slots"]),
        "label": str(preset["label"]),
        "badge": str(preset["badge"]),
        "tier": str(preset.get("tier") or ""),
        "quant": str(preset["quant"]),
        "engram": str(preset["engram"]),
        "ple_quant": normalize_ple_quant(preset.get("ple_quant"), mf),
        "ctx": int(preset["ctx"]),
        "per_instance_ctx": int(preset["per_instance_ctx"]),
        "output_limit": int(preset.get("output_limit") or default_output_limit(
            preset["per_instance_ctx"], preset["parent_comp"])),
        "idle_timeout": int(preset.get("idle_timeout")) if preset.get("idle_timeout") is not None else (0 if str(preset["target"]) == "desktop" else 15),
        "kv_type": str(preset["kv_type"]),
        "slots": int(preset["slots"]),
        "backend_slots": int(preset["slots"]),
        "subagents": int(preset["subagents"]),
        "subagents_per_instance": int(preset["subagents"]),
        "spawn_depth": int(preset["spawn_depth"]),
        "depth": str(preset["depth"]),
        "parent_comp": int(preset["parent_comp"]),
        "child_comp": int(preset["child_comp"]),
        "extra_ot": str(preset.get("extra_ot") or ""),
        "mmap_ple": bool(preset.get("mmap_ple", False)),
        "use_mtp": bool(preset.get("use_mtp", True)),
    }
    for _opt in (
        "idx_kv_type", "mtp_kv_type", "batch", "ubatch", "mtp_ubatch", "tight_rs", "llama_dir",
        "teq_preset", "v2_gpu_hot_kv_mib", "v2_total_cache_tokens",
        "v2_gdn_state_dtype", "v2_gdn_rollback_mode", "v2_max_batch_size", "v2_mtp_nmax",
    ):
        if preset.get(_opt) is not None:
            out[_opt] = preset[_opt]
    return out


# ---------------------------------------------------------------------------
# Unified Desktop Qwen4-35B Physics Breakdown (Single Source of Truth)
# ---------------------------------------------------------------------------
def estimate_desktop_qwen4_vram(
    quant: str,
    engram: str,
    ctx: int,
    slots: int,
    kv_type: str,
    *,
    extra_ot: str = "",
    idx_kv_type: str | None = None,
    mtp_kv_type: str = DESKTOP_DEFAULT_MTP_KV_TYPE,
    batch: int = 2048,
    ubatch: int = 512,
    tight_rs: bool = False,
    include_mtp: bool = True,
    effective_pool_override: int | None = None,
) -> dict[str, float]:
    """Canonical 16 GB Desktop GPU Qwen4-35B VRAM model shared by preset_catalog, im_picker & configured Colab manager.

    Uses real allocatable CUDA0 VRAM (15,849 MiB = 15.48 GiB), exact per-layer GGUF bytes (incl. blk.40),
    exact main KV + QSA indexer KV (llama-memory-hybrid-idx.cpp:69 + QWEN4_IDX_KV_TYPE), and exact MTP draft KV.
    """
    eff_ctx = int(effective_pool_override) if effective_pool_override is not None else effective_desktop_pool(
        "desktop", DEFAULT_MODEL_FAMILY, quant, kv_type, extra_ot, ctx
    )
    slots_n = max(1, int(slots))
    q = QUANTS[quant]
    layout = DESKTOP_QWEN4_GGUF_MIB.get(quant)
    if layout is not None:
        off_set = offloaded_moe_layer_set(extra_ot, n_layers=40)
        off_mib = sum(float(layout["experts"][i]) for i in off_set)
        core_vram_mib = max(0.0, float(layout["total"]) - float(layout["token_embd"]) - off_mib)
        blk40_mib = float(layout.get("blk40", 464.2))
    else:
        off_n = count_offloaded_moe_layers(extra_ot, n_layers=40)
        tail_mult = 1.12 if quant.startswith("UD-") else 0.90
        off_mib = float(q["core_gib"]) * 1024.0 * (off_n / 40.0) * tail_mult if off_n > 0 else 0.0
        core_vram_mib = max(0.0, float(q["core_gib"]) * 1024.0 - off_mib)
        blk40_mib = 566.4

    engram_vram_mib = float(q["engram_gib"]) * 1024.0 if str(engram) == "gpu" else 0.0
    kv_mib = (eff_ctx * qwen4_exact_kv_kib_per_tok(kv_type)) / 1024.0
    eff_idx_kv = str(idx_kv_type).strip().lower() if idx_kv_type else kv_type
    qsa_idx_mib = (eff_ctx * qwen4_qsa_indexer_kib_per_tok(eff_idx_kv)) / 1024.0
    mtp_kv_mib = (eff_ctx * qwen4_mtp_kv_kib_per_tok(mtp_kv_type)) / 1024.0 if include_mtp else 0.0

    # QSA indexer prefill pool + blk.40 MTP sched_reserve (~2.02 MiB/K) calibrated to #37 live -np 1 probes
    # (96K s1 +64 vs +66 MiB; 80K Op-A' s1 +294 vs +295 MiB; 64K Op-B s1 +360 vs +362 MiB — <=1.8 MiB error!).
    ub = max(64, int(ubatch or 512))
    b_val = max(64, int(batch or 2048))
    if ub <= 128:
        compute_per_tok_mib = 0.00400
        ub_adj_mib = 28.0
    elif ub <= 256:
        compute_per_tok_mib = 0.00520
        ub_adj_mib = 32.0
    else:
        compute_per_tok_mib = DESKTOP_QWEN4_COMPUTE_PER_TOK_MIB
        ub_adj_mib = 0.0

    # -b 256 cuts h_nextn_dev_alloc from 64.22 -> 8.22 MiB (-56 MiB, #37).
    # Note base+per_slot (340+136*s) already reflects tight RS (~92 MiB/slot) at s=1; tight_rs trims s==2 overhead.
    b_save_mib = 56.0 if b_val <= 256 else 0.0
    tight_save_mib = 45.0 if (tight_rs and slots_n == 2) else 0.0

    deltanet_mib = slots_n * 61.44  # 0.060 GiB/slot reported in telemetry
    non_kv_steady_mib = max(
        256.0,
        DESKTOP_QWEN4_FIXED_BASE_MIB
        + ub_adj_mib
        + compute_per_tok_mib * eff_ctx
        + DESKTOP_QWEN4_PER_SLOT_MIB * slots_n
        - tight_save_mib
        - b_save_mib,
    )
    overhead_mib = max(256.0, non_kv_steady_mib - deltanet_mib)
    peak_burst_mib = DESKTOP_QWEN4_PEAK_BURST_BASE_MIB + DESKTOP_QWEN4_PEAK_BURST_PER_SLOT_MIB * slots_n

    steady_mib = core_vram_mib + engram_vram_mib + kv_mib + qsa_idx_mib + mtp_kv_mib + deltanet_mib + overhead_mib
    max_mib = steady_mib + peak_burst_mib
    vram_cap_gib = DESKTOP_VRAM_CAP_GIB
    max_gib = round(max_mib / 1024.0, 2)
    return {
        "effective_pool": float(eff_ctx),
        "core_vram_gib": core_vram_mib / 1024.0,
        "offload_ram_gib": round(off_mib / 1024.0, 2),
        "engram_vram_gib": engram_vram_mib / 1024.0,
        "blk40_gib": round(blk40_mib / 1024.0, 2),
        "kv_gib": kv_mib / 1024.0,
        "qsa_indexer_gib": qsa_idx_mib / 1024.0,
        "mtp_vram_gib": mtp_kv_mib / 1024.0,
        "deltanet_gib": deltanet_mib / 1024.0,
        "overhead_gib": overhead_mib / 1024.0,
        "peak_burst_gib": peak_burst_mib / 1024.0,
        "steady_vram_gib": steady_mib / 1024.0,
        "max_vram_gib": max_gib,
        "vram_cap_gib": vram_cap_gib,
        "vram_free_gib": round(vram_cap_gib - max_gib, 2),
    }


# ---------------------------------------------------------------------------
# Physics Estimators (Exact #16 Manager VRAM + TUI Peak Burst + Host RAM + tok/s)
# ---------------------------------------------------------------------------
def estimate_manager_vram_gib(
    quant: str,
    engram: str,
    ctx: int,
    slots: int,
    kv_type: str,
    *,
    model_family: str = DEFAULT_MODEL_FAMILY,
    ple_quant: str = "iq4_nl",
    extra_ot: str = "",
    target: str = "",
    include_mtp: bool | None = None,
    idx_kv_type: str | None = None,
    mtp_kv_type: str = DESKTOP_DEFAULT_MTP_KV_TYPE,
    batch: int = 2048,
    ubatch: int = 512,
    tight_rs: bool = False,
    inference_engine: str = "gguf",
) -> float:
    """Exact match to Instance Manager estimate_vram_gib() and unified Desktop/TESolo v3 physics."""
    mf = normalize_model_family(model_family)
    tgt_lc = str(target or "").strip().lower()
    eng = str(inference_engine or "gguf").strip().lower()
    if eng == "tesolo-v3":
        t_cap = float(TARGET_BY_ID.get(tgt_lc, {}).get("vram_gib", 15.48))
        r_cap = float(TARGET_BY_ID.get(tgt_lc, {}).get("ram_gib", 31.0))
        phys = tesolo_v3_memory_physics(
            tgt_lc or "desktop",
            t_cap,
            r_cap,
            ctx,
            slots,
            kv_type=kv_type,
        )
        return float(phys["max_vram_gib"])
    if eng == "gguf":
        kv_type = stock_llama_kv_type(kv_type)
    if tgt_lc == "desktop" and mf in QWEN4_FAMILIES:
        return estimate_desktop_qwen4_vram(
            quant,
            engram,
            ctx,
            slots,
            kv_type,
            extra_ot=extra_ot,
            idx_kv_type=idx_kv_type,
            mtp_kv_type=mtp_kv_type,
            batch=batch,
            ubatch=ubatch,
            tight_rs=tight_rs,
            include_mtp=(True if include_mtp is None else bool(include_mtp)),
        )["max_vram_gib"]
    if mf == DEEPSEEK41_MODEL_FAMILY:
        q = DEEPSEEK41_QUANTS[quant]
        offloaded = count_offloaded_moe_layers(extra_ot, n_layers=40)
        dense_gib = float(q["dense_gib"])
        moe_gib = float(q["moe_gib"])
        gpu_moe = moe_gib * (max(0, 40 - offloaded) / 40.0)
        cache_gib = 2.0 if offloaded > 0 else 0.0
        kv_kib = DEEPSEEK41_KV_KIB_PER_TOK.get(kv_type, DEEPSEEK41_KV_KIB_PER_TOK["q8_0"])
        kv_gib = (ctx * kv_kib) / (1024.0 * 1024.0)
        overhead_gib = 3.2 + 0.35 * max(0, int(slots) - 1)
        return round(dense_gib + gpu_moe + cache_gib + kv_gib + overhead_gib, 2)
    if mf == FLASH_NEXT_MODEL_FAMILY:
        workspace = long_context_workspace_gib(tgt_lc, ctx, slots, is_flash_next=True)
        q = FLASH_NEXT_QUANTS[quant]
        ple_info = FLASH_NEXT_PLE_QUANTS[normalize_ple_quant(ple_quant, mf)]
        offloaded = count_offloaded_moe_layers(extra_ot, n_layers=48)
        gpu_core = q["core_gib"] * (1.0 - 0.91 * (offloaded / 48.0))
        weights = gpu_core + (ple_info["ram_gib"] if engram == "gpu" else 0.0)
        kv_gib = (ctx * FLASH_NEXT_KV_KIB_PER_TOK[kv_type]) / (1024.0 * 1024.0)
        qsa_idx_gib = 0.75 * (ctx / 262144.0)
        use_mtp = (tgt_lc not in FLASH_NEXT_TIGHT_MTP_SKIP_TARGETS) if include_mtp is None else bool(include_mtp)
        mtp_gib = 2.60 if use_mtp else 0.0
        deltanet_gib = slots * 0.12
        overhead_gib = 1.10 if tgt_lc in ("desktop", "t4", "l4") else 1.40
        return round(weights + kv_gib + qsa_idx_gib + mtp_gib + deltanet_gib + overhead_gib + workspace, 2)
    q = QUANTS[quant]
    offloaded = count_offloaded_moe_layers(extra_ot, n_layers=40)
    gpu_core = q["core_gib"] * (1.0 - 0.88 * (offloaded / 40.0))
    weights = gpu_core + (q["engram_gib"] if engram == "gpu" else 0.0)
    use_mtp = True if include_mtp is None else bool(include_mtp)
    kv_gib = (ctx * qwen4_kv_kib_per_tok(kv_type)) / (1024.0 * 1024.0)
    qsa_idx_gib = (ctx * qwen4_qsa_idx_kib_per_tok(kv_type)) / (1024.0 * 1024.0)
    n_seq_tgt = qwen4_tgt_n_seq(tgt_lc, slots, include_mtp=use_mtp)
    deltanet_gib = n_seq_tgt * 0.060
    workspace = long_context_workspace_gib(tgt_lc, ctx, slots, include_mtp=use_mtp)
    overhead_gib = g4_qwen4_overhead_gib(slots)
    draft_gib = qwen4_draft_vram_gib(ctx, slots) if use_mtp else 0.0
    return round(weights + kv_gib + qsa_idx_gib + deltanet_gib + overhead_gib + workspace + draft_gib, 2)



def estimate_preset_resources(preset: dict[str, Any]) -> dict[str, Any]:
    """Comprehensive VRAM (Manager + TUI peak), Host RAM, KV pool, slot & tok/s estimator."""
    settings = engine_fields(preset)
    if settings.get("inference_engine", "gguf") == "tesolo-v2":
        # Measured Blackwell sm_120a TESolo v2 quantized telemetry (0L CPU MoE, <=150.00 W, all 7 LoRAs + Q8_0 PLE)
        ctx = int(preset["ctx"])
        windows = max(1, int(preset.get("instance_slots") or 1))
        slots = int(preset["slots"])
        depth = str(preset.get("depth", "1"))
        workers = int(preset.get("subagents") or 0)
        streams = windows * max(1 + workers, int(depth) if depth.isdigit() else 1)
        teq_p = str(
            preset.get("teq_preset")
            or ("1m-16slot-h4" if slots >= 16 else ("stock-quantized" if slots <= 2 else "1m-8slot-h4"))
        ).strip().lower()
        if teq_p == "stock-quantized":
            vram_mib, hot_mib, solo_tps, agg_tps, deltanet_g, cold_ram_g = 15427.44, 360.0, 74, 105, 0.08, 1.44
        elif teq_p == "1m-16slot-h4":
            vram_mib, hot_mib, solo_tps, agg_tps, deltanet_g, cold_ram_g = 15638.32, 64.0, 74, 309, 0.29, 5.63
        else:
            vram_mib, hot_mib, solo_tps, agg_tps, deltanet_g, cold_ram_g = 15631.59, 112.0, 74, 222, 0.26, 5.63
        vram_cap = DESKTOP_VRAM_CAP_GIB
        max_vram_gib = round(vram_mib / 1024.0, 2)
        vram_free = round(max(0.0, vram_cap - max_vram_gib), 2)
        vram_pct = round(100.0 * max_vram_gib / vram_cap, 1)
        ram_cap = 31.0
        proc_ram_gib = round(1.8 + cold_ram_g, 2)
        host_ram_gib = round(proc_ram_gib + 12.0, 2)
        ram_pct = round(100.0 * host_ram_gib / ram_cap, 1)
        per_inst_ctx = min(ctx, int(preset.get("per_instance_ctx") or ctx))
        per_agent_tps = max(5, int(round(agg_tps / max(1, streams))))
        return dict(
            **settings,
            independent=True,
            target="desktop",
            model_family=DEFAULT_MODEL_FAMILY,
            context_scope="slot",
            ctx_pool=ctx,
            effective_pool=ctx,
            per_instance_ctx=per_inst_ctx,
            instance_slots=windows,
            backend_slots=slots,
            min_backend_slots=streams,
            slots=slots,
            subagents=workers,
            active_streams=streams,
            slots_ok=slots >= streams,
            ctx_ok=True,
            offloaded_layers=0,
            total_layers=40,
            offload_ram_gib=0.0,
            kv_gib=round(hot_mib / 1024.0, 2),
            qsa_indexer_gib=0.32,
            mtp_vram_gib=0.02,
            deltanet_gib=deltanet_g,
            manager_vram_gib=max_vram_gib,
            manager_vram_pct=vram_pct,
            tui_max_vram_gib=max_vram_gib,
            tui_vram_pct=vram_pct,
            max_vram_gib=max_vram_gib,
            vram_cap_gib=vram_cap,
            vram_pct=vram_pct,
            vram_free_gib=vram_free,
            proc_ram_gib=proc_ram_gib,
            host_ram_gib=host_ram_gib,
            ram_cap_gib=ram_cap,
            ram_pct=ram_pct,
            engram_mmap_gib=float(DESKTOP_quantized_CONFIG["engram_gib"]),
            worst_parent_ctx=int(preset.get("parent_comp") or 108000),
            worst_dynamic_ctx=per_inst_ctx,
            solo_tps=solo_tps,
            per_instance_tps=solo_tps,
            per_agent_tps=per_agent_tps,
            concurrent_inst_tps=agg_tps,
            agg_tps=agg_tps,
            quality_pct=float(DESKTOP_quantized_CONFIG["quality_pct"]),
            cu_low=0.0,
            cu_high=0.0,
            cu_per_instance_low=0.0,
            cu_per_instance_high=0.0,
            risk_tier="ok",
            risk_level="safe",
            hard_oom=False,
            headline=f"TESolo v2 quantized ({teq_p} · 0L CPU · <=150W)",
            possible_warnings=[],
            critical_warnings=[],
        )
    if settings.get("inference_engine", "gguf") in ("transformers-packed", "transformers-mixed"):
        # No measurements exist for these kernels on the complete Desktop model.
        # Never apply the legacy graph cap, attention cache or throughput projections.
        mixed = settings["inference_engine"] == "transformers-mixed"
        ctx = int(preset["ctx"])
        windows = max(1, int(preset.get("instance_slots") or 1))
        slots = int(preset["slots"])
        depth = str(preset.get("depth", "1"))
        workers = int(preset.get("subagents") or 0)
        streams = windows * max(1 + workers, int(depth) if depth.isdigit() else 1)
        notes = ["Experimental · speed and memory unmeasured · native CPU cache per slot"]
        if mixed:
            notes.append("CUDA validation runs at startup. GPU budget covers weights only.")
        if slots > 1:
            notes.append("Slots interleave model steps. Each active request uses its own RAM.")
        return dict(**settings, independent=True, model_family=DEFAULT_MODEL_FAMILY,
                    context_scope="slot", ctx_pool=ctx, effective_pool=ctx,
                    per_instance_ctx=min(ctx, int(preset.get("per_instance_ctx") or ctx // windows)),
                    instance_slots=windows, backend_slots=slots, slots=slots,
                    subagents=workers, active_streams=streams, slots_ok=slots >= streams,
                    solo_tps=None, agg_tps=None, per_agent_tps=None, concurrent_inst_tps=None,
                    vram_pct=None, ram_pct=None, max_vram_gib=None, host_ram_gib=None,
                    quality_pct=None, risk_level="unmeasured", hard_oom=False,
                    headline=_ALL_KNOWN_ENGINES[settings["inference_engine"]] + " · MTP off",
                    possible_warnings=notes, critical_warnings=[])
    tid = str(preset["target"]).strip().lower()
    mf = normalize_model_family(preset.get("model_family"))
    is_fn = mf == FLASH_NEXT_MODEL_FAMILY
    is_ds41 = mf == DEEPSEEK41_MODEL_FAMILY
    t = TARGET_BY_ID[tid]
    q_tbl = DEEPSEEK41_QUANTS if is_ds41 else (FLASH_NEXT_QUANTS if is_fn else QUANTS)
    quant = str(preset["quant"])
    q = q_tbl[quant]
    pq_key = normalize_ple_quant(preset.get("ple_quant"), mf)
    eff_engram = "cpu" if (is_fn or is_ds41) else str(preset["engram"])
    ctx = int(preset["ctx"])
    per_inst_ctx = int(preset.get("per_instance_ctx") or ctx)
    inference_engine = str(preset.get("inference_engine") or "gguf").strip().lower()
    is_v3 = (inference_engine == "tesolo-v3")
    raw_kv_type = str(preset["kv_type"])
    kv_type = normalize_tesolo_v3_kv(raw_kv_type) if is_v3 else (stock_llama_kv_type(raw_kv_type) if inference_engine == "gguf" else raw_kv_type)
    inst_slots = max(1, int(preset.get("instance_slots", 1)))
    subagents = max(0, int(preset.get("subagents", 0)))
    depth_str = str(preset.get("depth", "1"))
    depth_int = int(depth_str) if depth_str.isdigit() else 1
    slots = max(1, int(preset["slots"]))
    parent_comp = int(preset["parent_comp"])
    child_comp = 0 if subagents == 0 else int(preset["child_comp"])
    extra_ot = str(preset.get("extra_ot") or "")

    vram_cap = float(t["vram_gib"])
    ram_cap = float(t["ram_gib"])
    v3_phys = None
    cache_ram_gib = 0.0

    total_layers = 48 if is_fn else 40
    offloaded = 0 if is_v3 else count_offloaded_moe_layers(extra_ot, n_layers=total_layers)
    core_gib = float(q["core_gib"])
    if is_v3:
        pq_info = None
        eff_use_mtp = bool(preset.get("use_mtp", True))
        eff_mmap_ple = False
        _raw_hot = preset.get("v2_gpu_hot_kv_mib")
        _hot_override = int(_raw_hot) if (_raw_hot is not None and str(_raw_hot).strip().isdigit()) else None
        v3_phys = tesolo_v3_memory_physics(
            tid, vram_cap, ram_cap, ctx, slots, kv_type,
            include_loras=(mf not in QWEN4_ZERO_LORA_FAMILIES),
            gpu_hot_kv_mib=_hot_override,
        )
        engram_total_gib = v3_phys["ple_ram_gib"]
        offload_ram_gib = 0.0
        core_vram_tui = v3_phys["slab_gib"]
        engram_vram = 0.0
        engram_ram = v3_phys["ple_ram_gib"]
        kv_gib = v3_phys["gpu_hot_kv_gib"]
        qsa_indexer_gib = 0.0
        mtp_vram_gib = 0.0
        mgr_vram = v3_phys["max_vram_gib"]
        tui_max_vram = v3_phys["max_vram_gib"]
        engram_mmap_gib = 0.0
        engram_ram_resident = v3_phys["ple_ram_gib"]
        proc_ram_gib = round(v3_phys["host_ram_gib"] - 2.8, 2)
        host_ram_used = v3_phys["host_ram_gib"]
    else:
        if is_ds41:
            pq_info = None
            engram_total_gib = float(q["engram_gib"])
            dense_gib = float(q["dense_gib"])
            moe_gib = float(q["moe_gib"])
            offload_ram_gib = round(moe_gib * (offloaded / 40.0), 2) if offloaded > 0 else 0.0
            eff_use_mtp = False
            eff_mmap_ple = True
        elif is_fn:
            pq_info = FLASH_NEXT_PLE_QUANTS[pq_key]
            engram_total_gib = float(pq_info["ram_gib"])
            offload_ram_gib = round(core_gib * (offloaded / 48.0) * 0.91, 2) if offloaded > 0 else 0.0
            eff_use_mtp = bool(preset.get("use_mtp", tid not in FLASH_NEXT_TIGHT_MTP_SKIP_TARGETS))
            eff_mmap_ple = bool(preset.get("mmap_ple", tid in FLASH_NEXT_MMAP_PLE_TARGETS))
        else:
            pq_info = None
            engram_total_gib = float(q["engram_gib"])
            if tid == "desktop":
                tail_mult = 1.12 if quant.startswith("UD-") else 0.90
                offload_ram_gib = round(core_gib * (offloaded / 40.0) * tail_mult, 2) if offloaded > 0 else 0.0
            else:
                offload_ram_gib = round(core_gib * 0.88 * (offloaded / 40.0), 2) if offloaded > 0 else 0.0
            eff_use_mtp = bool(preset.get("use_mtp", True))
            eff_mmap_ple = False

        core_vram_tui = (
            round(float(q["dense_gib"]) + float(q["moe_gib"]) * (max(0, 40 - offloaded) / 40.0) + (2.0 if offloaded > 0 else 0.0), 2)
            if is_ds41
            else max(0.0, core_gib - offload_ram_gib)
        )
        engram_vram = engram_total_gib if eff_engram == "gpu" else 0.0
        engram_ram = engram_total_gib if eff_engram == "cpu" else 0.0

        kv_kib = (
            DEEPSEEK41_KV_KIB_PER_TOK.get(kv_type, DEEPSEEK41_KV_KIB_PER_TOK["q8_0"]) if is_ds41
            else (FLASH_NEXT_KV_KIB_PER_TOK[kv_type] if is_fn else qwen4_kv_kib_per_tok(kv_type))
        )
        kv_gib = (ctx * kv_kib) / (1024.0 * 1024.0)
        qsa_indexer_gib = (
            0.0 if is_ds41
            else (
                0.75 * (ctx / 262144.0)
                if is_fn
                else (ctx * qwen4_qsa_idx_kib_per_tok(kv_type)) / (1024.0 * 1024.0)
            )
        )
        mtp_vram_gib = 2.60 if (is_fn and eff_use_mtp) else 0.0

        if tid == "desktop" and not is_fn and not is_ds41:
            _db = estimate_desktop_qwen4_vram(
                quant,
                eff_engram,
                ctx,
                slots,
                kv_type,
                extra_ot=extra_ot,
                idx_kv_type=preset.get("idx_kv_type"),
                mtp_kv_type=str(preset.get("mtp_kv_type") or DESKTOP_DEFAULT_MTP_KV_TYPE),
                batch=int(preset.get("batch") or 2048),
                ubatch=int(preset.get("ubatch") or 512),
                tight_rs=bool(preset.get("tight_rs", False)),
                include_mtp=eff_use_mtp,
            )
            offload_ram_gib = _db["offload_ram_gib"]
            core_vram_tui = _db["core_vram_gib"]
            kv_gib = _db["kv_gib"]
            qsa_indexer_gib = _db["qsa_indexer_gib"]
            mtp_vram_gib = _db["mtp_vram_gib"]
            mgr_vram = _db["max_vram_gib"]
            tui_max_vram = _db["max_vram_gib"]
        elif is_ds41:
            mgr_vram = estimate_manager_vram_gib(
                quant, eff_engram, ctx, slots, kv_type,
                model_family=mf, ple_quant="", extra_ot=extra_ot, target=tid, include_mtp=False,
            )
            tui_max_vram = round(core_vram_tui + kv_gib + 3.2 + 0.35 * max(0, slots - 1), 2)
        else:
            if not is_fn:
                offload_ram_gib = core_gib * 0.88 * offloaded / 40.0
                core_vram_tui = core_gib - offload_ram_gib
                mtp_vram_gib = qwen4_draft_vram_gib(ctx, slots) if eff_use_mtp else 0.0

            # Manager VRAM (#16 exact)
            mgr_vram = estimate_manager_vram_gib(
                quant, eff_engram, ctx, slots, kv_type,
                model_family=mf, ple_quant=pq_key, extra_ot=extra_ot, target=tid, include_mtp=eff_use_mtp,
            )

            # TUI peak-burst VRAM (exact match to instance-manager estimate_resources)
            if is_fn:
                deltanet_tui = slots * 0.090
                if tid == "desktop" and slots == 1 and kv_type == "q8_0":
                    ov_tui = 0.36 + 0.035 * slots + 0.08
                else:
                    ov_tui = 1.15 + 0.040 * min(slots, 32) + (0.25 if slots <= 8 else 0.45)
                ws_tui = long_context_workspace_gib(tid, ctx, slots, is_flash_next=True)
                tui_max_vram = round(core_vram_tui + engram_vram + mtp_vram_gib + kv_gib + qsa_indexer_gib + deltanet_tui + ov_tui + ws_tui, 2)
            else:
                n_seq_tgt = qwen4_tgt_n_seq(tid, slots, include_mtp=eff_use_mtp)
                deltanet_tui = n_seq_tgt * 0.060
                ov_tui = g4_qwen4_overhead_gib(slots)
                ws_tui = long_context_workspace_gib(tid, ctx, slots, include_mtp=eff_use_mtp)
                tui_max_vram = round(core_vram_tui + engram_vram + mtp_vram_gib + kv_gib + qsa_indexer_gib + deltanet_tui + ov_tui + ws_tui, 2)

        # Host RAM (includes dynamic --cache-ram on multi-slot Stock llama.cpp)
        engram_mmap_gib = engram_ram if eff_mmap_ple else 0.0
        engram_ram_resident = 16.0 if is_ds41 else (0.50 if eff_mmap_ple else engram_ram)
        base_ram = engram_ram_resident + offload_ram_gib + ((0.12 if is_ds41 else (0.10 if is_fn else 0.08)) * slots)
        cache_ram_gib = (
            0.0 if is_ds41
            else colab_dynamic_cache_ram_gib(
                tid, ram_cap, slots, is_flash_next=is_fn, ple_quant=pq_key, base_ram_gib=base_ram + 2.8,
            )
        )
        proc_ram_gib = round(base_ram + cache_ram_gib, 2)
        host_ram_used = round(2.8 + proc_ram_gib, 1)

    mgr_vram_pct = round((mgr_vram / vram_cap) * 100.0, 1)
    tui_vram_pct = round((tui_max_vram / vram_cap) * 100.0, 1)
    worst_vram = max(mgr_vram, tui_max_vram)
    worst_vram_pct = round((worst_vram / vram_cap) * 100.0, 1)
    vram_free = round(vram_cap - worst_vram, 2)
    ram_pct = round((host_ram_used / ram_cap) * 100.0, 1)

    # Slot & KV pool invariant math
    streams_per_inst = max(1 + subagents, depth_int)
    min_backend_slots = (
        inst_slots * streams_per_inst if is_v3
        else (
            1 if (tid == "desktop" and inst_slots == 1 and subagents == 0 and depth_int == 1)
            else inst_slots * streams_per_inst + 1
        )
    )
    slots_ok = slots >= min_backend_slots
    total_active_streams = inst_slots * (1 + subagents)
    worst_parent_ctx = inst_slots * parent_comp
    worst_dynamic_ctx = (
        worst_parent_ctx
        if subagents == 0
        else max(worst_parent_ctx, int(inst_slots * (parent_comp + subagents * child_comp) * 0.55))
    )
    ctx_ok = (per_inst_ctx <= ctx) and (parent_comp <= per_inst_ctx) and (worst_parent_ctx <= ctx) and (worst_dynamic_ctx <= ctx)

    # Engine-calibrated honest throughput (Stock llama.cpp vs TESolo v3)
    if is_v3 and v3_phys is not None:
        tp = estimate_tesolo_v3_throughput(
            tid,
            float(t["bw_gbs"]),
            active_streams=total_active_streams,
            inst_slots=inst_slots,
            hot_ratio=float(v3_phys["hot_ratio"]),
            ctx=ctx,
        )
    else:
        tp = estimate_stock_llama_throughput(
            tid,
            float(t["bw_gbs"]),
            float(q["active_gb"]),
            engram=eff_engram,
            offloaded_layers=offloaded,
            use_mtp=eff_use_mtp,
            active_streams=total_active_streams,
            inst_slots=inst_slots,
            is_flash_next=is_fn,
            is_deepseek41=is_ds41,
        )
    solo_tps = tp["solo_tps"]
    agg_tps = tp["agg_tps"]
    peak_agg_tps = int(tp.get("peak_agg_tps", agg_tps))
    per_agent_tps = tp["per_agent_tps"]
    per_instance_tps = tp["concurrent_inst_tps"]

    kv_qual_delta = (
        -0.8 if kv_type in ("q4_0", "h_q4_0")
        else (-0.15 if kv_type == "q8_0/q4_0" else (-0.1 if kv_type == "q8_0" else (-0.05 if kv_type == "f8_e4m3" else 0.0)))
    )
    ple_qual_delta = float(pq_info["quality_delta"]) if pq_info is not None else 0.0
    quality_pct = round(max(65.0, min(99.95, float(q["quality_pct"]) + ple_qual_delta + kv_qual_delta)), 2)

    cu_low = float(t["cu_low"])
    cu_high = float(t["cu_high"])
    idle_timeout = int(preset["idle_timeout"]) if preset.get("idle_timeout") is not None else (0 if tid == "desktop" else 15)
    output_limit = int(preset.get("output_limit") or default_output_limit(per_inst_ctx, parent_comp))

    # Unified transparent warnings & advisories (zero unauthorized hard blockers per policy/D5)
    warnings: list[dict[str, Any]] = []
    advisories: list[dict[str, Any]] = []
    engine_behavior = "safe"
    if is_v3 and tid not in TESOLO_V3_SUPPORTED_TARGETS:
        warnings.append({"code": "TESOLO_V3_ARCH_UNSUPPORTED", "severity": "danger", "message": f"TESolo v3 requires Ada/Blackwell (Desktop, L4, G4); {tid} is incompatible."})
        engine_behavior = "likely_oom"
    elif worst_vram > vram_cap:
        warnings.append({"code": "VRAM_OOM_CRASH", "severity": "danger", "message": f"CUDA OOM crash likely ({inference_engine}): ~{worst_vram:.2f}/{vram_cap:.2f} GiB VRAM (+{worst_vram - vram_cap:.2f} GiB over)."})
        engine_behavior = "likely_oom"
    else:
        margin_d = 0.20 if vram_cap <= 16.5 else round(max(0.25, min(3.5, vram_cap * 0.03)), 2)
        margin_w = round(max(0.45, min(6.5, vram_cap * 0.065)), 2)
        if vram_free < margin_d:
            warnings.append({"code": "VRAM_TIGHT_CRITICAL", "severity": "danger", "message": f"Extreme VRAM pressure: only {vram_free:.2f} GiB free ({worst_vram_pct:.1f}% full)."})
            engine_behavior = "likely_oom"
        elif vram_free < margin_w:
            warnings.append({"code": "VRAM_TIGHT", "severity": "warn", "message": f"Tight GPU VRAM: {vram_free:.2f} GiB free ({worst_vram_pct:.1f}% full)."})
            engine_behavior = "tight"

    if host_ram_used > ram_cap:
        warnings.append({"code": "HOST_RAM_OOM", "severity": "danger", "message": f"Host RAM overflow: ~{host_ram_used:.1f}/{ram_cap:.1f} GiB RAM."})
        if engine_behavior == "safe":
            engine_behavior = "likely_oom"
    elif ram_pct >= 88.0:
        warnings.append({"code": "HOST_RAM_HIGH", "severity": "warn", "message": f"High host CPU RAM: ~{host_ram_used:.1f}/{ram_cap:.1f} GiB ({ram_pct:.0f}%)."})

    if is_v3 and v3_phys is not None and v3_phys["spills_to_cpu"]:
        sev = "warn" if v3_phys["hot_ratio"] < 0.35 else "info"
        warnings.append({"code": "TESOLO_V3_COLD_KV_SPILL", "severity": sev, "message": f"TESolo v3 paged KV spans GPU ({v3_phys['gpu_hot_kv_gib']:.2f}G hot) + CPU RAM ({v3_phys['cold_kv_gib']:.2f}G cold)."})
    if tp.get("agg_drops_from_peak"):
        warnings.append({"code": "AGG_TPS_DROP", "severity": "warn", "message": f"Aggregate throughput drops at {total_active_streams} streams (~{agg_tps} vs ~{peak_agg_tps} tok/s peak)."})
    if output_limit >= per_inst_ctx:
        warnings.append({"code": "INVALID_TOKEN_LIMITS", "severity": "danger", "message": f"Reply limit ({output_limit}) >= window context ({per_inst_ctx})."})
    if tid != "desktop" and idle_timeout == 0:
        advisories.append({"code": "IDLE_AUTO_STOP_OFF", "message": "Idle auto-stop is OFF (default is 15 min on Colab/cloud)."})

    teq_advisory: dict[str, Any] | None = None
    if not is_v3 and mf in QWEN4_FAMILIES and tid in TESOLO_V3_SUPPORTED_TARGETS and engine_behavior in ("likely_oom", "tight"):
        teq_p = tesolo_v3_memory_physics(tid, vram_cap, ram_cap, min(ctx, 1048576), max(slots, 8), "h_q4_0", include_loras=(mf == DEFAULT_MODEL_FAMILY))
        if teq_p["max_vram_gib"] <= vram_cap and teq_p["host_ram_gib"] <= ram_cap:
            teq_advisory = {
                "recommended_model": "__disabled_quantized__",
                "engine": "tesolo-v3",
                "vram_peak_gib": teq_p["max_vram_gib"],
                "vram_cap_gib": vram_cap,
                "message": f"Fits as TEQwenQuant (TESolo v3): ~{teq_p['max_vram_gib']:.2f}/{vram_cap:.2f} GiB VRAM.",
            }
            advisories.append({"code": "GGUF_FITS_AS_TEQ", "message": teq_advisory["message"], "teq": teq_advisory})

    fit_level = "danger" if any(w["severity"] == "danger" for w in warnings) else ("warn" if any(w["severity"] == "warn" for w in warnings) else "ok")
    confirm_word = ("RENT UNSAFE" if tid != "desktop" else "CONFIRM OVERRIDE") if fit_level == "danger" else "LAUNCH"

    return {
        "target": tid,
        "model_family": mf,
        "inference_engine": inference_engine,
        "kv_type": kv_type,
        "instance_slots": inst_slots,
        "subagents": subagents,
        "backend_slots": slots,
        "min_backend_slots": min_backend_slots,
        "slots_ok": slots_ok,
        "offloaded_layers": offloaded,
        "total_layers": total_layers,
        "offload_ram_gib": offload_ram_gib,
        "kv_gib": round(kv_gib, 2),
        "qsa_indexer_gib": round(qsa_indexer_gib, 2),
        "mtp_vram_gib": round(mtp_vram_gib, 2),
        "deltanet_gib": v3_phys["deltanet_gib"] if v3_phys is not None else (0.0 if is_ds41 else round(slots * (0.12 if is_fn else 0.06), 2)),
        "cache_ram_gib": round(cache_ram_gib, 2),
        "gpu_hot_kv_gib": v3_phys["gpu_hot_kv_gib"] if v3_phys is not None else round(kv_gib, 2),
        "cold_kv_gib": v3_phys["cold_kv_gib"] if v3_phys is not None else 0.0,
        "spills_to_cpu": bool(v3_phys["spills_to_cpu"]) if v3_phys is not None else False,
        "manager_vram_gib": mgr_vram,
        "manager_vram_pct": mgr_vram_pct,
        "tui_max_vram_gib": tui_max_vram,
        "tui_vram_pct": tui_vram_pct,
        "max_vram_gib": worst_vram,
        "vram_cap_gib": vram_cap,
        "vram_pct": worst_vram_pct,
        "vram_free_gib": vram_free,
        "proc_ram_gib": proc_ram_gib,
        "host_ram_gib": host_ram_used,
        "ram_cap_gib": ram_cap,
        "ram_pct": ram_pct,
        "engram_mmap_gib": round(engram_mmap_gib, 2),
        "worst_parent_ctx": worst_parent_ctx,
        "worst_dynamic_ctx": worst_dynamic_ctx,
        "ctx_pool": ctx,
        "per_instance_ctx": per_inst_ctx,
        "output_limit": output_limit,
        "idle_timeout": idle_timeout,
        "ctx_ok": ctx_ok,
        "solo_tps": solo_tps,
        "per_instance_tps": per_instance_tps,
        "per_agent_tps": per_agent_tps,
        "agg_tps": agg_tps,
        "peak_agg_tps": peak_agg_tps,
        "agg_drops_from_peak": bool(tp.get("agg_drops_from_peak", False)),
        "quality_pct": quality_pct,
        "cu_low": cu_low,
        "cu_high": cu_high,
        "cu_per_instance_low": round(cu_low / inst_slots, 2),
        "cu_per_instance_high": round(cu_high / inst_slots, 2),
        "engine_behavior": engine_behavior,
        "fit_level": fit_level,
        "hard_block": False,
        "confirm_word": confirm_word,
        "warnings": warnings,
        "advisories": advisories,
        "teq_advisory": teq_advisory,
    }


__all__ = [
    "DESKTOP_USABLE_VRAM_MIB",
    "DESKTOP_VRAM_CAP_GIB",
    "DESKTOP_SAFE_CEILING_GIB",
    "DESKTOP_QWEN4_CATALOG_MIN_FREE_GIB",
    "DESKTOP_DEFAULT_MTP_KV_TYPE",
    "DESKTOP_QWEN4_GGUF_MIB",
    "QWEN4_KV_SIDE_KIB_PER_TOK",
    "QWEN4_IDX_KIB_PER_TOK",
    "split_kv_type",
    "qwen4_exact_kv_kib_per_tok",
    "qwen4_qsa_indexer_kib_per_tok",
    "qwen4_mtp_kv_kib_per_tok",
    "effective_desktop_pool",
    "offloaded_moe_layer_set",
    "estimate_desktop_qwen4_vram",
    "INFERENCE_ENGINES",
    "DESKTOP_ENGINES",
    "engine_fields",
    "DEFAULT_MODEL_FAMILY",
    "QWEN4_BASE_MODEL_FAMILY",
    "QWEN4_ZERO_LORA_FAMILIES",
    "QWEN4_FAMILIES",
    "FLASH_NEXT_MODEL_FAMILY",
    "DEEPSEEK41_MODEL_FAMILY",
    "MODEL_FAMILY_ORDER",
    "MODEL_FAMILIES",
    "TARGET_ORDER",
    "TARGETS",
    "TARGET_BY_ID",
    "KV_KIB_PER_TOK",
    "FLASH_NEXT_KV_KIB_PER_TOK",
    "DEEPSEEK41_KV_KIB_PER_TOK",
    "FLASH_NEXT_PLE_QUANTS",
    "QUANTS",
    "QUANT_ORDER",
    "FLASH_NEXT_QUANTS",
    "FLASH_NEXT_QUANT_ORDER",
    "DEEPSEEK41_QUANTS",
    "DEEPSEEK41_QUANT_ORDER",
    "CTX_OPTIONS",
    "VALID_CTX_VALUES",
    "COMP_OPTIONS",
    "VALID_COMP_VALUES",
    "VALID_INSTANCE_SLOTS",
    "CATALOG_PRESETS",
    "PRESET_BY_ID",
    "LEGACY_PRESET_ALIASES",
    "PRESETS_BY_KEY",
    "ALL_PRESET_LOOKUP",
    "normalize_model_family",
    "normalize_ple_quant",
    "count_offloaded_moe_layers",
    "valid_instance_slots",
    "default_instance_slots_for",
    "presets_for",
    "default_preset_id_for",
    "resolve_preset",
    "preset_to_locked_config",
    "estimate_manager_vram_gib",
    "estimate_preset_resources",
]

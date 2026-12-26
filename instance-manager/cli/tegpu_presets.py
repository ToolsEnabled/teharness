#!/usr/bin/env python3
"""Canonical Unified Preset Catalog (~7 presets/model/card) & Physics/Warnings Engine.

Single source of truth shared across:
  - Terminal `instance-manager` / `te-instance-manager`
  - TESolo Instance Manager
  - TEHarness Hub / Server / CLI / TUI / Web GUI (via exported `im-presets-physics.v1.json`)

Strictly generic (zero personal data, private paths, hostnames, emails, or account info).
Pure Python 3 standard library module.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
from pathlib import Path
import os

def physics_catalog_path() -> Path:
    """Resolve the single shared im-presets-physics.v1.json (never duplicated inside instance-manager/)."""
    env_p = os.environ.get("TEGPU_PHYSICS_CATALOG", "").strip()
    if env_p:
        p = Path(env_p).expanduser()
        if p.is_file():
            return p
    here = Path(__file__).resolve()
    for cand in (
        here.parents[2] / "server" / "lib" / "im-presets-physics.v1.json",
        here.parents[3] / "repo" / "server" / "lib" / "im-presets-physics.v1.json",
        here.parents[1] / "catalog" / "im-presets-physics.v1.json",
    ):
        if cand.is_file():
            return cand
    return here.parents[2] / "server" / "lib" / "im-presets-physics.v1.json"


from typing import Any

# ---------------------------------------------------------------------------
# Settled Qwen4 / Engine Physics Constants (1:1 parity with colab_prefill.py)
# ---------------------------------------------------------------------------
SCHEMA_VERSION = 1
DEFAULT_CLOUD_IDLE_TIMEOUT_MIN = 15   # policy: 15-min default idle auto-stop on cloud/rentals
DEFAULT_LOCAL_IDLE_TIMEOUT_MIN = 0    # Local GPU stays resident unless user sets idle timer
DEFAULT_OUTPUT_LIMIT = 8192           # policy: reply-token limit

G4_VRAM_GIB = 97887.0 / 1024.0        # 95.5927734375 GiB real Blackwell RTX PRO 6000 allocatable
DESKTOP_USABLE_VRAM_MIB = 15849.0
DESKTOP_VRAM_CAP_GIB = round(DESKTOP_USABLE_VRAM_MIB / 1024.0, 2)  # 15.48 GiB

# Exact Qwen4-35B-A3B per-token KV & QSA indexer cache sizes (KiB/tok):
#   - 10 full-attention QSA layers, n_kv=2, head_dim=256 (K and V each 5,120 elems/tok)
#   - 10 QSA indexer layers, n_head_kv=1, 256 elems/tok K-only (5.0 KiB/tok F16)
QWEN4_KV_SIDE_KIB_PER_TOK: dict[str, float] = {
    "f16": 10.0,
    "f8_e4m3": 5.0,
    "q8_0": 5.3125,     # 34/32 * 5.0
    "q4_0": 2.8125,     # 18/32 * 5.0
}
QWEN4_IDX_KIB_PER_TOK: dict[str, float] = {
    "f16": 5.0,
    "f8_e4m3": 5.0,      # custom llama-memory-hybrid-idx promotes f8_e4m3 indexer -> F16
    "q8_0": 2.65625,     # 34/32 * 2.5
    "q4_0": 1.40625,     # 18/32 * 2.5
}
QWEN4_STOCK_IDX_KIB_PER_TOK: dict[str, float] = {
    "f16": 5.0,
    "f8_e4m3": 2.5,      # stock b13358 stores f8_e4m3 indexer directly (1 B/elem)
    "q8_0": 2.65625,
    "q4_0": 1.40625,
}
# TESolo v3 paged KV + q8_row QSA indexer (10 QSA + 10 indexer layers)
TESOLO_V3_KV_KIB_PER_TOK: dict[str, float] = {
    "h_q4_0": 5.625 + 2.65625,   # 8.28125 KiB/tok
    "q8_0": 10.625 + 2.65625,    # 13.28125 KiB/tok
    "fp16": 20.0 + 2.65625,      # 22.65625 KiB/tok
}
# The shipped tesolo-v3-server clamps --slots and --max-batch-size to 16 (csrc_v3/v3_types.h
# V3_MAX_SLOTS / V3_MAX_BATCH). Requests beyond 16 wait in its FIFO queue.
TESOLO_V3_MAX_BATCH = 16

DESKTOP_QWEN4_FIXED_BASE_MIB = 340.0
DESKTOP_QWEN4_COMPUTE_PER_TOK_MIB = 0.00620
DESKTOP_QWEN4_PER_SLOT_MIB = 136.0
DESKTOP_QWEN4_PEAK_BURST_BASE_MIB = 100.0
DESKTOP_QWEN4_PEAK_BURST_PER_SLOT_MIB = 39.0
DESKTOP_DEFAULT_MTP_KV_TYPE = "q4_0"

TESOLO_V3_SUPPORTED_ARCHS = frozenset({"sm_89", "sm_120a"})
TESOLO_V3_SUPPORTED_TARGETS = ("desktop", "l4", "g4", "local-24g", "local-32g", "local-48g",
                               "vast-rtx4090", "vast-rtx5090", "vast-l4", "rental-l40s", "rental-rtx6000")
TESOLO_V3_KV_TYPES = ("h_q4_0", "q8_0", "fp16")
STOCK_LLAMA_KV_TYPES = ("f16", "q8_0", "q8_0/q4_0", "q4_0")

CTX_STEPS: tuple[int, ...] = (
    16384, 24576, 32768, 49152, 65536, 81920, 98304, 131072,
    196608, 262144, 393216, 524288, 786432, 1048576, 1572864, 2097152,
)
REPLY_STEPS: tuple[int, ...] = (2048, 4096, 6144, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072)
BLACKWELL_ARCHS = frozenset({"sm_100", "sm_120a", "sm_120"})

# ---------------------------------------------------------------------------
# GPU Card Registry (Local, Colab, Nebius & Vast.ai Secure Cloud)
# ---------------------------------------------------------------------------
CARDS: tuple[dict[str, Any], ...] = (
    # Local / Customer GPUs
    {
        "id": "desktop",
        "vendor": "local",
        "name": "Local GPU (16 GB)",
        "short_name": "Local 16G",
        "vram_gib": 16.0,
        "usable_vram_gib": DESKTOP_VRAM_CAP_GIB,
        "ram_gib": 31.0,
        "bw_gbs": 448.0,
        "arch": "sm_120a",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_LOCAL_IDLE_TIMEOUT_MIN,
        "is_cloud": False,
    },
    {
        "id": "local-24g",
        "vendor": "local",
        "name": "Local GPU (24 GB)",
        "short_name": "Local 24G",
        "vram_gib": 24.0,
        "usable_vram_gib": 23.4,
        "ram_gib": 64.0,
        "bw_gbs": 1008.0,
        "arch": "sm_89",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_LOCAL_IDLE_TIMEOUT_MIN,
        "is_cloud": False,
    },
    {
        "id": "local-32g",
        "vendor": "local",
        "name": "Local GPU (32 GB)",
        "short_name": "Local 32G",
        "vram_gib": 32.0,
        "usable_vram_gib": 31.3,
        "ram_gib": 64.0,
        "bw_gbs": 1792.0,
        "arch": "sm_120a",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_LOCAL_IDLE_TIMEOUT_MIN,
        "is_cloud": False,
    },
    {
        "id": "local-48g",
        "vendor": "local",
        "name": "Local GPU (48 GB)",
        "short_name": "Local 48G",
        "vram_gib": 48.0,
        "usable_vram_gib": 47.0,
        "ram_gib": 96.0,
        "bw_gbs": 864.0,
        "arch": "sm_89",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_LOCAL_IDLE_TIMEOUT_MIN,
        "is_cloud": False,
    },
    # Colab GPUs
    {
        "id": "t4",
        "vendor": "colab",
        "name": "Colab · NVIDIA T4 (High-RAM)",
        "short_name": "Colab T4 15G",
        "vram_gib": 15.0,
        "usable_vram_gib": 15.0,
        "ram_gib": 51.0,
        "bw_gbs": 320.0,
        "arch": "sm_75",
        "fp8_native": False,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "l4",
        "vendor": "colab",
        "name": "Colab · NVIDIA L4",
        "short_name": "Colab L4 24G",
        "vram_gib": 24.0,
        "usable_vram_gib": 22.5,
        "ram_gib": 53.0,
        "bw_gbs": 300.0,
        "arch": "sm_89",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "a100-40",
        "vendor": "colab",
        "name": "Colab · NVIDIA A100 40GB",
        "short_name": "Colab A100-40G",
        "vram_gib": 40.0,
        "usable_vram_gib": 40.0,
        "ram_gib": 83.5,
        "bw_gbs": 1555.0,
        "arch": "sm_80",
        "fp8_native": False,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "a100",
        "vendor": "colab",
        "name": "Colab · NVIDIA A100 80GB High-RAM",
        "short_name": "Colab A100-80G",
        "vram_gib": 80.0,
        "usable_vram_gib": 80.0,
        "ram_gib": 167.0,
        "bw_gbs": 2039.0,
        "arch": "sm_80",
        "fp8_native": False,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "g4",
        "vendor": "colab",
        "name": "Colab · G4 RTX PRO 6000 Blackwell",
        "short_name": "Colab G4 96G",
        "vram_gib": 96.0,
        "usable_vram_gib": round(G4_VRAM_GIB, 2),
        "ram_gib": 96.0,
        "bw_gbs": 1800.0,
        "arch": "sm_120a",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "h100",
        "vendor": "colab",
        "name": "Colab · NVIDIA H100 Hopper",
        "short_name": "Colab H100 80G",
        "vram_gib": 80.0,
        "usable_vram_gib": 80.0,
        "ram_gib": 176.0,
        "bw_gbs": 3350.0,
        "arch": "sm_90",
        "fp8_native": True,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    # ToolsEnabled GPU Rentals (Nebius + Vast.ai Secure Cloud cards)
    {
        "id": "vast-l4",
        "vendor": "vast",
        "name": "L4 24GB (Secure Cloud)",
        "short_name": "L4 24G",
        "vram_gib": 24.0,
        "usable_vram_gib": 22.5,
        "ram_gib": 48.0,
        "bw_gbs": 300.0,
        "arch": "sm_89",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "vast-rtx4090",
        "vendor": "vast",
        "name": "RTX 4090 24GB (Secure Cloud)",
        "short_name": "RTX 4090 24G",
        "vram_gib": 24.0,
        "usable_vram_gib": 23.4,
        "ram_gib": 60.0,
        "bw_gbs": 1008.0,
        "arch": "sm_89",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "vast-rtx5090",
        "vendor": "vast",
        "name": "RTX 5090 32GB (Secure Cloud)",
        "short_name": "RTX 5090 32G",
        "vram_gib": 32.0,
        "usable_vram_gib": 31.3,
        "ram_gib": 64.0,
        "bw_gbs": 1792.0,
        "arch": "sm_120a",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "vast-a40",
        "vendor": "vast",
        "name": "A40 / RTX A6000 48GB (Secure Cloud)",
        "short_name": "A40 / A6000 48G",
        "vram_gib": 48.0,
        "usable_vram_gib": 47.0,
        "ram_gib": 64.0,
        "bw_gbs": 696.0,
        "arch": "sm_86",
        "fp8_native": False,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "rental-l40s",
        "vendor": "rental",
        "name": "L40S / RTX 6000 Ada 48GB",
        "short_name": "L40S 48G",
        "vram_gib": 48.0,
        "usable_vram_gib": 47.5,
        "ram_gib": 32.0,
        "bw_gbs": 864.0,
        "arch": "sm_89",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "rental-h100",
        "vendor": "rental",
        "name": "H100 80GB SXM",
        "short_name": "H100 80G",
        "vram_gib": 80.0,
        "usable_vram_gib": 79.5,
        "ram_gib": 200.0,
        "bw_gbs": 3350.0,
        "arch": "sm_90",
        "fp8_native": True,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "rental-rtx6000",
        "vendor": "rental",
        "name": "RTX PRO 6000 Blackwell 96GB",
        "short_name": "RTX PRO 6000 96G",
        "vram_gib": 96.0,
        "usable_vram_gib": round(G4_VRAM_GIB, 2),
        "ram_gib": 218.0,
        "bw_gbs": 1792.0,
        "arch": "sm_120a",
        "fp8_native": True,
        "tesolo_v3_supported": True,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "rental-h200",
        "vendor": "rental",
        "name": "H200 141GB SXM",
        "short_name": "H200 141G",
        "vram_gib": 141.0,
        "usable_vram_gib": 140.0,
        "ram_gib": 200.0,
        "bw_gbs": 4800.0,
        "arch": "sm_90",
        "fp8_native": True,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "rental-b200",
        "vendor": "rental",
        "name": "B200 180GB SXM",
        "short_name": "B200 180G",
        "vram_gib": 180.0,
        "usable_vram_gib": 178.5,
        "ram_gib": 224.0,
        "bw_gbs": 8000.0,
        "arch": "sm_100",
        "fp8_native": True,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
    {
        "id": "rental-b300",
        "vendor": "rental",
        "name": "B300 270GB SXM",
        "short_name": "B300 270G",
        "vram_gib": 270.0,
        "usable_vram_gib": 268.0,
        "ram_gib": 346.0,
        "bw_gbs": 8000.0,
        "arch": "sm_100",
        "fp8_native": True,
        "tesolo_v3_supported": False,
        "default_idle_min": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
        "is_cloud": True,
    },
)
CARD_BY_ID: dict[str, dict[str, Any]] = {c["id"]: c for c in CARDS}

# Deterministic lookup rules for dynamic GPU names (Vast.ai Secure Cloud, Nebius, local nvidia-smi)
BANDWIDTH_RULES: tuple[dict[str, Any], ...] = (
    {"match": "b300", "min_vram": 250, "bw_gbs": 8000.0, "arch": "sm_100", "fp8_native": True, "tesolo_v3_supported": False, "card_id": "rental-b300"},
    {"match": "b200", "min_vram": 170, "bw_gbs": 8000.0, "arch": "sm_100", "fp8_native": True, "tesolo_v3_supported": False, "card_id": "rental-b200"},
    {"match": "h200", "min_vram": 135, "bw_gbs": 4800.0, "arch": "sm_90", "fp8_native": True, "tesolo_v3_supported": False, "card_id": "rental-h200"},
    {"match": "h100", "min_vram": 75, "bw_gbs": 3350.0, "arch": "sm_90", "fp8_native": True, "tesolo_v3_supported": False, "card_id": "rental-h100"},
    {"match": "pro 6000", "min_vram": 90, "bw_gbs": 1792.0, "arch": "sm_120a", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "rental-rtx6000"},
    {"match": "rtx6000", "min_vram": 90, "bw_gbs": 1792.0, "arch": "sm_120a", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "rental-rtx6000"},
    {"match": "a100", "min_vram": 72, "bw_gbs": 2039.0, "arch": "sm_80", "fp8_native": False, "tesolo_v3_supported": False, "card_id": "a100"},
    {"match": "a100", "min_vram": 36, "bw_gbs": 1555.0, "arch": "sm_80", "fp8_native": False, "tesolo_v3_supported": False, "card_id": "a100-40"},
    {"match": "5090", "min_vram": 28, "bw_gbs": 1792.0, "arch": "sm_120a", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "vast-rtx5090"},
    {"match": "5080", "min_vram": 15, "bw_gbs": 960.0, "arch": "sm_120a", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "desktop"},
    {"match": "5070 ti", "min_vram": 15, "bw_gbs": 896.0, "arch": "sm_120a", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "desktop"},
    {"match": "5060", "min_vram": 15, "bw_gbs": 448.0, "arch": "sm_120a", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "desktop"},
    {"match": "4090", "min_vram": 22, "bw_gbs": 1008.0, "arch": "sm_89", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "vast-rtx4090"},
    {"match": "4080", "min_vram": 15, "bw_gbs": 717.0, "arch": "sm_89", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "desktop"},
    {"match": "6000 ada", "min_vram": 44, "bw_gbs": 960.0, "arch": "sm_89", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "rental-l40s"},
    {"match": "l40s", "min_vram": 44, "bw_gbs": 864.0, "arch": "sm_89", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "rental-l40s"},
    {"match": "l40", "min_vram": 44, "bw_gbs": 864.0, "arch": "sm_89", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "rental-l40s"},
    {"match": "a6000", "min_vram": 44, "bw_gbs": 768.0, "arch": "sm_86", "fp8_native": False, "tesolo_v3_supported": False, "card_id": "vast-a40"},
    {"match": "a40", "min_vram": 44, "bw_gbs": 696.0, "arch": "sm_86", "fp8_native": False, "tesolo_v3_supported": False, "card_id": "vast-a40"},
    {"match": "3090", "min_vram": 22, "bw_gbs": 936.0, "arch": "sm_86", "fp8_native": False, "tesolo_v3_supported": False, "card_id": "local-24g"},
    {"match": "l4", "min_vram": 20, "bw_gbs": 300.0, "arch": "sm_89", "fp8_native": True, "tesolo_v3_supported": True, "card_id": "vast-l4"},
    {"match": "t4", "min_vram": 14, "bw_gbs": 320.0, "arch": "sm_75", "fp8_native": False, "tesolo_v3_supported": False, "card_id": "t4"},
)


def resolve_card(
    card_id: str | None = None,
    *,
    gpu_label: str = "",
    vram_gb: float | None = None,
    ram_gb: float | None = None,
    bw_gbs: float | None = None,
    vendor: str = "",
) -> dict[str, Any]:
    """Resolve any static card ID or live GPU offer (Nebius/Vast/Colab/Local) to a normalized card spec."""
    cid = str(card_id or "").strip().lower()
    base: dict[str, Any] | None = CARD_BY_ID.get(cid)
    if base is None:
        low = f"{cid} {gpu_label}".strip().lower()
        v_hint = float(vram_gb or 0.0)
        for rule in BANDWIDTH_RULES:
            if rule["match"] in low and (v_hint <= 0 or v_hint >= rule["min_vram"] * 0.85):
                base = dict(CARD_BY_ID[rule["card_id"]])
                base["bw_gbs"] = rule["bw_gbs"]
                base["arch"] = rule["arch"]
                base["fp8_native"] = rule["fp8_native"]
                base["tesolo_v3_supported"] = rule["tesolo_v3_supported"]
                break
        if base is None:
            if v_hint >= 250:
                base = dict(CARD_BY_ID["rental-b300"])
            elif v_hint >= 170:
                base = dict(CARD_BY_ID["rental-b200"])
            elif v_hint >= 135:
                base = dict(CARD_BY_ID["rental-h200"])
            elif 90 <= v_hint <= 105:
                base = dict(CARD_BY_ID["rental-rtx6000"])
            elif v_hint >= 72:
                base = dict(CARD_BY_ID["rental-h100"])
            elif v_hint >= 44:
                base = dict(CARD_BY_ID["rental-l40s"])
            elif v_hint >= 30:
                base = dict(CARD_BY_ID["vast-rtx5090"])
            elif v_hint >= 20:
                base = dict(CARD_BY_ID["vast-rtx4090"])
            else:
                base = dict(CARD_BY_ID["desktop"])
    else:
        base = dict(base)

    if vendor:
        v_low = str(vendor).strip().lower()
        base["vendor"] = v_low
        if v_low in ("local", "desktop"):
            base["is_cloud"] = False
            base["default_idle_min"] = DEFAULT_LOCAL_IDLE_TIMEOUT_MIN
        elif v_low in ("colab", "nebius", "vast", "rental"):
            base["is_cloud"] = True
            base["default_idle_min"] = DEFAULT_CLOUD_IDLE_TIMEOUT_MIN

    if gpu_label and str(gpu_label).strip():
        base["name"] = str(gpu_label).strip()
    if vram_gb is not None and float(vram_gb) > 0:
        v_f = float(vram_gb)
        base["vram_gib"] = round(v_f, 2)
        if base["id"] == "desktop" and 15.0 <= v_f <= 16.5:
            base["usable_vram_gib"] = DESKTOP_VRAM_CAP_GIB
        elif base["id"] in ("g4", "rental-rtx6000") and 94.0 <= v_f <= 97.0:
            base["usable_vram_gib"] = round(G4_VRAM_GIB, 2)
        elif base["id"] in ("l4", "vast-l4") and 22.0 <= v_f <= 24.5:
            base["usable_vram_gib"] = 22.5
        else:
            base["usable_vram_gib"] = round(v_f, 2)
    if ram_gb is not None and float(ram_gb) > 0:
        base["ram_gib"] = round(float(ram_gb), 1)
    if bw_gbs is not None and float(bw_gbs) > 0:
        base["bw_gbs"] = round(float(bw_gbs), 1)
    return base


def gpu_bandwidth_gbs(vram: float, label: str = "") -> float:
    """Accurate GPU memory bandwidth lookup for any Local, Colab, Nebius, or Vast card."""
    return float(resolve_card(gpu_label=label, vram_gb=vram)["bw_gbs"])


# ---------------------------------------------------------------------------
# Quantization & Model Registries (Verified Models Only — Zero Qwen3/3.5 35B)
# ---------------------------------------------------------------------------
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

KV_SCALE: dict[str, float] = {
    "auto": 1.0,
    "f16": 1.0,
    "fp16": 1.0,
    "f8_e4m3": 0.50,
    "q8_0": 0.53125,
    "q8_0/q4_0": 0.40625,
    "q4_0": 0.28125,
    "h_q4_0": 0.28125,
}

KV_QUALITY_DELTA: dict[str, float] = {
    "auto": 0.0,
    "f16": 0.0,
    "fp16": 0.0,
    "f8_e4m3": -0.05,
    "q8_0": -0.10,
    "q8_0/q4_0": -0.15,
    "q4_0": -0.80,
    "h_q4_0": -0.80,
}


QWEN4_QUANTS: dict[str, dict[str, Any]] = {
    "UD-IQ2_XS":   {"bpw": "~2.2 bpw", "core_gib": 12.06, "engram_gib": 10.73, "active_gb": 1.15, "quality_pct": 84.0},
    "UD-IQ2_M":    {"bpw": "~2.7 bpw", "core_gib": 14.06, "engram_gib": 10.73, "active_gb": 1.35, "quality_pct": 88.0},
    "UD-Q2_K_XL":  {"bpw": "~2.9 bpw", "core_gib": 15.05, "engram_gib": 10.73, "active_gb": 1.42, "quality_pct": 90.0},
    "UD-Q3_K_XL":  {"bpw": "~3.4 bpw", "core_gib": 18.03, "engram_gib": 10.73, "active_gb": 1.55, "quality_pct": 92.0},
    "UD-IQ4_XS":    {"bpw": "~3.1 bpw", "core_gib": 14.01, "engram_gib": 10.73, "active_gb": 1.50, "quality_pct": 95.0},
    "UD-IQ4_XS":   {"bpw": "~4.2 bpw", "core_gib": 19.11, "engram_gib": 10.73, "active_gb": 1.75, "quality_pct": 95.0},
    "UD-Q4_K_XL":  {"bpw": "~4.7 bpw", "core_gib": 23.02, "engram_gib": 10.73, "active_gb": 2.00, "quality_pct": 97.0},
    "UD-Q5_K_XL":  {"bpw": "~5.5 bpw", "core_gib": 25.93, "engram_gib": 14.31, "active_gb": 2.30, "quality_pct": 99.0},
    "UD-Q6_K_XL":  {"bpw": "~6.5 bpw", "core_gib": 28.36, "engram_gib": 20.27, "active_gb": 2.65, "quality_pct": 99.5},
    "Q8_0":        {"bpw": "8.0 bpw",  "core_gib": 35.61, "engram_gib": 20.27, "active_gb": 3.25, "quality_pct": 99.9},
    "UD-Q8_K_XL":  {"bpw": "~8.5 bpw", "core_gib": 37.75, "engram_gib": 20.27, "active_gb": 3.45, "quality_pct": 99.95},
    "BF16":        {"bpw": "16 bpw",   "core_gib": 66.91, "engram_gib": 38.15, "active_gb": 6.50, "quality_pct": 100.0},
}

DESKTOP_QWEN4_GGUF_MIB: dict[str, dict[str, Any]] = {
    "UD-IQ2_XS":   {"total": 12343.5, "token_embd": 272.8, "blk40": 464.2, "experts": [230.0] * 24 + [262.0] * 16},
    "UD-IQ2_M":    {"total": 14383.1, "token_embd": 272.8, "blk40": 464.2, "experts": [262.0] * 8 + [306.0] * 32},
    "UD-Q2_K_XL":  {"total": 15402.3, "token_embd": 272.8, "blk40": 464.2, "experts": [306.0] * 16 + [332.0] * 8 + [306.0] * 8 + [332.0] * 8},
    "UD-Q3_K_XL":  {"total": 18453.3, "token_embd": 272.8, "blk40": 464.2, "experts": [364.0] * 24 + [416.0] * 16},
    "UD-IQ4_XS":    {"total": 14349.06, "token_embd": 272.81, "blk40": 284.24, "experts": [364.0] + [262.0] * 6 + [306.0] * 33},
    "UD-IQ4_XS":   {"total": 19555.4, "token_embd": 333.4, "blk40": 566.4, "experts": [416.0] * 40},
    "UD-Q4_K_XL":  {"total": 23563.5, "token_embd": 272.8, "blk40": 566.4, "experts": [464.0] * 16 + [498.0] * 8 + [562.0] * 16},
    "UD-Q5_K_XL":  {"total": 26538.5, "token_embd": 397.9, "blk40": 674.9, "experts": [562.0] * 32 + [630.0] * 8},
}

FLASH_NEXT_QUANTS: dict[str, dict[str, Any]] = {
    "UD-IQ1_S":   {"bpw": "~1.6 bpw", "core_gib": 35.00, "engram_gib": 26.82, "active_gb": 1.80, "quality_pct": 78.0},
    "UD-IQ1_M":   {"bpw": "~1.8 bpw", "core_gib": 36.51, "engram_gib": 26.82, "active_gb": 1.95, "quality_pct": 81.0},
    "UD-Q2_0":    {"bpw": "~2.0 bpw", "core_gib": 38.88, "engram_gib": 26.82, "active_gb": 2.10, "quality_pct": 83.0},
    "UD-IQ2_XS":  {"bpw": "~2.3 bpw", "core_gib": 43.80, "engram_gib": 26.82, "active_gb": 2.35, "quality_pct": 86.0},
    "UD-Q2_K_XL": {"bpw": "~2.6 bpw", "core_gib": 47.30, "engram_gib": 26.82, "active_gb": 2.55, "quality_pct": 88.5},
    "UD-IQ3_XXS": {"bpw": "~3.0 bpw", "core_gib": 51.06, "engram_gib": 26.82, "active_gb": 2.80, "quality_pct": 90.5},
    "UD-Q3_K_XL": {"bpw": "~3.4 bpw", "core_gib": 56.50, "engram_gib": 26.82, "active_gb": 3.10, "quality_pct": 92.5},
    "UD-IQ4_XS":  {"bpw": "~4.2 bpw", "core_gib": 60.42, "engram_gib": 26.82, "active_gb": 3.55, "quality_pct": 95.0},
    "UD-Q4_K_XL": {"bpw": "~4.7 bpw", "core_gib": 76.87, "engram_gib": 26.82, "active_gb": 4.10, "quality_pct": 97.5},
}
FLASH_NEXT_PLE_QUANTS: dict[str, dict[str, Any]] = {
    "iq4_nl": {"ram_gib": 26.82, "quality_delta": 0.0, "short": "IQ4_NL (26.8G CPU)"},
    "q5_1":   {"ram_gib": 35.76, "quality_delta": 0.4, "short": "Q5_1 (35.8G CPU)"},
    "q8_0":   {"ram_gib": 50.66, "quality_delta": 0.8, "short": "Q8_0 (50.7G CPU)"},
}

DEEPSEEK41_QUANTS: dict[str, dict[str, Any]] = {
    "UD-IQ1_S":   {"bpw": "~1.6 bpw", "core_gib": 113.98, "dense_gib": 6.66, "moe_gib": 107.31, "engram_gib": 103.00, "engram_hot_ram_gib": 24.0, "full_gpu_thresh_gib": 134.0, "active_gb": 7.60, "quality_pct": 93.4},
    "UD-IQ1_M":   {"bpw": "~1.8 bpw", "core_gib": 130.21, "dense_gib": 7.07, "moe_gib": 123.13, "engram_gib": 103.00, "engram_hot_ram_gib": 24.0, "full_gpu_thresh_gib": 150.0, "active_gb": 8.60, "quality_pct": 95.6},
    "UD-IQ2_XXS": {"bpw": "~2.2 bpw", "core_gib": 153.95, "dense_gib": 7.84, "moe_gib": 146.11, "engram_gib": 125.89, "engram_hot_ram_gib": 28.0, "full_gpu_thresh_gib": 174.0, "active_gb": 10.20, "quality_pct": 96.8},
    "UD-IQ3_XXS": {"bpw": "~3.0 bpw", "core_gib": 217.40, "dense_gib": 8.50, "moe_gib": 208.90, "engram_gib": 150.20, "engram_hot_ram_gib": 32.0, "full_gpu_thresh_gib": 240.0, "active_gb": 13.50, "quality_pct": 98.8},
}


# Unified model registry (covers Local/Colab families + ToolsEnabled Rental release tags)
MODELS: tuple[dict[str, Any], ...] = (
    # --- Local / Colab / Unified Families ---
    {
        "id": "qwen4-35b",
        "kind": "family",
        "name": "Qwen4-35B-A3B",
        "short_name": "Qwen4 35B",
        "badge": "Fast · LoRAs · 1M",
        "engines": ("gguf", "tesolo-v3"),
        "default_engine": "gguf",
        "native_ctx": 1048576,
        "n_layers": 40,
        "supports_lora": True,
        "supports_gpu_engram": True,
        "is_qwen4": True,
        "recommended_min_vram_gib": 15,
        "size_gb": 30.0,
        "est_setup_min": 2,
    },
    {
        "id": "qwen4-35b-base",
        "kind": "family",
        "name": "Qwen4 Base (Stock GGUF · 1M)",
        "short_name": "Qwen4 Base",
        "badge": "Stock GGUF · Zero-LoRA",
        "engines": ("gguf",),
        "default_engine": "gguf",
        "native_ctx": 1048576,
        "n_layers": 40,
        "supports_lora": False,
        "supports_gpu_engram": True,
        "is_qwen4": True,
        "recommended_min_vram_gib": 15,
        "size_gb": 30.0,
        "est_setup_min": 2,
    },
    {
        "id": "qwen3.8-flash-next",
        "kind": "family",
        "name": "Qwen3.8-Flash-Next (125B-A6B + 51B PLE)",
        "short_name": "Flash-Next 125B",
        "badge": "125B-A6B · Deep Brain",
        "engines": ("gguf",),
        "default_engine": "gguf",
        "native_ctx": 262144,
        "n_layers": 48,
        "supports_lora": True,
        "supports_gpu_engram": False,
        "is_qwen4": False,
        "recommended_min_vram_gib": 15,
        "size_gb": 87.0,
        "est_setup_min": 4,
    },
    {
        "id": "deepseek-v4.1-flash",
        "kind": "family",
        "name": "DeepSeek-V4.1-Flash-1214 (GGUF · Engram SSD)",
        "short_name": "DeepSeek V4.1",
        "badge": "Engram SSD · 1M",
        "engines": ("gguf",),
        "default_engine": "gguf",
        "native_ctx": 1048576,
        "n_layers": 40,
        "supports_lora": False,
        "supports_gpu_engram": False,
        "is_qwen4": False,
        "recommended_min_vram_gib": 80,
        "size_gb": 233.0,
        "est_setup_min": 5,
    },
    # --- ToolsEnabled GPU Rentals Verified Release Tags ---
    {
        "id": "qwen4:35b-a3b",
        "kind": "rental",
        "name": "Qwen 4 35B-A3B",
        "short_name": "Qwen 4 35B",
        "badge": "Everyday Agents · 1M",
        "engines": ("ollama",),
        "default_engine": "ollama",
        "native_ctx": 1048576,
        "n_layers": 40,
        "is_qwen4": True,
        "weight_vram_gib": 24.0,
        "host_ram_gib": 18.0,
        "overhead_gib": 2.5,
        "base_kv_kib_f16": 25.0,  # Exact Qwen4: 20.0 KV + 5.0 QSA indexer
        "active_gb": 3.2,
        "quality_pct": 99.4,
        "quant_short": "Q4_K_M",
        "recommended_min_vram_gib": 24,
        "size_gb": 37.0,
        "disk_gib": 100,
        "est_setup_min": 2,
    },
    {
        "id": "qwen3.8-flash-next:125b-a6b-q4_K_M",
        "kind": "rental",
        "name": "Qwen 3.8 Flash-Next 125B",
        "short_name": "Flash-Next 125B",
        "badge": "Long Tasks · H200+",
        "engines": ("ollama",),
        "default_engine": "ollama",
        "native_ctx": 262144,
        "n_layers": 48,
        "is_qwen4": False,
        "weight_vram_gib": 72.0,
        "host_ram_gib": 56.0,
        "overhead_gib": 4.5,
        "base_kv_kib_f16": 40.0,
        "active_gb": 6.4,
        "quality_pct": 99.6,
        "quant_short": "Q4_K_M",
        "recommended_min_vram_gib": 141,
        "size_gb": 120.1,
        "disk_gib": 160,
        "est_setup_min": 4,
    },
    {
        "id": "qwen3.8:27b",
        "kind": "rental",
        "name": "Qwen 3.8 27B",
        "short_name": "Qwen 3.8 27B",
        "badge": "Dense 27B · Fast Pull",
        "engines": ("ollama",),
        "default_engine": "ollama",
        "native_ctx": 262144,
        "n_layers": 64,
        "is_qwen4": False,
        "weight_vram_gib": 17.5,
        "host_ram_gib": 8.0,
        "overhead_gib": 2.0,
        "base_kv_kib_f16": 64.0,  # Measured 2026-12-19 on RTX A6000: 32.6 GiB @ 262K
        "active_gb": 17.5,
        "quality_pct": 99.1,
        "quant_short": "Q4_K_M",
        "recommended_min_vram_gib": 24,
        "size_gb": 17.7,
        "disk_gib": 100,
        "est_setup_min": 1,
    },
    {
        "id": "Nanbeige/Nanbeige4.3-33B",
        "kind": "rental",
        "name": "Nanbeige 4.3 33B",
        "short_name": "Nanbeige 33B",
        "badge": "Terminal Tasks · BF16 vLLM",
        "engines": ("vllm",),
        "default_engine": "vllm",
        "native_ctx": 131072,
        "n_layers": 64,
        "is_qwen4": False,
        "weight_vram_gib": 62.0,
        "host_ram_gib": 16.0,
        "overhead_gib": 6.0,
        "base_kv_kib_f16": 160.0,
        "active_gb": 62.0,
        "quality_pct": 100.0,
        "quant_short": "BF16",
        "recommended_min_vram_gib": 141,
        "size_gb": 66.3,
        "disk_gib": 160,
        "est_setup_min": 3,
    },
    {
        "id": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ3_XXS",
        "kind": "rental",
        "name": "DeepSeek V4.1 Flash 1214 (3-bit)",
        "short_name": "DS V4.1 IQ3",
        "badge": "Agents & Code · B300",
        "engines": ("llamacpp",),
        "default_engine": "llamacpp",
        "native_ctx": 1048576,
        "n_layers": 40,
        "is_qwen4": False,
        "ds41_quant": "UD-IQ3_XXS",
        "weight_vram_gib": 217.4,
        "host_ram_gib": 158.0,
        "overhead_gib": 4.5,
        "base_kv_kib_f16": 36.0,
        "active_gb": 13.5,
        "quality_pct": 98.8,
        "quant_short": "UD-IQ3_XXS",
        "recommended_min_vram_gib": 270,
        "size_gb": 394.7,
        "disk_gib": 448,
        "est_setup_min": 9,
    },
    {
        "id": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ2_XXS",
        "kind": "rental",
        "name": "DeepSeek V4.1 Flash 1214 (2-bit)",
        "short_name": "DS V4.1 IQ2",
        "badge": "Agents & Code · 80G+/B200",
        "engines": ("llamacpp",),
        "default_engine": "llamacpp",
        "native_ctx": 1048576,
        "n_layers": 40,
        "is_qwen4": False,
        "ds41_quant": "UD-IQ2_XXS",
        "weight_vram_gib": 154.0,
        "host_ram_gib": 134.0,
        "overhead_gib": 4.5,
        "base_kv_kib_f16": 36.0,
        "active_gb": 10.2,
        "quality_pct": 96.8,
        "quant_short": "UD-IQ2_XXS",
        "recommended_min_vram_gib": 80,
        "size_gb": 300.5,
        "disk_gib": 352,
        "est_setup_min": 7,
    },
    {
        "id": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_M",
        "kind": "rental",
        "name": "DeepSeek V4.1 Flash 1214 (1-bit M)",
        "short_name": "DS V4.1 IQ1_M",
        "badge": "Agents & Code · 80G+/H200",
        "engines": ("llamacpp",),
        "default_engine": "llamacpp",
        "native_ctx": 1048576,
        "n_layers": 40,
        "is_qwen4": False,
        "ds41_quant": "UD-IQ1_M",
        "weight_vram_gib": 130.2,
        "host_ram_gib": 112.0,
        "overhead_gib": 4.5,
        "base_kv_kib_f16": 36.0,
        "active_gb": 8.6,
        "quality_pct": 95.6,
        "quant_short": "UD-IQ1_M",
        "recommended_min_vram_gib": 80,
        "size_gb": 250.4,
        "disk_gib": 288,
        "est_setup_min": 6,
    },
    {
        "id": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_S",
        "kind": "rental",
        "name": "DeepSeek V4.1 Flash 1214 (1-bit S)",
        "short_name": "DS V4.1 IQ1_S",
        "badge": "Compact 1-bit · 80G+/H200",
        "engines": ("llamacpp",),
        "default_engine": "llamacpp",
        "native_ctx": 1048576,
        "n_layers": 40,
        "is_qwen4": False,
        "ds41_quant": "UD-IQ1_S",
        "weight_vram_gib": 114.0,
        "host_ram_gib": 112.0,
        "overhead_gib": 4.5,
        "base_kv_kib_f16": 36.0,
        "active_gb": 7.6,
        "quality_pct": 93.4,
        "quant_short": "UD-IQ1_S",
        "recommended_min_vram_gib": 80,
        "size_gb": 233.0,
        "disk_gib": 288,
        "est_setup_min": 5,
    },
    {
        "id": "nvidia/GLM-5.3-Flash-NVFP4",
        "kind": "rental",
        "name": "GLM 5.3 Flash (NVFP4)",
        "short_name": "GLM 5.3 NVFP4",
        "badge": "Native FP4 · vLLM · B300",
        "engines": ("vllm",),
        "default_engine": "vllm",
        "native_ctx": 262144,
        "n_layers": 64,
        "is_qwen4": False,
        "weight_vram_gib": 190.4,
        "host_ram_gib": 24.0,
        "overhead_gib": 8.0,
        "base_kv_kib_f16": 64.0,  # default fp8 = 32 KiB/tok; f16 = 64 KiB/tok
        "default_kv_fp8": True,
        "active_gb": 14.5,
        "quality_pct": 99.5,
        "quant_short": "NVFP4",
        "recommended_min_vram_gib": 270,
        "size_gb": 204.5,
        "disk_gib": 288,
        "est_setup_min": 5,
    },
    {
        "id": "unsloth/GLM-5.3-Flash-GGUF:UD-IQ4_XS",
        "kind": "rental",
        "name": "GLM 5.3 Flash (4-bit GGUF)",
        "short_name": "GLM 5.3 IQ4",
        "badge": "Multimodal & Code · B200",
        "engines": ("llamacpp",),
        "default_engine": "llamacpp",
        "native_ctx": 262144,
        "n_layers": 64,
        "is_qwen4": False,
        "weight_vram_gib": 146.1,
        "host_ram_gib": 18.0,
        "overhead_gib": 4.5,
        "base_kv_kib_f16": 48.0,
        "active_gb": 11.8,
        "quality_pct": 99.0,
        "quant_short": "UD-IQ4_XS",
        "recommended_min_vram_gib": 180,
        "size_gb": 156.8,
        "disk_gib": 224,
        "est_setup_min": 4,
    },
)
MODEL_BY_ID: dict[str, dict[str, Any]] = {m["id"]: m for m in MODELS}
FAMILY_MODEL_IDS: tuple[str, ...] = tuple(m["id"] for m in MODELS if m["kind"] == "family")
RENTAL_MODEL_IDS: tuple[str, ...] = tuple(m["id"] for m in MODELS if m["kind"] == "rental")

MODEL_ALIASES: dict[str, str] = {
    "qwen4-35b": "qwen4-35b",
    "qwen-personal-1": "qwen4-35b",
    "qwen4-35b-community": "qwen4-35b",
    "qwen4-35b-base": "qwen4-35b-base",
    "qwen4-base": "qwen4-35b-base",
    "qwen3.8-flash-next": "qwen3.8-flash-next",
    "flash-next": "qwen3.8-flash-next",
    "deepseek-v4.1-flash": "deepseek-v4.1-flash",
    "deepseek-v4.1-flash-1214": "deepseek-v4.1-flash",
    "ds41": "deepseek-v4.1-flash",
}


def resolve_model(model_id: str) -> dict[str, Any] | None:
    raw = str(model_id or "").strip()
    if raw in MODEL_BY_ID:
        return MODEL_BY_ID[raw]
    low = raw.lower()
    if low in MODEL_ALIASES:
        return MODEL_BY_ID[MODEL_ALIASES[low]]
    for mid, m in MODEL_BY_ID.items():
        if mid.lower() == low:
            return m
    return None


# ---------------------------------------------------------------------------
# Core Exact Physics Primitives (matches colab_prefill.py identically)
# ---------------------------------------------------------------------------
def split_kv_type(kv_type: str) -> tuple[str, str]:
    s = str(kv_type or "f8_e4m3").strip().lower()
    if s in ("h_q4_0",):
        return "q4_0", "q4_0"
    if s == "fp16":
        return "f16", "f16"
    if "/" in s:
        tk, tv = (part.strip() for part in s.split("/", 1))
        tk = "f16" if tk == "fp16" else ("q4_0" if tk == "h_q4_0" else tk)
        tv = "f16" if tv == "fp16" else ("q4_0" if tv == "h_q4_0" else tv)
        if tk in QWEN4_KV_SIDE_KIB_PER_TOK and tv in QWEN4_KV_SIDE_KIB_PER_TOK:
            return tk, tv
    base = s if s in QWEN4_KV_SIDE_KIB_PER_TOK else "f8_e4m3"
    return base, base


def stock_llama_kv_type(kv_type: str) -> str:
    """Map KV dtype onto unmodified stock llama.cpp (f8_e4m3 -> q8_0)."""
    s = str(kv_type or "q8_0").strip().lower()
    if s in ("auto", "f8_e4m3", "fp8", "fp8_e4m3"):
        return "q8_0"
    if s == "h_q4_0":
        return "q4_0"
    if s == "fp16":
        return "f16"
    if "/" in s:
        tk, tv = (part.strip() for part in s.split("/", 1))
        tk = "q8_0" if tk in ("f8_e4m3", "fp8", "fp8_e4m3") else ("q4_0" if tk == "h_q4_0" else ("f16" if tk == "fp16" else tk))
        tv = "q8_0" if tv in ("f8_e4m3", "fp8", "fp8_e4m3") else ("q4_0" if tv == "h_q4_0" else ("f16" if tv == "fp16" else tv))
        if tk == tv:
            return tk if tk in ("f16", "q8_0", "q4_0") else "q8_0"
        combo = f"{tk}/{tv}"
        return combo if combo in STOCK_LLAMA_KV_TYPES else "q8_0/q4_0"
    return s if s in STOCK_LLAMA_KV_TYPES else "q8_0"


def normalize_tesolo_v3_kv(kv_type: str) -> str:
    s = str(kv_type or "h_q4_0").strip().lower()
    if s in ("h_q4_0", "q4_0", "q8_0/q4_0", "f8_e4m3", "fp8", "fp8_e4m3"):
        return "h_q4_0"
    if s in ("fp16", "f16"):
        return "fp16"
    return "q8_0"


def qwen4_kv_kib_per_tok(kv_type: str) -> float:
    tk, tv = split_kv_type(kv_type)
    return QWEN4_KV_SIDE_KIB_PER_TOK[tk] + QWEN4_KV_SIDE_KIB_PER_TOK[tv]


def qwen4_qsa_idx_kib_per_tok(kv_type: str, *, stock: bool = False) -> float:
    tk, _ = split_kv_type(kv_type)
    tbl = QWEN4_STOCK_IDX_KIB_PER_TOK if stock else QWEN4_IDX_KIB_PER_TOK
    return tbl[tk]


def qwen4_mtp_kv_kib_per_tok(draft_kv_type: str = "f16") -> float:
    return 0.1 * (qwen4_kv_kib_per_tok(draft_kv_type) + qwen4_qsa_idx_kib_per_tok(draft_kv_type))


def prefill_batches(card_id: str, ctx: int, slots: int) -> tuple[int, int]:
    tgt = str(card_id or "").strip().lower()
    slots_n = max(1, int(slots))
    ctx_n = max(1, int(ctx))
    large_gpu = tgt in ("a100", "h100", "g4", "rental-h100", "rental-rtx6000", "rental-h200", "rental-b200", "rental-b300") and slots_n <= 2
    batch, ubatch = (4096, 2048) if large_gpu else (2048, 512)
    while ubatch > 8 and ctx_n * ubatch > 262144 * 1024:
        ubatch //= 2
    if ctx_n > 262144 or ctx_n * ubatch > 262144 * 512:
        batch = min(batch, max(slots_n, 4 * ubatch))
    return batch, ubatch


def qwen4_tgt_n_seq(card_id: str, slots: int, *, vram_cap_gib: float = 0.0, include_mtp: bool = True) -> int:
    slots_n = max(1, int(slots))
    if not include_mtp or slots_n < 2:
        return slots_n
    tgt = str(card_id or "").strip().lower()
    extra = 2 if (tgt in ("a100-40", "a100", "g4", "h100") or vram_cap_gib >= 36.0) else 1
    return slots_n + extra


def qwen4_qsa_compute_gib(ctx: int, n_seq: int, ubatch: int) -> float:
    ctx_n = max(0, int(ctx))
    seq_n = max(1, int(n_seq))
    ub = max(8, int(ubatch))
    if ctx_n <= 0:
        return 0.0
    phase1 = (655.0 + 0.5 * ub) * ctx_n * seq_n
    phase2 = (143.0 + 1.5 * ub) * ctx_n * seq_n + 2.0 * ctx_n * ub
    return max(phase1, phase2) / (1024.0 ** 3)


def qwen4_draft_vram_gib(ctx: int, slots: int = 1, *, draft_kv_type: str = "f16", draft_ubatch: int = 64) -> float:
    ctx_n = max(0, int(ctx))
    slots_n = max(1, int(slots))
    if ctx_n <= 0:
        return 0.0
    kv_gib = (ctx_n * qwen4_mtp_kv_kib_per_tok(draft_kv_type)) / (1024.0 * 1024.0)
    compute_gib = qwen4_qsa_compute_gib(ctx_n, slots_n, draft_ubatch)
    return kv_gib + compute_gib


def long_context_workspace_gib(
    card_id: str,
    ctx: int,
    slots: int,
    *,
    vram_cap_gib: float = 0.0,
    include_mtp: bool = True,
    is_flash_next: bool = False,
) -> float:
    tgt = str(card_id or "").strip().lower()
    if tgt == "desktop":
        return 0.0
    if is_flash_next:
        if ctx <= 262144:
            return 0.0
        _, ubatch = prefill_batches(tgt, ctx, slots)
        graph_bytes = (ctx - 262144) * (2304 + 8 * ubatch)
        extended_bytes = max(0, ctx - 1048576) * 2048
        return (graph_bytes + extended_bytes) / (1024.0 ** 3)
    _, ubatch = prefill_batches(tgt, ctx, slots)
    n_seq_tgt = qwen4_tgt_n_seq(tgt, slots, vram_cap_gib=vram_cap_gib, include_mtp=include_mtp)
    return qwen4_qsa_compute_gib(ctx, n_seq_tgt, ubatch)


def offloaded_moe_layer_set(extra_ot: str = "", *, n_layers: int = 40) -> set[int]:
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


def make_tail_ot(offloaded_layers: int, n_layers: int = 40) -> str:
    n = max(0, min(n_layers, int(offloaded_layers)))
    if n <= 0:
        return ""
    start = n_layers - n
    return r"blk\.(" + "|".join(str(i) for i in range(start, n_layers)) + r")\.ffn_.*_exps=CPU"


def colab_dynamic_cache_ram_gib(
    card_id: str,
    ram_cap_gib: float,
    slots: int,
    *,
    is_flash_next: bool = False,
    ple_quant: str = "iq4_nl",
    base_ram_gib: float = 0.0,
) -> float:
    tgt = str(card_id or "").strip().lower()
    slots_n = max(1, int(slots))
    if tgt == "desktop":
        return 4.0 if slots_n > 1 else 0.0
    if is_flash_next and tgt in ("t4", "l4", "a100-40"):
        return 0.0
    big_card = tgt in ("a100", "h100", "g4", "rental-h100", "rental-rtx6000", "rental-h200", "rental-b200", "rental-b300")
    if not is_flash_next and not big_card and slots_n <= 1:
        return 0.0
    free_est = max(0.0, float(ram_cap_gib) - float(base_ram_gib) - 4.0)
    half_free = free_est * 0.50
    if is_flash_next:
        cap = 16.0 if ple_quant != "q8_0" else 8.0
        return round(min(cap, half_free), 2)
    cap = 80.0 if big_card else 16.0
    floor = 16.0 if (big_card and free_est >= 24.0) else (4.0 if slots_n > 1 and free_est >= 8.0 else 0.0)
    return round(max(floor, min(cap, half_free)), 2)


def tesolo_v3_memory_physics(
    card: dict[str, Any],
    ctx: int,
    slots: int,
    kv_type: str,
    *,
    include_loras: bool = True,
    gpu_hot_kv_mib: int | None = None,
) -> dict[str, Any]:
    """Exact VRAM / Host-RAM / cold-KV spill physics for TESolo v3 (quantized slab)."""
    tgt = str(card["id"]).strip().lower()
    vram_cap_gib = float(card["usable_vram_gib"])
    ram_cap_gib = float(card["ram_gib"])
    slots_n = max(1, min(TESOLO_V3_MAX_BATCH, int(slots)))
    ctx_n = max(1024, int(ctx))
    v3_kv = normalize_tesolo_v3_kv(kv_type)
    kv_kib = TESOLO_V3_KV_KIB_PER_TOK[v3_kv]
    total_kv_gib = (ctx_n * kv_kib) / (1024.0 * 1024.0)

    if tgt == "desktop" and vram_cap_gib <= 16.5:
        slab_gib = 14.16 if include_loras else 13.90
        gdn_per_slot = 0.025 if (slots_n >= 12 or include_loras) else 0.032
        deltanet_gib = round(gdn_per_slot * slots_n, 2)
        overhead_gib = (0.34 if slots_n >= 12 else 0.44) if include_loras else (0.50 if slots_n >= 12 else 0.62)
        fixed_vram_gib = slab_gib + deltanet_gib + overhead_gib
        default_hot_mib = 64 if (slots_n >= 12 or include_loras) else 96
        eff_hot_mib = min(default_hot_mib, int(gpu_hot_kv_mib)) if (gpu_hot_kv_mib and int(gpu_hot_kv_mib) > 0) else default_hot_mib
        hot_kv_gib = min(total_kv_gib, eff_hot_mib / 1024.0)
        burst_gib = 0.08
    else:
        slab_gib = 14.65 if include_loras else 14.38
        deltanet_gib = round(0.032 * slots_n, 2)
        overhead_gib = round(0.10 + 0.005 * min(slots_n, 32), 2)
        fixed_vram_gib = slab_gib + deltanet_gib + overhead_gib
        if gpu_hot_kv_mib and int(gpu_hot_kv_mib) > 0:
            hot_kv_gib = min(total_kv_gib, int(gpu_hot_kv_mib) / 1024.0)
        else:
            avail_for_kv = max(0.11, vram_cap_gib - fixed_vram_gib - 1.50)
            hot_kv_gib = min(total_kv_gib, avail_for_kv)
        burst_gib = 0.35

    cold_kv_gib = max(0.0, total_kv_gib - hot_kv_gib)
    hot_ratio = 1.0 if total_kv_gib <= 1e-6 else max(0.0, min(1.0, hot_kv_gib / total_kv_gib))
    spills_to_cpu = cold_kv_gib > 0.05
    steady_vram_gib = round(fixed_vram_gib + hot_kv_gib, 2)
    max_vram_gib = round(steady_vram_gib + burst_gib, 2)

    ple_ram_gib = 11.0
    prefix_cache_gib = 1.0 if (tgt == "desktop" and ram_cap_gib <= 36.0) else round(
        min(48.0, max(2.0, (ram_cap_gib - 18.0 - cold_kv_gib) * 0.35)), 1
    )
    host_ram_gib = round(2.8 + ple_ram_gib + cold_kv_gib + prefix_cache_gib, 1)

    return {
        "kv_type": v3_kv,
        "slab_gib": round(slab_gib, 2),
        "deltanet_gib": deltanet_gib,
        "overhead_gib": overhead_gib,
        "burst_gib": burst_gib,
        "total_kv_gib": round(total_kv_gib, 2),
        "gpu_hot_kv_gib": round(hot_kv_gib, 2),
        "gpu_hot_kv_mib": int(round(hot_kv_gib * 1024.0)),
        "cold_kv_gib": round(cold_kv_gib, 2),
        "hot_ratio": round(hot_ratio, 3),
        "spills_to_cpu": spills_to_cpu,
        "steady_vram_gib": steady_vram_gib,
        "max_vram_gib": max_vram_gib,
        "ple_ram_gib": ple_ram_gib,
        "prefix_cache_gib": prefix_cache_gib,
        "host_ram_gib": host_ram_gib,
        "arch_supported": bool(card.get("tesolo_v3_supported", False)),
    }


def resolve_ram_kv_cache_gib(
    cfg: dict[str, Any],
    ram_cap_gib: float,
    *,
    default_gib: float = 4.0,
) -> tuple[float, int | None]:
    """Resolve host RAM KV cache size in GiB.

    Returns (effective_gib, explicit_gib_or_None).
    - Auto (None / 'auto' / -1): min(default_gib, max(1.0, ram_cap_gib * 0.20))
    - Explicit (0 or positive GiB, or ram_kv_cache_mib): user's exact GiB (0 disables).
    """
    raw_gib = cfg.get("ram_kv_cache_gib", cfg.get("ramKvCacheGib"))
    raw_mib = cfg.get("ram_kv_cache_mib", cfg.get("ramKvCacheMib"))
    if raw_gib is not None and not isinstance(raw_gib, bool):
        if isinstance(raw_gib, str):
            s = raw_gib.strip().lower()
            if s in ("", "auto"):
                raw_gib = None
            elif s in ("off", "none"):
                return 0.0, 0
            else:
                try:
                    val = float(s.rstrip("gib").strip())
                except ValueError:
                    raw_gib = None
                else:
                    if val >= 0:
                        return round(val, 2), int(round(val))
                    raw_gib = None
        elif isinstance(raw_gib, (int, float)):
            if float(raw_gib) >= 0:
                val = float(raw_gib)
                return round(val, 2), int(round(val))
            raw_gib = None
    if raw_mib is not None and not isinstance(raw_mib, bool):
        try:
            mib = float(raw_mib)
        except (TypeError, ValueError):
            mib = -1.0
        if mib >= 0:
            val = mib / 1024.0
            return round(val, 2), int(round(val))
    auto_gib = round(min(float(default_gib), max(1.0, float(ram_cap_gib) * 0.20)), 2)
    return auto_gib, None




def _moe_offload_plan_ds41(quant_id: str, vram_cap: float, vram_kv: float, vram_ovh: float, engram: str = "auto") -> dict[str, Any] | None:
    q = DEEPSEEK41_QUANTS.get(quant_id)
    if not q or engram == "gpu":
        return None
    vram_f = float(vram_cap)
    if vram_f < 78.0 or vram_f >= float(q["full_gpu_thresh_gib"]):
        return None
    dense_gib = float(q["dense_gib"])
    moe_gib = float(q["moe_gib"])
    n_layers = 40
    safety = max(8.5, vram_f * 0.09)
    rem_base = vram_f - safety - (dense_gib + vram_kv + vram_ovh)
    cache_mib = 4096 if rem_base >= 12.0 else (2048 if rem_base >= 6.0 else 0)
    avail_moe = rem_base - (cache_mib / 1024.0)
    layer_budget = (moe_gib / n_layers) * 1.05
    gpu_layers = max(0, min(n_layers - 1, int(avail_moe // layer_budget))) if avail_moe > 0 else 0
    n_cpu_moe = n_layers - gpu_layers
    gpu_moe_gib = (gpu_layers / n_layers) * moe_gib
    cpu_moe_gib = moe_gib - gpu_moe_gib
    vram_weights = round(dense_gib + gpu_moe_gib + (cache_mib / 1024.0), 2)
    ram_used = round(cpu_moe_gib + float(q["engram_hot_ram_gib"]) + 12.0, 1)
    return {
        "n_cpu_moe": n_cpu_moe,
        "gpu_layers": gpu_layers,
        "n_layers": n_layers,
        "moe_cache_mib": cache_mib,
        "vram_weights": vram_weights,
        "ram_used": ram_used,
        "cpu_moe_gib": round(cpu_moe_gib, 2),
    }


def estimate_stock_llama_throughput(
    card_id: str,
    bw_gbs: float,
    active_gb: float,
    *,
    engram: str,
    offloaded_layers: int,
    use_mtp: bool,
    active_streams: int,
    inst_slots: int,
    is_flash_next: bool = False,
    is_deepseek41: bool = False,
    moe_cache_mib: int = 0,
) -> dict[str, Any]:
    """Empirically calibrated solo and multi-slot aggregate tok/s for Stock llama.cpp."""
    tgt = str(card_id or "").strip().lower()
    streams = max(1, int(active_streams))
    inst_n = max(1, int(inst_slots))

    if is_deepseek41:
        cpu_frac = (offloaded_layers / 40.0) * (0.65 if moe_cache_mib >= 2048 or offloaded_layers > 0 else 1.0)
        gpu_act = float(active_gb) * (1.0 - cpu_frac * 0.90)
        cpu_act = float(active_gb) * (cpu_frac * 0.90)
        mem_ms = (gpu_act * 1000.0) / max(400.0, float(bw_gbs)) + (cpu_act * 1000.0) / 160.0 + 6.5
        base_solo = max(12.0, min(95.0, 1000.0 / (3.0 + mem_ms)))
        solo_mtp = 1.0
    elif is_flash_next:
        eff_active = float(active_gb) + 1.50
        arch_eff = {
            "desktop": 0.34, "t4": 0.22, "l4": 0.26, "vast-l4": 0.26, "a100-40": 0.20,
            "a100": 0.20, "g4": 0.30, "h100": 0.30, "rental-h100": 0.30,
            "rental-rtx6000": 0.30, "rental-h200": 0.31, "rental-b200": 0.32, "rental-b300": 0.32,
        }.get(tgt, 0.27)
        engram_pen = 0.82
        ot_mult = 1.0 / (1.0 + 0.125 * offloaded_layers) if offloaded_layers > 0 else 1.0
        base_solo = max(5.0 if offloaded_layers > 0 else 15.0, (float(bw_gbs) / eff_active) * arch_eff * engram_pen * ot_mult)
        solo_mtp = ({
            "desktop": 1.30, "t4": 1.25, "l4": 1.30, "a100-40": 1.35, "a100": 1.38,
            "g4": 1.40, "h100": 1.45, "rental-h100": 1.45, "rental-h200": 1.48,
        }.get(tgt, 1.35)) if use_mtp else 1.0
    else:
        eff_active = float(active_gb) + 0.85
        arch_eff = {
            "desktop": 0.44, "t4": 0.27, "l4": 0.31, "vast-l4": 0.31, "a100-40": 0.22,
            "a100": 0.22, "g4": 0.33, "h100": 0.33, "rental-h100": 0.33,
            "rental-rtx6000": 0.33, "rental-l40s": 0.31, "vast-rtx4090": 0.33,
            "vast-rtx5090": 0.36, "rental-h200": 0.33, "rental-b200": 0.34, "rental-b300": 0.34,
        }.get(tgt, 0.29)
        engram_pen = 0.86 if engram == "cpu" else 1.0
        ot_mult = 1.0 / (1.0 + 0.125 * offloaded_layers) if offloaded_layers > 0 else 1.0
        base_solo = max(14.0, (float(bw_gbs) / eff_active) * arch_eff * engram_pen * ot_mult)
        solo_mtp = ({
            "desktop": 1.42, "t4": 1.28, "l4": 1.36, "a100-40": 1.44, "a100": 1.44,
            "g4": 1.48, "h100": 1.52, "rental-h100": 1.52, "rental-h200": 1.52,
        }.get(tgt, 1.40)) if use_mtp else 1.0

    raw_solo = base_solo * solo_mtp
    # Per-layer kernel-launch & MoE dispatch latency floor (~1.6 ms/tok -> realistic ~550-600 tok/s solo cap on B200/B300)
    solo_cap = 580.0 if not is_flash_next else 420.0
    solo_tps = max(5, int(round(raw_solo / math.sqrt(1.0 + (raw_solo / solo_cap) ** 2))))
    eff_base_solo = solo_tps / max(1.0, solo_mtp)

    def _agg_for_n(n: int) -> int:
        if n <= 1:
            return solo_tps
        if engram == "cpu" or is_flash_next or is_deepseek41:
            climb = 1.0 + 0.42 * (1.0 - (0.72 ** (n - 1)))
            contention_pen = 1.0 if n <= 8 else max(0.84, 1.0 - 0.018 * (n - 8))
            base_mult = climb * contention_pen
        else:
            climb = 1.0 + 1.55 * (1.0 - (0.70 ** (n - 1)))
            contention_pen = 1.0 if n <= 8 else max(0.78, 1.0 - 0.024 * (n - 8))
            base_mult = climb * contention_pen
        conc_mtp = (1.0 + (solo_mtp - 1.0) * max(0.18, 1.0 / (1.0 + 0.28 * (n - 1)))) if solo_mtp > 1.0 else 1.0
        return max(5, int(round(eff_base_solo * base_mult * conc_mtp)))

    agg_tps = _agg_for_n(streams)
    peak_agg_tps = max(_agg_for_n(k) for k in range(1, min(streams, 9) + 1))
    per_agent_tps = max(3, int(round(agg_tps / streams)))
    agg_inst_tps = _agg_for_n(inst_n)
    concurrent_inst_tps = max(3, int(round(agg_inst_tps / inst_n)))
    return {
        "solo_tps": solo_tps,
        "agg_tps": agg_tps,
        "peak_agg_tps": peak_agg_tps,
        "per_agent_tps": per_agent_tps,
        "concurrent_inst_tps": concurrent_inst_tps,
        "agg_drops_from_peak": bool(streams > 8 and agg_tps < peak_agg_tps),
    }


def estimate_tesolo_v3_throughput(
    card_id: str,
    bw_gbs: float,
    *,
    active_streams: int,
    inst_slots: int,
    hot_ratio: float,
) -> dict[str, Any]:
    """Empirically calibrated solo & multi-slot tok/s for TESolo v3 (quantized)."""
    tgt = str(card_id or "").strip().lower()
    requested = max(1, int(active_streams))
    # Only TESOLO_V3_MAX_BATCH sequences decode at once; the rest wait their turn.
    streams = min(requested, TESOLO_V3_MAX_BATCH)
    inst_n = max(1, min(TESOLO_V3_MAX_BATCH, int(inst_slots)))
    bw_scale = {
        "desktop": 1.00,
        "l4": 0.58,
        "vast-l4": 0.58,
        "g4": 2.55,
        "rental-rtx6000": 2.55,
        "vast-rtx4090": 1.65,
        "local-24g": 1.65,
        "vast-rtx5090": 2.55,
        "local-32g": 2.55,
        "rental-l40s": 1.45,
        "local-48g": 1.45,
    }.get(tgt, max(0.45, min(2.60, float(bw_gbs) / 448.0 * 0.70)))

    def _gpu_hot_agg(n: int) -> float:
        if n <= 1:
            return 135.0 * bw_scale
        if n <= 4:
            return (135.0 + (380.0 - 135.0) * ((n - 1) / 3.0)) * bw_scale
        if n <= 8:
            return (380.0 + (620.0 - 380.0) * ((n - 4) / 4.0)) * bw_scale
        if n <= 16:
            return (620.0 + (830.0 - 620.0) * ((n - 8) / 8.0)) * bw_scale
        return (830.0 + 20.0 * min(n - 16, 16)) * bw_scale

    if hot_ratio >= 0.85:
        solo_mult = 1.0
        spill_mult = 1.0
    elif tgt == "desktop":
        solo_mult = 1.0
        spill_mult = 0.72 + 0.28 * (max(0.0, hot_ratio) / 0.85)
    elif hot_ratio >= 0.35:
        solo_mult = 0.85 + 0.15 * ((hot_ratio - 0.35) / 0.50)
        spill_mult = 0.72 + 0.28 * ((hot_ratio - 0.35) / 0.50)
    else:
        solo_mult = 0.85
        spill_mult = 0.72

    solo_tps = max(10, int(round(_gpu_hot_agg(1) * solo_mult)))
    agg_tps = max(10, int(round(_gpu_hot_agg(streams) * (solo_mult if streams == 1 else spill_mult))))
    per_agent_tps = max(5, int(round(agg_tps / streams)))
    agg_inst_tps = max(10, int(round(_gpu_hot_agg(inst_n) * (solo_mult if inst_n == 1 else spill_mult))))
    concurrent_inst_tps = max(5, int(round(agg_inst_tps / inst_n)))
    return {
        "solo_tps": solo_tps,
        "agg_tps": agg_tps,
        "peak_agg_tps": agg_tps,
        "per_agent_tps": per_agent_tps,
        "concurrent_inst_tps": concurrent_inst_tps,
        "spills_to_cpu": hot_ratio < 0.85,
        "agg_drops_from_peak": False,
        "active_cap": TESOLO_V3_MAX_BATCH,
        "queued_streams": max(0, requested - streams),
    }


def _estimate_desktop_qwen4_vram(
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
) -> dict[str, float]:
    eff_ctx = min(int(ctx), 118784) if (quant == "UD-IQ2_XS" and kv_type == "f8_e4m3" and not str(extra_ot or "").strip()) else int(ctx)
    slots_n = max(1, int(slots))
    q = QWEN4_QUANTS[quant]
    layout = DESKTOP_QWEN4_GGUF_MIB.get(quant)
    if layout is not None:
        off_set = offloaded_moe_layer_set(extra_ot, n_layers=40)
        off_mib = sum(float(layout["experts"][i]) for i in off_set)
        core_vram_mib = max(0.0, float(layout["total"]) - float(layout["token_embd"]) - off_mib)
    else:
        off_n = len(offloaded_moe_layer_set(extra_ot, n_layers=40))
        tail_mult = 1.12 if quant.startswith("UD-") else 0.90
        off_mib = float(q["core_gib"]) * 1024.0 * (off_n / 40.0) * tail_mult if off_n > 0 else 0.0
        core_vram_mib = max(0.0, float(q["core_gib"]) * 1024.0 - off_mib)

    engram_vram_mib = float(q["engram_gib"]) * 1024.0 if str(engram) == "gpu" else 0.0
    kv_mib = (eff_ctx * qwen4_kv_kib_per_tok(kv_type)) / 1024.0
    eff_idx_kv = str(idx_kv_type).strip().lower() if idx_kv_type else kv_type
    qsa_idx_mib = (eff_ctx * qwen4_qsa_idx_kib_per_tok(eff_idx_kv)) / 1024.0
    mtp_kv_mib = (eff_ctx * qwen4_mtp_kv_kib_per_tok(mtp_kv_type)) / 1024.0 if include_mtp else 0.0

    ub = max(64, int(ubatch or 512))
    b_val = max(64, int(batch or 2048))
    if ub <= 128:
        compute_per_tok_mib, ub_adj_mib = 0.00400, 28.0
    elif ub <= 256:
        compute_per_tok_mib, ub_adj_mib = 0.00520, 32.0
    else:
        compute_per_tok_mib, ub_adj_mib = DESKTOP_QWEN4_COMPUTE_PER_TOK_MIB, 0.0

    b_save_mib = 56.0 if b_val <= 256 else 0.0
    tight_save_mib = 45.0 if (tight_rs and slots_n == 2) else 0.0
    deltanet_mib = slots_n * 61.44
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
    return {
        "effective_pool": float(eff_ctx),
        "weights_gib": round((core_vram_mib + engram_vram_mib) / 1024.0, 2),
        "offload_ram_gib": round(off_mib / 1024.0, 2),
        "kv_gib": round(kv_mib / 1024.0, 2),
        "qsa_indexer_gib": round(qsa_idx_mib / 1024.0, 2),
        "mtp_vram_gib": round(mtp_kv_mib / 1024.0, 2),
        "deltanet_gib": round(deltanet_mib / 1024.0, 2),
        "overhead_gib": round(overhead_mib / 1024.0, 2),
        "peak_burst_gib": round(peak_burst_mib / 1024.0, 2),
        "steady_vram_gib": round(steady_mib / 1024.0, 2),
        "max_vram_gib": round(max_mib / 1024.0, 2),
    }


def _fmt_tok(n: int) -> str:
    n_i = int(n)
    if n_i >= 1048576 and n_i % 524288 == 0:
        return f"{n_i / 1048576:g}M"
    if n_i >= 1024 and n_i % 1024 == 0:
        return f"{n_i // 1024}K"
    return str(n_i)


# ---------------------------------------------------------------------------
# Single-Source-of-Truth Physics & Warnings Evaluator
# ---------------------------------------------------------------------------
def evaluate_config(
    card: str | dict[str, Any],
    model: str,
    settings: dict[str, Any] | None = None,
    *,
    vram_gb: float | None = None,
    ram_gb: float | None = None,
    bw_gbs: float | None = None,
    gpu_label: str = "",
    vendor: str = "",
    minutes_val: int | None = None,
    tier: str = "on_demand",
    evict_30d_pct: float = -1.0,
    file_bytes: int | None = None,
    missing_files: list[str] | tuple[str, ...] | None = None,
    preset_id: str | None = None,
    _skip_teq_advisory: bool = False,
) -> dict[str, Any]:
    """Evaluate exact VRAM (steady+burst), Host RAM, QSA indexer, throughput & accurate warnings.

    Zero unauthorized hard blockers (policy/D5): `hard_block` is ONLY True when `missing_files`
    preflight fails. All memory/context/engine risks return transparent warnings + override word.
    """
    c = dict(card) if isinstance(card, dict) else resolve_card(
        card, gpu_label=gpu_label, vram_gb=vram_gb, ram_gb=ram_gb, bw_gbs=bw_gbs, vendor=vendor
    )
    if isinstance(card, dict):
        if vram_gb is not None and float(vram_gb) > 0:
            c = resolve_card(c.get("id"), gpu_label=gpu_label or c.get("name", ""), vram_gb=vram_gb,
                             ram_gb=ram_gb or c.get("ram_gib"), bw_gbs=bw_gbs or c.get("bw_gbs"), vendor=vendor or c.get("vendor", ""))
        elif ram_gb is not None and float(ram_gb) > 0:
            c["ram_gib"] = round(float(ram_gb), 1)

    m = resolve_model(model)
    cfg = dict(settings or {})
    card_id = str(c["id"]).lower()
    vram_cap = float(c["usable_vram_gib"])
    ram_cap = float(c["ram_gib"])
    bw = float(c["bw_gbs"])
    is_cloud = bool(c.get("is_cloud", True))

    # Resolve normalized settings
    inst_slots = max(1, int(cfg.get("instance_slots") or cfg.get("instanceSlots") or 1))
    subagents = max(0, int(cfg.get("subagents") or 0))
    depth_raw = str(cfg.get("depth") or "1").strip()
    depth_int = int(depth_raw) if depth_raw.isdigit() else 1
    ctx = max(1024, int(cfg.get("ctx") or cfg.get("context") or 65536))
    per_inst_ctx = int(cfg.get("per_instance_ctx") or cfg.get("perInstanceCtx") or ctx)
    kv_pool = int(cfg.get("kv_pool") or cfg.get("kvPool") or 0)
    slots = max(1, int(cfg.get("slots") or max(inst_slots, inst_slots * (1 + subagents))))
    output_limit = max(1, int(cfg.get("output_limit") or cfg.get("outputLimit") or min(DEFAULT_OUTPUT_LIMIT, max(1024, ctx // 4))))
    idle_raw = cfg.get("idle_timeout", cfg.get("idleTimeout"))
    idle_timeout = int(idle_raw) if idle_raw is not None else int(c.get("default_idle_min", DEFAULT_CLOUD_IDLE_TIMEOUT_MIN if is_cloud else 0))
    _def_per_ctx, _def_p_comp, _def_c_comp, _ = _budget_compaction(max(ctx, kv_pool), inst_slots, subagents, output_limit)
    parent_comp = int(cfg.get("parent_comp") or cfg.get("parentComp") or _def_p_comp)
    child_comp = 0 if subagents == 0 else int(cfg.get("child_comp") or cfg.get("childComp") or _def_c_comp)
    extra_ot = str(cfg.get("extra_ot") or cfg.get("extraOt") or "")
    engram_raw = str(cfg.get("engram") or "auto").strip().lower()
    use_mtp = bool(cfg.get("use_mtp", cfg.get("useMtp", True)))
    spawn_depth = int(cfg.get("spawn_depth") or cfg.get("spawnDepth") or (0 if subagents == 0 else (2 if subagents >= 4 else 1)))
    ple_quant = ""
    eff_mmap_ple = False

    if m is None:
        # Personal / Local custom GGUF file
        engine = str(cfg.get("inference_engine") or cfg.get("engine") or "ollama").strip().lower()
        w_gib = round(float(file_bytes) / (1024.0 ** 3), 2) if (file_bytes and int(file_bytes) > 0) else 0.0
        known = w_gib > 0.0
        kv_type = str(cfg.get("kv_type") or cfg.get("kvType") or "auto").strip().lower()
        kv_kib = 96.0 * KV_SCALE.get(kv_type, 1.0)
        eff_pool = max(ctx, kv_pool) if (engine == "llamacpp" and kv_pool > 0) else (ctx if engine == "llamacpp" else max(slots * ctx, kv_pool))
        kv_gib = round((eff_pool * kv_kib) / (1024.0 * 1024.0), 2) if known else 0.0
        ovh_gib = round(3.0 + 0.35 * max(0, slots - 1), 2) if known else 0.0
        steady_vram = round(w_gib + kv_gib + ovh_gib, 2)
        burst_vram = 0.25 if known else 0.0
        peak_vram = round(steady_vram + burst_vram, 2)
        host_ram = round(12.0 if known else 0.0, 1)
        active_gb = max(2.0, w_gib) if known else 8.0
        base_q = 98.0
        quant_lbl = "GGUF [file]"
        size_gb = round(float(file_bytes) / 1e9, 1) if known else 0.0
        setup_min = max(1, int(size_gb / 25.0) + 1) if known else 1
        native_ctx = 131072
        eff_engram = "cpu"
        offloaded = 0
        total_layers = 40
        qsa_idx_gib = 0.0
        mtp_vram_gib = 0.0
        deltanet_gib = 0.0
        cache_ram_gib = 0.0
        v3_phys = None
        offload_ds41 = None
        vram_min_boot = round(w_gib + (ctx * kv_kib) / (1024.0 * 1024.0) + ovh_gib, 2) if known else 0.0
        is_qwen4 = False
        is_fn = False
        is_ds41 = False
        swa_ring_gib = 0.0
        ple_qual_delta = 0.0
    elif m["kind"] == "family":
        known = True
        mid = m["id"]
        is_qwen4 = bool(m["is_qwen4"])
        is_fn = mid == "qwen3.8-flash-next"
        is_ds41 = mid == "deepseek-v4.1-flash"
        swa_ring_gib = 0.0
        native_ctx = int(m["native_ctx"])
        total_layers = int(m["n_layers"])
        raw_eng = str(cfg.get("inference_engine") or cfg.get("engine") or "").strip().lower()
        if raw_eng in ("llama.cpp", "llama-cpp"):
            raw_eng = "gguf"
        elif raw_eng == "v3":
            raw_eng = "tesolo-v3"
        elif raw_eng in ("llamacpp",):
            raw_eng = "llamacpp"
        if raw_eng in ("gguf", "llamacpp", "ollama", "vllm"):
            engine = raw_eng
        else:
            engine = m["default_engine"]
        is_v3 = engine == "tesolo-v3"
        raw_kv = str(cfg.get("kv_type") or cfg.get("kvType") or ("h_q4_0" if is_v3 else "q8_0")).strip().lower()
        kv_type = normalize_tesolo_v3_kv(raw_kv) if is_v3 else (stock_llama_kv_type(raw_kv) if engine == "gguf" else raw_kv)
        if engine in ("ollama", "vllm"):
            eff_pool = max(slots * ctx, kv_pool) if kv_pool > 0 else slots * ctx
        else:
            eff_pool = max(ctx, kv_pool) if kv_pool > 0 else ctx

        q_tbl = DEEPSEEK41_QUANTS if is_ds41 else (FLASH_NEXT_QUANTS if is_fn else QWEN4_QUANTS)
        default_q = "UD-IQ1_S" if is_ds41 else ("UD-IQ4_XS" if is_fn else "UD-IQ4_XS")
        quant_lbl = str(cfg.get("quant") or default_q)
        if quant_lbl not in q_tbl:
            quant_lbl = default_q
        q = q_tbl[quant_lbl]
        active_gb = float(q["active_gb"])
        base_q = float(q["quality_pct"])
        size_gb = round(float(q["core_gib"]) + float(q["engram_gib"]), 1)
        setup_min = max(1, int(size_gb / 30.0) + 1)
        ple_quant = str(cfg.get("ple_quant") or cfg.get("pleQuant") or ("iq4_nl" if is_fn else "")).strip().lower()
        if is_fn and ple_quant not in FLASH_NEXT_PLE_QUANTS:
            ple_quant = "iq4_nl"
        ple_info = FLASH_NEXT_PLE_QUANTS[ple_quant] if is_fn else None
        ple_qual_delta = float(ple_info["quality_delta"]) if ple_info else 0.0
        eff_engram = "cpu" if (is_fn or is_ds41 or is_v3) else ("gpu" if engram_raw == "gpu" else "cpu")
        offloaded = 0 if (is_v3 or engine in ("ollama", "vllm")) else len(offloaded_moe_layer_set(extra_ot, n_layers=total_layers))
        v3_phys = None
        offload_ds41 = None
        cache_ram_gib = 0.0

        if engine in ("ollama", "vllm"):
            engram_vram = float(q["engram_gib"]) if (eff_engram == "gpu" and is_qwen4) else 0.0
            engram_ram = 0.0 if engram_vram > 0 else float(ple_info["ram_gib"] if ple_info else q["engram_gib"])
            w_gib = round(float(q["core_gib"]) + engram_vram, 2)
            if is_qwen4:
                eff_kv_key = "f16" if kv_type == "auto" else kv_type
                kv_gib = round((eff_pool * qwen4_kv_kib_per_tok(eff_kv_key)) / (1024.0 * 1024.0), 2)
                qsa_idx_gib = round((eff_pool * qwen4_qsa_idx_kib_per_tok(eff_kv_key)) / (1024.0 * 1024.0), 2)
                single_kv_gib = round((ctx * (qwen4_kv_kib_per_tok(eff_kv_key) + qwen4_qsa_idx_kib_per_tok(eff_kv_key))) / (1024.0 * 1024.0), 2)
            elif is_fn:
                kv_kib = FLASH_NEXT_KV_KIB_PER_TOK.get(kv_type, FLASH_NEXT_KV_KIB_PER_TOK["q8_0"])
                kv_gib = round((eff_pool * kv_kib) / (1024.0 * 1024.0), 2)
                qsa_idx_gib = round(0.75 * (eff_pool / 262144.0), 2)
                single_kv_gib = round((ctx * kv_kib) / (1024.0 * 1024.0) + 0.75 * (ctx / 262144.0), 2)
            else:
                kv_kib = DEEPSEEK41_KV_KIB_PER_TOK.get(kv_type, DEEPSEEK41_KV_KIB_PER_TOK["q8_0"])
                kv_gib = round((eff_pool * kv_kib) / (1024.0 * 1024.0), 2)
                qsa_idx_gib = 0.0
                single_kv_gib = round((ctx * kv_kib) / (1024.0 * 1024.0), 2)
            mtp_vram_gib = 0.0
            deltanet_gib = 0.0
            ovh_base = 4.5 if engine == "vllm" else 2.5
            ovh_gib = round(ovh_base + 0.35 * max(0, slots - 1), 2)
            burst_vram = 0.35 if engine == "vllm" else 0.25
            steady_vram = round(w_gib + kv_gib + qsa_idx_gib + ovh_gib, 2)
            peak_vram = round(steady_vram + burst_vram, 2)
            vram_min_boot = round(w_gib + single_kv_gib + ovh_gib, 2)
            host_ram = round(2.8 + (16.0 if is_ds41 else engram_ram) + 0.08 * slots, 1)
            use_mtp = False
        elif is_v3:
            _raw_hot = cfg.get("gpu_hot_kv_mib", cfg.get("v2_gpu_hot_kv_mib"))
            _hot_ov = int(_raw_hot) if (_raw_hot is not None and str(_raw_hot).strip().isdigit()) else None
            v3_phys = tesolo_v3_memory_physics(
                c, eff_pool, slots, kv_type,
                include_loras=(mid == "qwen4-35b"),
                gpu_hot_kv_mib=_hot_ov,
            )
            w_gib = v3_phys["slab_gib"]
            kv_gib = v3_phys["gpu_hot_kv_gib"]
            qsa_idx_gib = 0.0
            mtp_vram_gib = 0.0
            deltanet_gib = v3_phys["deltanet_gib"]
            ovh_gib = v3_phys["overhead_gib"]
            burst_vram = v3_phys["burst_gib"]
            steady_vram = v3_phys["steady_vram_gib"]
            peak_vram = v3_phys["max_vram_gib"]
            host_ram = v3_phys["host_ram_gib"]
            vram_min_boot = steady_vram
        elif is_ds41:
            kv_kib = DEEPSEEK41_KV_KIB_PER_TOK.get(kv_type, DEEPSEEK41_KV_KIB_PER_TOK["q8_0"])
            kv_gib = round((eff_pool * kv_kib) / (1024.0 * 1024.0), 2)
            ovh_gib = round(3.2 + 0.35 * max(0, slots - 1), 2)
            if offloaded == 0:
                offload_ds41 = _moe_offload_plan_ds41(quant_lbl, vram_cap, kv_gib, ovh_gib, eff_engram)
            if offload_ds41:
                offloaded = int(offload_ds41["n_cpu_moe"])
                w_gib = float(offload_ds41["vram_weights"])
                host_ram = float(offload_ds41["ram_used"])
            else:
                gpu_moe = float(q["moe_gib"]) * (max(0, 40 - offloaded) / 40.0)
                w_gib = round(float(q["dense_gib"]) + gpu_moe + (2.0 if offloaded > 0 else 0.0), 2)
                off_ram = round(float(q["moe_gib"]) * (offloaded / 40.0), 2)
                host_ram = round(2.8 + 16.0 + off_ram + 0.12 * slots, 1)
            qsa_idx_gib = 0.0
            mtp_vram_gib = 0.0
            deltanet_gib = 0.0
            burst_vram = 0.25
            steady_vram = round(w_gib + kv_gib + ovh_gib, 2)
            peak_vram = round(steady_vram + burst_vram, 2)
            vram_min_boot = steady_vram
        elif is_fn:
            eff_use_mtp = bool(cfg.get("use_mtp", cfg.get("useMtp", card_id not in ("desktop", "t4", "l4", "vast-l4", "a100-40"))))
            eff_mmap_ple = bool(cfg.get("mmap_ple", cfg.get("mmapPle", card_id in ("desktop", "t4", "l4", "vast-l4") or ram_cap < 48.0)))
            off_ram = round(float(q["core_gib"]) * (offloaded / 48.0) * 0.91, 2) if offloaded > 0 else 0.0
            w_gib = round(max(0.5, float(q["core_gib"]) - off_ram), 2)
            kv_kib = FLASH_NEXT_KV_KIB_PER_TOK.get(kv_type, FLASH_NEXT_KV_KIB_PER_TOK["q8_0"])
            kv_gib = round((eff_pool * kv_kib) / (1024.0 * 1024.0), 2)
            qsa_idx_gib = round(0.75 * (eff_pool / 262144.0), 2)
            mtp_vram_gib = 2.60 if eff_use_mtp else 0.0
            deltanet_gib = round(slots * 0.12, 2)
            ws_gib = long_context_workspace_gib(card_id, eff_pool, slots, vram_cap_gib=vram_cap, is_flash_next=True)
            ovh_base = 1.10 if card_id in ("desktop", "t4", "l4", "vast-l4") else 1.40
            ovh_gib = round(ovh_base + 0.04 * min(slots, 32) + ws_gib, 2)
            burst_vram = 0.25 if slots <= 8 else 0.45
            steady_vram = round(w_gib + kv_gib + qsa_idx_gib + mtp_vram_gib + deltanet_gib + ovh_gib, 2)
            peak_vram = round(steady_vram + burst_vram, 2)
            ple_res = 0.50 if eff_mmap_ple else float(ple_info["ram_gib"])
            base_ram = ple_res + off_ram + 0.10 * slots
            cache_ram_gib = colab_dynamic_cache_ram_gib(card_id, ram_cap, slots, is_flash_next=True, ple_quant=ple_quant, base_ram_gib=base_ram + 2.8)
            host_ram = round(2.8 + base_ram + cache_ram_gib, 1)
            vram_min_boot = steady_vram
            use_mtp = eff_use_mtp
        elif card_id == "desktop" and vram_cap <= 16.5:
            db = _estimate_desktop_qwen4_vram(
                quant_lbl, eff_engram, eff_pool, slots, kv_type,
                extra_ot=extra_ot,
                idx_kv_type=cfg.get("idx_kv_type"),
                mtp_kv_type=str(cfg.get("mtp_kv_type") or DESKTOP_DEFAULT_MTP_KV_TYPE),
                batch=int(cfg.get("batch") or 2048),
                ubatch=int(cfg.get("ubatch") or 512),
                tight_rs=bool(cfg.get("tight_rs", False)),
                include_mtp=use_mtp,
            )
            eff_pool = int(db["effective_pool"])
            w_gib = db["weights_gib"]
            kv_gib = db["kv_gib"]
            qsa_idx_gib = db["qsa_indexer_gib"]
            mtp_vram_gib = db["mtp_vram_gib"]
            deltanet_gib = db["deltanet_gib"]
            ovh_gib = db["overhead_gib"]
            burst_vram = db["peak_burst_gib"]
            steady_vram = db["steady_vram_gib"]
            peak_vram = db["max_vram_gib"]
            engram_ram = 0.0 if eff_engram == "gpu" else float(q["engram_gib"])
            base_ram = engram_ram + db["offload_ram_gib"] + 0.08 * slots
            cache_ram_gib = colab_dynamic_cache_ram_gib(card_id, ram_cap, slots, base_ram_gib=base_ram + 2.8)
            host_ram = round(2.8 + base_ram + cache_ram_gib, 1)
            vram_min_boot = steady_vram
        else:
            off_ram = round(float(q["core_gib"]) * 0.88 * (offloaded / 40.0), 2) if offloaded > 0 else 0.0
            engram_vram = float(q["engram_gib"]) if eff_engram == "gpu" else 0.0
            engram_ram = 0.0 if eff_engram == "gpu" else float(q["engram_gib"])
            w_gib = round(max(0.5, float(q["core_gib"]) - off_ram) + engram_vram, 2)
            kv_gib = round((eff_pool * qwen4_kv_kib_per_tok(kv_type)) / (1024.0 * 1024.0), 2)
            qsa_idx_gib = round((eff_pool * qwen4_qsa_idx_kib_per_tok(kv_type)) / (1024.0 * 1024.0), 2)
            n_seq_tgt = qwen4_tgt_n_seq(card_id, slots, vram_cap_gib=vram_cap, include_mtp=use_mtp)
            deltanet_gib = round(n_seq_tgt * 0.060, 2)
            ws_gib = long_context_workspace_gib(card_id, eff_pool, slots, vram_cap_gib=vram_cap, include_mtp=use_mtp)
            ovh_gib = round(0.95 + 0.035 * min(slots, 32) + ws_gib, 2)
            burst_vram = 0.20 if slots <= 8 else 0.35
            mtp_vram_gib = round(qwen4_draft_vram_gib(eff_pool, slots), 2) if use_mtp else 0.0
            steady_vram = round(w_gib + kv_gib + qsa_idx_gib + mtp_vram_gib + deltanet_gib + ovh_gib, 2)
            peak_vram = round(steady_vram + burst_vram, 2)
            base_ram = engram_ram + off_ram + 0.08 * slots
            cache_ram_gib = colab_dynamic_cache_ram_gib(card_id, ram_cap, slots, base_ram_gib=base_ram + 2.8)
            host_ram = round(2.8 + base_ram + cache_ram_gib, 1)
            vram_min_boot = steady_vram
    else:
        # Rental catalog verified release model
        known = True
        mid = m["id"]
        is_qwen4 = bool(m.get("is_qwen4"))
        is_fn = mid.startswith("qwen3.8-flash-next")
        is_ds41 = bool(m.get("ds41_quant"))
        native_ctx = int(m["native_ctx"])
        total_layers = int(m["n_layers"])
        raw_eng = str(cfg.get("inference_engine") or cfg.get("engine") or "").strip().lower()
        if raw_eng in ("gguf", "llama.cpp", "llama-cpp"):
            raw_eng = "llamacpp"
        elif raw_eng == "v3":
            raw_eng = "tesolo-v3"
        if raw_eng in ("ollama", "llamacpp", "vllm") or (raw_eng == "tesolo-v3" and is_qwen4):
            engine = raw_eng
        else:
            engine = m["default_engine"]
        raw_kv = str(cfg.get("kv_type") or cfg.get("kvType") or ("h_q4_0" if engine == "tesolo-v3" else "auto")).strip().lower()
        kv_type = normalize_tesolo_v3_kv(raw_kv) if engine == "tesolo-v3" else (
            raw_kv if raw_kv in KV_SCALE else "auto"
        )
        quant_lbl = str(m["quant_short"])
        active_gb = 1.35 if engine == "tesolo-v3" else float(m["active_gb"])
        base_q = 94.8 if engine == "tesolo-v3" else float(m["quality_pct"])
        size_gb = float(m["size_gb"])
        setup_min = int(m["est_setup_min"])
        ple_qual_delta = 0.0
        eff_engram = engram_raw if (engine == "llamacpp" and engram_raw in ("cpu", "gpu")) else ("cpu" if engine == "tesolo-v3" else "auto")
        offloaded = 0
        v3_phys = None
        offload_ds41 = None
        cache_ram_gib = 0.0
        qsa_idx_gib = 0.0
        mtp_vram_gib = 0.0
        deltanet_gib = 0.0
        swa_ring_gib = 0.0

        if engine == "tesolo-v3" and is_qwen4:
            eff_pool = max(ctx, kv_pool) if kv_pool > 0 else ctx
            v3_phys = tesolo_v3_memory_physics(c, eff_pool, slots, kv_type, include_loras=False)
            w_gib = v3_phys["slab_gib"]
            kv_gib = v3_phys["gpu_hot_kv_gib"]
            deltanet_gib = v3_phys["deltanet_gib"]
            ovh_gib = v3_phys["overhead_gib"]
            burst_vram = v3_phys["burst_gib"]
            steady_vram = v3_phys["steady_vram_gib"]
            peak_vram = v3_phys["max_vram_gib"]
            host_ram = v3_phys["host_ram_gib"]
            vram_min_boot = steady_vram
        else:
            w_gib = float(m["weight_vram_gib"])
            ram_base = float(m["host_ram_gib"])
            ovh_base = float(m["overhead_gib"])
            if engine == "llamacpp" and eff_engram == "gpu":
                engram_preload = max(0.0, ram_base - 16.0)
                w_gib += engram_preload
                ram_base = min(ram_base, 16.0)
            if engine == "llamacpp":
                eff_pool = max(ctx, kv_pool) if kv_pool > 0 else ctx
                kv_tokens = eff_pool
            else:
                eff_pool = max(slots * ctx, kv_pool) if kv_pool > 0 else slots * ctx
                kv_tokens = eff_pool

            if is_qwen4:
                eff_kv_key = "f16" if kv_type == "auto" else kv_type
                kv_gib = round((kv_tokens * qwen4_kv_kib_per_tok(eff_kv_key)) / (1024.0 * 1024.0), 2)
                qsa_idx_gib = round((kv_tokens * qwen4_qsa_idx_kib_per_tok(eff_kv_key)) / (1024.0 * 1024.0), 2)
                single_kv_gib = round((ctx * (qwen4_kv_kib_per_tok(eff_kv_key) + qwen4_qsa_idx_kib_per_tok(eff_kv_key))) / (1024.0 * 1024.0), 2)
            elif m.get("default_kv_fp8"):
                eff_kv_kib = 64.0 if kv_type == "f16" else 32.0
                kv_gib = round((kv_tokens * eff_kv_kib) / (1024.0 * 1024.0), 2)
                single_kv_gib = round((ctx * eff_kv_kib) / (1024.0 * 1024.0), 2)
            else:
                eff_kv_kib = float(m["base_kv_kib_f16"]) * KV_SCALE.get(kv_type, 1.0)
                kv_gib = round((kv_tokens * eff_kv_kib) / (1024.0 * 1024.0), 2)
                single_kv_gib = round((ctx * eff_kv_kib) / (1024.0 * 1024.0), 2)

            slot_scratch = max(0, slots - 1) * (1.2 if engine == "llamacpp" else 0.35)
            ovh_gib = round(ovh_base + slot_scratch, 2)
            if is_ds41:
                offload_ds41 = _moe_offload_plan_ds41(str(m["ds41_quant"]), vram_cap, kv_gib, ovh_gib, eff_engram)
                if offload_ds41:
                    offloaded = int(offload_ds41["n_cpu_moe"])
                    w_gib = float(offload_ds41["vram_weights"])
                    ram_base = float(offload_ds41["ram_used"])
            steady_vram = round(w_gib + kv_gib + qsa_idx_gib + ovh_gib, 2)
            burst_vram = 0.35 if engine == "vllm" else (0.20 if slots <= 8 else 0.35)
            peak_vram = round(steady_vram + burst_vram, 2)
            vram_min_boot = round(w_gib + single_kv_gib + ovh_gib, 2)
            host_ram = round(ram_base, 1)

    eff_cap = round(vram_cap * 0.88, 2) if engine == "vllm" else round(vram_cap, 2)
    vram_free = round(eff_cap - peak_vram, 2) if known else round(eff_cap, 2)
    vram_pct = round((peak_vram / eff_cap) * 100.0, 1) if (known and eff_cap > 0) else 0.0
    _ram_kv_eff_all, _ram_kv_exp_all = resolve_ram_kv_cache_gib(cfg, ram_cap, default_gib=4.0)
    if _ram_kv_exp_all is not None:
        host_ram = round(max(0.0, host_ram - cache_ram_gib) + _ram_kv_eff_all, 1)
        cache_ram_gib = round(_ram_kv_eff_all, 2)
    ram_kv_cache_setting = "auto" if _ram_kv_exp_all is None else int(_ram_kv_exp_all)
    ram_pct = round((host_ram / ram_cap) * 100.0, 1) if (known and ram_cap > 0) else 0.0

    # --- Engine-Calibrated Throughput (Solo + Aggregate + Saturation Drop) ---
    active_streams = max(1, inst_slots * max(1 + subagents, depth_int))
    if engine == "tesolo-v3" and v3_phys is not None:
        tp = estimate_tesolo_v3_throughput(
            card_id, bw, active_streams=active_streams, inst_slots=inst_slots, hot_ratio=float(v3_phys["hot_ratio"])
        )
    elif engine in ("gguf", "llamacpp"):
        tp = estimate_stock_llama_throughput(
            card_id, bw, active_gb,
            engram=eff_engram,
            offloaded_layers=offloaded,
            use_mtp=(use_mtp and not is_ds41),
            active_streams=active_streams,
            inst_slots=inst_slots,
            is_flash_next=is_fn,
            is_deepseek41=is_ds41,
            moe_cache_mib=int(offload_ds41["moe_cache_mib"]) if offload_ds41 else 0,
        )
    elif engine == "vllm":
        ctx_pen = max(0.68, 1.0 - 0.05 * math.log2(max(1.0, ctx / 32768.0))) if ctx > 32768 else 1.0
        mem_ms = (active_gb * 1000.0) / max(250.0, bw)
        solo_tps = max(8, min(420, int(round((1000.0 / (2.6 + mem_ms)) * ctx_pen))))
        agg_mult = 1.0 + 2.6 * (1.0 - (0.78 ** max(0, active_streams - 1)))
        agg_tps = max(solo_tps, int(round(solo_tps * agg_mult)))
        inst_mult = 1.0 + 2.6 * (1.0 - (0.78 ** max(0, inst_slots - 1)))
        tp = {
            "solo_tps": solo_tps,
            "agg_tps": agg_tps,
            "peak_agg_tps": agg_tps,
            "per_agent_tps": max(4, int(round(agg_tps / active_streams))),
            "concurrent_inst_tps": max(4, int(round((solo_tps * inst_mult) / inst_slots))),
            "agg_drops_from_peak": False,
        }
    else:
        # Ollama: explicit CPU-spill slowdown if VRAM overflows!
        ctx_pen = max(0.65, 1.0 - 0.05 * math.log2(max(1.0, ctx / 32768.0))) if ctx > 32768 else 1.0
        mem_ms = (active_gb * 1000.0) / max(250.0, bw)
        gpu_solo = max(8.0, min(320.0, (1000.0 / (2.8 + mem_ms)) * ctx_pen))
        if known and peak_vram > eff_cap:
            spill_frac = min(0.95, (peak_vram - eff_cap) / max(1.0, w_gib))
            spill_mult = max(0.12, 1.0 / (1.0 + 5.5 * spill_frac))
        else:
            spill_mult = 1.0
        solo_tps = max(3, int(round(gpu_solo * spill_mult)))
        agg_mult = 1.0 + 0.38 * (1.0 - (0.72 ** max(0, active_streams - 1)))
        agg_tps = max(solo_tps, int(round(solo_tps * agg_mult)))
        inst_mult = 1.0 + 0.38 * (1.0 - (0.72 ** max(0, inst_slots - 1)))
        tp = {
            "solo_tps": solo_tps,
            "agg_tps": agg_tps,
            "peak_agg_tps": agg_tps,
            "per_agent_tps": max(2, int(round(agg_tps / active_streams))),
            "concurrent_inst_tps": max(2, int(round((solo_tps * inst_mult) / inst_slots))),
            "agg_drops_from_peak": False,
        }

    # --- Quality Estimate ---
    kv_q_delta = KV_QUALITY_DELTA.get(kv_type, 0.0)
    if kv_type in ("q4_0", "h_q4_0") and quant_lbl == "UD-IQ2_XS":
        kv_q_delta = -2.5
    quality_pct = round(max(65.0, min(100.0, base_q + ple_qual_delta + kv_q_delta)), 1)

    # --- Accurate Warning & Advisory Taxonomy (Zero Unauthorized Hard Blockers) ---
    warnings: list[dict[str, Any]] = []
    advisories: list[dict[str, Any]] = []

    def _warn(code: str, severity: str, message: str, fix: str = "") -> None:
        item = {"code": code, "severity": severity, "message": message}
        if fix:
            item["fix"] = fix
        warnings.append(item)

    def _adv(code: str, message: str, **extra: Any) -> None:
        advisories.append({"code": code, "message": message, **extra})

    hard_block = False
    if missing_files:
        hard_block = True
        _warn(
            "MISSING_LAUNCH_FILES",
            "hard_block",
            "Missing required model/runtime files: " + "; ".join(str(x) for x in missing_files),
            "Stage or verify required model files before requesting a GPU.",
        )

    engine_behavior = "safe"
    if known:
        if engine == "tesolo-v3" and not c.get("tesolo_v3_supported", False):
            _warn(
                "TESOLO_V3_ARCH_UNSUPPORTED",
                "danger",
                f"TESolo v3 requires Ada (sm_89) or Blackwell (sm_120a) silicon; {c['name']} ({c.get('arch')}) is incompatible.",
                "Switch engine to llama.cpp (GGUF) or pick an L4/L40S/RTX 4090/5090/16 GB Desktop GPU/G4/RTX PRO 6000 card.",
            )
            engine_behavior = "likely_oom"
        if m and m.get("quant_short") == "NVFP4" and str(c.get("arch") or "").lower() not in BLACKWELL_ARCHS:
            _warn(
                "NON_BLACKWELL_NVFP4",
                "danger",
                f"Native NVFP4 requires Blackwell (sm_100/sm_120a) Tensor Cores; {c['name']} ({c.get('arch')}) lacks native FP4 hardware.",
                "Pick a Blackwell GPU (B200/B300/RTX PRO 6000) or switch to the GGUF UD-IQ4_XS release.",
            )
            if engine_behavior == "safe":
                engine_behavior = "likely_oom"
        if engine == "vllm" and vram_min_boot > eff_cap:
            over = round(vram_min_boot - eff_cap, 1)
            _warn(
                "VRAM_OOM_CRASH",
                "danger",
                f"vLLM startup OOM crash: ~{vram_min_boot:.1f} GiB needed vs {eff_cap:.1f} GiB usable cap (0.88x {vram_cap:.0f}G, +{over:.1f} GiB over).",
                "Lower context/slots or choose a larger GPU.",
            )
            engine_behavior = "likely_oom"
        elif peak_vram > eff_cap:
            over = round(peak_vram - eff_cap, 1)
            if engine == "vllm" and over <= max(8.0, eff_cap * 0.12):
                _warn(
                    "VLLM_KV_QUEUE_PRESSURE",
                    "warn",
                    f"vLLM KV pressure: peak {slots}x{_fmt_tok(ctx)} (~{peak_vram:.1f} GiB) exceeds {eff_cap:.1f} GiB budget — concurrent turns will queue/preempt.",
                    "Reduce slots or context for zero-queue latency.",
                )
                engine_behavior = "tight"
            elif engine == "ollama":
                _warn(
                    "OLLAMA_CPU_SPILL",
                    "danger",
                    f"VRAM overflow — Ollama will spill layers to CPU RAM and run far slower (~{tp['solo_tps']} tok/s): ~{peak_vram:.1f} GiB needed vs {eff_cap:.1f} GiB VRAM (+{over:.1f} GiB over).",
                    "Lower context/slots, use Q8_0/Q4_0 KV, or pick a larger GPU.",
                )
                engine_behavior = "cpu_spill"
            else:
                _warn(
                    "VRAM_OOM_CRASH",
                    "danger",
                    f"CUDA OOM crash likely ({engine}): ~{peak_vram:.1f} GiB peak ({steady_vram:.1f}G steady) vs {eff_cap:.1f} GiB VRAM (+{over:.1f} GiB over).",
                    "Lower context, quant, or slots, or pick a larger GPU.",
                )
                engine_behavior = "likely_oom"
        else:
            if engine == "tesolo-v3" and vram_cap <= 16.5:
                # Static slab + pre-captured CUDA graphs on 16G Blackwell (verified silicon >=0.43 GiB free)
                margin_danger = 0.20
                margin_warn = 0.42
            else:
                margin_danger = 0.20 if vram_cap <= 16.5 else round(max(0.25, min(3.5, vram_cap * 0.03)), 2)
                margin_warn = round(max(0.45, min(6.5, vram_cap * 0.065)), 2)
            if vram_free < margin_danger:
                _warn(
                    "VRAM_TIGHT_CRITICAL",
                    "danger",
                    f"Extreme VRAM pressure: only {vram_free:.2f} GiB free ({vram_pct:.1f}% full) — prefill or CUDA graph spike may OOM.",
                    "Reduce context or slots for safe headroom.",
                )
                engine_behavior = "likely_oom"
            elif vram_free < margin_warn:
                _warn(
                    "VRAM_TIGHT",
                    "warn",
                    f"Tight GPU VRAM: {vram_free:.2f} GiB free ({vram_pct:.1f}% full) — long prompts or parallel prefill may spike.",
                    "Use compact KV or slightly smaller context for extra margin.",
                )
                engine_behavior = "tight"

        if host_ram > ram_cap:
            over_r = round(host_ram - ram_cap, 1)
            _warn(
                "HOST_RAM_OOM",
                "danger",
                f"Host RAM overflow: ~{host_ram:.1f} GiB needed vs {ram_cap:.1f} GiB host RAM (+{over_r:.1f} GiB over — OS OOM-killer risk).",
                "Pick a host with more RAM, reduce cold KV/offload, or choose a smaller quant.",
            )
            if engine_behavior == "safe":
                engine_behavior = "likely_oom"
        elif ram_pct >= 88.0:
            _warn(
                "HOST_RAM_HIGH",
                "warn",
                f"High host CPU RAM: ~{host_ram:.1f}/{ram_cap:.1f} GiB ({ram_pct:.0f}%) — swap/paging risk under load.",
            )

        if engine == "tesolo-v3" and v3_phys and v3_phys["spills_to_cpu"]:
            sev = "warn" if v3_phys["hot_ratio"] < 0.35 else "info"
            _warn(
                "TESOLO_V3_COLD_KV_SPILL",
                sev,
                f"TESolo v3 paged KV spans GPU ({v3_phys['gpu_hot_kv_gib']:.2f}G hot) + CPU RAM ({v3_phys['cold_kv_gib']:.2f}G cold, {int(round(v3_phys['hot_ratio'] * 100))}% GPU-hot).",
            )
            if engine_behavior == "safe" and sev == "warn":
                engine_behavior = "cpu_spill"

        if engine == "tesolo-v3" and tp.get("queued_streams"):
            _warn(
                "TESOLO_V3_QUEUE",
                "info",
                f"TESolo v3 runs {tp['active_cap']} agents at a time; the other {tp['queued_streams']} wait in its queue "
                f"(~{tp['per_agent_tps']} tok/s each while running).",
            )

        if tp.get("agg_drops_from_peak"):
            _warn(
                "AGG_TPS_DROP",
                "warn",
                f"Aggregate throughput drops at {active_streams} concurrent streams (~{tp['agg_tps']} tok/s vs ~{tp['peak_agg_tps']} peak at 6–8 streams) due to MoE fanout contention on stock llama.cpp.",
                "Lower concurrent slots or switch to TESolo v3 (TEQwenQuant) for linear high-slot scaling.",
            )

        if engine in ("gguf", "llamacpp") and slots > 1 and (eff_pool // slots) < 16384:
            _warn(
                "SHARED_KV_POOL_SPLIT",
                "warn",
                f"Shared KV pool: {_fmt_tok(eff_pool)} split across {slots} slots (~{_fmt_tok(eff_pool // slots)}/slot).",
                "Raise KV pool/context or lower concurrent slots.",
            )

        worst_parent_ctx = inst_slots * parent_comp
        worst_dyn_ctx = worst_parent_ctx if subagents == 0 else max(
            worst_parent_ctx, int(inst_slots * (parent_comp + subagents * child_comp) * 0.55)
        )
        if parent_comp > eff_pool:
            _warn(
                "KV_POOL_OVERCOMMIT_SEVERE",
                "danger",
                f"Parent compaction ({_fmt_tok(parent_comp)}) exceeds total KV pool ({_fmt_tok(eff_pool)}).",
                "Raise KV pool or lower parent compaction threshold.",
            )
        elif worst_dyn_ctx > int(eff_pool * 1.25):
            _warn(
                "KV_POOL_OVERCOMMIT_SEVERE",
                "danger",
                f"Severe KV pool overcommit: active peak (~{_fmt_tok(worst_dyn_ctx)}) >> {_fmt_tok(eff_pool)} pool.",
                "Increase KV pool or reduce subagents/compaction.",
            )
        elif worst_dyn_ctx > eff_pool:
            _warn(
                "KV_POOL_OVERCOMMIT",
                "warn",
                f"KV pool overcommit: active peak (~{_fmt_tok(worst_dyn_ctx)}) > {_fmt_tok(eff_pool)} pool.",
            )

        if slots < active_streams:
            _warn(
                "SLOTS_UNDERPROVISIONED",
                "warn",
                f"Server slots ({slots}) < active streams ({active_streams}) — extra leads/subagents will queue.",
            )

        if ctx > native_ctx:
            _warn(
                "YARN_EXTRAPOLATION",
                "warn",
                f"Context {_fmt_tok(ctx)} exceeds native {_fmt_tok(native_ctx)} (YaRN x{ctx / native_ctx:.2f}) — long-range recall may degrade.",
            )

        if kv_type in ("q4_0", "h_q4_0") and quant_lbl == "UD-IQ2_XS":
            _warn(
                "DOUBLE_EXTREME_QUANT",
                "warn",
                "Double extreme quantization (UD-IQ2_XS + Q4 KV) — elevated risk of tool-call JSON or reasoning errors.",
            )

        if kv_type == "f8_e4m3" and not c.get("fp8_native", True):
            _warn(
                "NON_NATIVE_FP8",
                "warn",
                f"{c['short_name']} ({c.get('arch')}) lacks native FP8 Tensor Cores — prefer Q8_0 or Q4_0 KV.",
            )

        if minutes_val is not None and size_gb >= 120.0 and minutes_val < setup_min * 3:
            _warn(
                "SHORT_RENTAL_LARGE_DOWNLOAD",
                "warn",
                f"Short rental ({minutes_val}m) for ~{size_gb:.0f} GB download (~{setup_min}-{setup_min + 5}m setup).",
            )

        if tier == "preemptible" and evict_30d_pct >= 20.0 and size_gb >= 120.0:
            _warn(
                "SPOT_HIGH_EVICTION",
                "warn",
                f"High spot eviction ({evict_30d_pct:.1f}% 30d) on ~{size_gb:.0f} GB model — may be reclaimed during load.",
            )

    if output_limit >= ctx:
        _warn(
            "INVALID_TOKEN_LIMITS",
            "danger",
            f"Reply token limit ({_fmt_tok(output_limit)}) >= Context ({_fmt_tok(ctx)}) — zero room left for prompt.",
            "Lower reply limit or raise context.",
        )

    if is_cloud and idle_timeout == 0:
        _adv("IDLE_AUTO_STOP_OFF", "Idle auto-stop is OFF (default is 15 min) — GPU continues billing until stopped manually.")
    if offload_ds41 or offloaded > 0:
        _adv("HYBRID_MOE_OFFLOAD", f"Hybrid MoE offload active: {offloaded}/{total_layers} MoE layers in host RAM.")

    # GGUF/Ollama -> TEQwenQuant (TESolo v3) advisory on compatible cards
    teq_advisory: dict[str, Any] | None = None
    if (
        not _skip_teq_advisory
        and is_qwen4
        and engine != "tesolo-v3"
        and c.get("tesolo_v3_supported", False)
    ):
        teq_ctx = min(1048576, max(ctx, 524288 if subagents >= 2 else ctx))
        teq_eval = evaluate_config(
            c, "qwen4-35b-base",
            {
                "ctx": teq_ctx,
                "slots": max(slots, 8 if active_streams >= 4 else slots),
                "instance_slots": inst_slots,
                "subagents": subagents,
                "kv_type": "h_q4_0",
                "output_limit": min(output_limit, max(4096, teq_ctx // 2)),
                "idle_timeout": idle_timeout,
                "inference_engine": "tesolo-v3",
            },
            _skip_teq_advisory=True,
        )
        teq_fits = teq_eval["fit_level"] in ("ok", "warn") and not teq_eval["hard_block"]
        if teq_fits and (engine_behavior in ("likely_oom", "cpu_spill", "tight") or teq_eval["speed"]["agg_tps"] > tp["agg_tps"] * 1.4):
            teq_advisory = {
                "recommended_model": "qwen4-35b-base",
                "engine": "tesolo-v3",
                "vram_peak_gib": teq_eval["memory"]["vram_peak_gib"],
                "vram_cap_gib": teq_eval["memory"]["vram_cap_gib"],
                "solo_tps": teq_eval["speed"]["solo_tps"],
                "agg_tps": teq_eval["speed"]["agg_tps"],
                "fit_level": teq_eval["fit_level"],
                "message": (
                    f"Fits better as TEQwenQuant (TESolo v3): ~{teq_eval['memory']['vram_peak_gib']:.1f}/{teq_eval['memory']['vram_cap_gib']:.1f} GiB VRAM, "
                    f"~{teq_eval['speed']['solo_tps']} solo / {teq_eval['speed']['agg_tps']} agg tok/s."
                ),
            }
            _adv("GGUF_FITS_AS_TEQ", teq_advisory["message"], teq=teq_advisory)

    if hard_block:
        fit_level = "hard_block"
        engine_behavior = "hard_block"
        confirm_word = None
    elif any(w["severity"] == "danger" for w in warnings):
        fit_level = "danger"
        confirm_word = "RENT UNSAFE" if is_cloud else "CONFIRM OVERRIDE"
    elif any(w["severity"] == "warn" for w in warnings):
        fit_level = "warn"
        confirm_word = "RENT" if is_cloud else "LAUNCH"
    else:
        fit_level = "ok"
        confirm_word = "RENT" if is_cloud else "LAUNCH"

    if fit_level == "hard_block":
        headline = warnings[0]["message"]
    elif fit_level == "danger":
        first_d = next(w for w in warnings if w["severity"] == "danger")
        headline = first_d["message"]
    elif fit_level == "warn":
        first_w = next(w for w in warnings if w["severity"] == "warn")
        headline = first_w["message"]
    else:
        headline = f"Fits cleanly · ~{peak_vram:.1f}/{eff_cap:.1f} GiB VRAM ({vram_free:.1f}G free)"

    return {
        "card_id": c["id"],
        "card_name": c["name"],
        "vendor": c["vendor"],
        "model": m["id"] if m else str(model),
        "preset_id": preset_id,
        "engine": engine,
        "quant": quant_lbl,
        "kv_type": kv_type,
        "engram": eff_engram,
        "known": known,
        "hard_block": hard_block,
        "fit_level": fit_level,
        "risk_level": "very_likely_crash" if fit_level in ("danger", "hard_block") else ("possible_crash" if fit_level == "warn" else "safe"),
        "engine_behavior": engine_behavior,
        "confirm_word": confirm_word,
        "headline": headline,
        "memory": {
            "weights_gib": round(w_gib, 2),
            "kv_gib": round(kv_gib, 2),
            "qsa_indexer_gib": round(qsa_idx_gib, 2),
            "mtp_vram_gib": round(mtp_vram_gib, 2),
            "deltanet_gib": round(deltanet_gib, 2),
            "swa_ring_gib": round(swa_ring_gib, 2),
            "overhead_gib": round(ovh_gib, 2),
            "burst_gib": round(burst_vram, 2),
            "vram_steady_gib": round(steady_vram, 2),
            "vram_peak_gib": round(peak_vram, 2),
            "vram_cap_gib": round(vram_cap, 2),
            "vram_effective_cap_gib": round(eff_cap, 2),
            "vram_free_gib": round(vram_free, 2),
            "vram_pct": vram_pct,
            "ram_gib": round(host_ram, 1),
            "ram_cap_gib": round(ram_cap, 1),
            "ram_pct": ram_pct,
            "cache_ram_gib": round(cache_ram_gib, 2),
            "ram_kv_cache_mib": int(round(cache_ram_gib * 1024)),
            "offloaded_layers": offloaded,
            "total_layers": total_layers,
            "n_cpu_moe": offloaded,
            "moe_cache_mib": int(offload_ds41["moe_cache_mib"]) if offload_ds41 else 0,
            "spills_to_cpu": bool((v3_phys and v3_phys["spills_to_cpu"]) or engine_behavior == "cpu_spill"),
            "gpu_hot_kv_gib": v3_phys["gpu_hot_kv_gib"] if v3_phys else round(kv_gib, 2),
            "cold_kv_gib": v3_phys["cold_kv_gib"] if v3_phys else 0.0,
        },
        "speed": {
            "solo_tps": int(tp["solo_tps"]),
            "agg_tps": int(tp["agg_tps"]),
            "peak_agg_tps": int(tp.get("peak_agg_tps", tp["agg_tps"])),
            "per_slot_tps": int(tp["per_agent_tps"]),
            "per_instance_tps": int(tp["concurrent_inst_tps"]),
            "agg_drops_from_peak": bool(tp.get("agg_drops_from_peak", False)),
        },
        "quality_pct": quality_pct,
        "settings": {
            "quant": quant_lbl,
            "inference_engine": engine,
            "kv_type": kv_type,
            "kv_pool": eff_pool,
            "ctx": ctx,
            "per_instance_ctx": per_inst_ctx,
            "slots": slots,
            "instance_slots": inst_slots,
            "subagents": subagents,
            "spawn_depth": spawn_depth,
            "depth": depth_raw,
            "parent_comp": parent_comp,
            "child_comp": child_comp,
            "output_limit": output_limit,
            "idle_timeout": idle_timeout,
            "engram": eff_engram,
            "ple_quant": ple_quant,
            "mmap_ple": eff_mmap_ple,
            "extra_ot": extra_ot,
            "use_mtp": use_mtp,
            "ram_kv_cache_gib": ram_kv_cache_setting,
        },
        "warnings": warnings,
        "advisories": advisories,
        "teq_advisory": teq_advisory,
        "missing_files": list(missing_files or ()),
    }


# ---------------------------------------------------------------------------
# Tuned ~7-Preset Generator per (Card, Model)
# ---------------------------------------------------------------------------
ARCHETYPES: tuple[dict[str, Any], ...] = (
    {"short_id": "balanced",        "short_label": "Balanced Daily",    "short_goal": "Best daily speed, quality & headroom",    "badge": "Recommended",  "recommended": True,  "best_for": "Everyday coding & agent tasks"},
    {"short_id": "solo-speed",      "short_label": "Solo Max Speed",    "short_goal": "Lowest latency for 1 active lead",        "badge": "Fastest Solo", "recommended": False, "best_for": "Interactive solo coding"},
    {"short_id": "max-quality",     "short_label": "Max Quality",       "short_goal": "Highest quant & KV precision that fits",  "badge": "Best Quality", "recommended": False, "best_for": "Hard reasoning & architecture"},
    {"short_id": "deep-context",    "short_label": "Deep Context",      "short_goal": "Long working window & large replies",     "badge": "Deep Context", "recommended": False, "best_for": "Large repos & multi-file edits"},
    {"short_id": "ultra-context",   "short_label": "Ultra Context",     "short_goal": "Stretch context to card ceiling (up to 1M)", "badge": "Max Window", "recommended": False, "best_for": "Whole-codebase & long docs"},
    {"short_id": "multi-slot-swarm","short_label": "Multi-Slot Swarm",  "short_goal": "Parallel leads & subagent workers",       "badge": "Swarm",        "recommended": False, "best_for": "Concurrent subagents & teams"},
    {"short_id": "low-vram-fast",   "short_label": "Low-VRAM / Fast",   "short_goal": "Compact footprint or TEQwenQuant v3",     "badge": "Compact/Fast", "recommended": False, "best_for": "Maximum headroom & throughput"},
)


def _pick_reply(ctx: int, want: int) -> int:
    cap = max(2048, min(want, ctx // 2))
    return max((r for r in REPLY_STEPS if r <= cap), default=min(2048, max(512, ctx // 2)))


def _fit_candidate_list(
    card: dict[str, Any],
    model_id: str,
    candidates: list[dict[str, Any]],
    *,
    max_vram_pct: float = 95.5,
    min_ctx: int = 0,
    min_quality: float = 0.0,
    seen_sigs: set[tuple[Any, ...]],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Choose the best-fitting distinct candidate for this archetype on this exact card."""
    fallback_pair: tuple[dict[str, Any], dict[str, Any]] | None = None
    ordered = (
        [c for c in candidates if int(c.get("ctx") or 0) >= min_ctx]
        + [c for c in candidates if int(c.get("ctx") or 0) < min_ctx]
    ) if min_ctx > 0 else candidates

    def _passes(ev: dict[str, Any], allow_warn: bool, ignore_floor: bool) -> bool:
        if not ignore_floor:
            if min_ctx > 0 and ev["settings"]["ctx"] < min_ctx:
                return False
            if min_quality > 0.0 and ev["quality_pct"] < min_quality:
                return False
        if allow_warn:
            return ev["fit_level"] in ("ok", "warn")
        return ev["fit_level"] == "ok" and ev["memory"]["vram_pct"] <= max_vram_pct

    for allow_warn, ignore_floor in ((False, False), (True, False), (False, True), (True, True)):
        for cand in ordered:
            ev = evaluate_config(card, model_id, cand)
            sig = (
                ev["engine"], ev["quant"], ev["kv_type"], ev["settings"]["ctx"],
                ev["settings"]["slots"], ev["settings"]["subagents"], ev["engram"],
                ev["settings"]["extra_ot"], ev["settings"]["output_limit"],
            )
            if fallback_pair is None:
                fallback_pair = (cand, ev)
            if sig in seen_sigs:
                continue
            if _passes(ev, allow_warn, ignore_floor):
                seen_sigs.add(sig)
                return cand, ev
    # Final pass: distinct fallback (e.g. huge model on small card — still transparent with danger warnings!)
    for cand in ordered:
        ev = evaluate_config(card, model_id, cand)
        sig = (
            ev["engine"], ev["quant"], ev["kv_type"], ev["settings"]["ctx"],
            ev["settings"]["slots"], ev["settings"]["subagents"], ev["engram"],
            ev["settings"]["extra_ot"], ev["settings"]["output_limit"],
        )
        if sig not in seen_sigs:
            seen_sigs.add(sig)
            return cand, ev
    assert fallback_pair is not None
    return fallback_pair


def _budget_compaction(ctx: int, inst: int, sub: int, out: int) -> tuple[int, int, int, int]:
    """Size (per_instance_ctx, parent_comp, child_comp, reply_limit) so active peak fits within ctx pool."""
    if sub <= 0:
        per_ctx = min(ctx, max(16384, ctx // max(1, inst)))
        rep = _pick_reply(per_ctx, out)
        p_comp = max(12000, min(int(per_ctx * 0.80), per_ctx - rep))
        return per_ctx, p_comp, 0, rep
    # Keep inst * (parent_comp + sub * child_comp) * 0.55 <= 0.90 * ctx (comfortable KV pool headroom)
    per_lead_budget = int((ctx * 0.90) / (max(1, inst) * 0.55))
    # Split ~45% parent, ~55% shared across subagents
    raw_p = int(min(ctx // max(1, inst), per_lead_budget * 0.45))
    per_ctx = min(ctx, max(16384, min(ctx // max(1, inst), max(raw_p, ctx // max(2, min(8, inst * (1 + sub) // 2))))))
    rep = _pick_reply(per_ctx, out)
    p_comp = max(10000, min(int(per_ctx * 0.80), raw_p, per_ctx - rep))
    rem_for_children = max(8000 * sub, per_lead_budget - p_comp)
    c_comp = max(8000, min(int(per_ctx * 0.35), int(rem_for_children // sub)))
    return per_ctx, p_comp, c_comp, rep


def _qwen4_family_candidates(card: dict[str, Any], model_id: str, arch_id: str, inst: int) -> list[dict[str, Any]]:
    v = float(card["usable_vram_gib"])
    idle = int(card["default_idle_min"])
    allow_v3 = False
    only_v3 = False

    def _s(quant: str, eng: str, kv: str, ctx: int, sub: int, out: int, *, engram: str = "cpu", ot: str = "", slots_ov: int | None = None) -> dict[str, Any]:
        s_n = slots_ov if slots_ov is not None else (
            max(inst, inst * (1 + sub)) if eng == "tesolo-v3"
            else (1 if (card["id"] == "desktop" and inst == 1 and sub == 0) else max(2, inst * (1 + sub) + 1))
        )
        per_ctx, p_comp, c_comp, rep = _budget_compaction(ctx, inst, sub, out)
        return {
            "quant": quant, "inference_engine": eng, "kv_type": kv, "ctx": ctx, "kv_pool": ctx,
            "per_instance_ctx": per_ctx, "slots": s_n, "instance_slots": inst, "subagents": sub,
            "spawn_depth": 2 if sub >= 4 else (1 if sub > 0 else 0), "depth": "1",
            "parent_comp": p_comp, "child_comp": c_comp, "output_limit": rep,
            "idle_timeout": idle, "engram": engram, "extra_ot": ot, "use_mtp": True,
        }

    if only_v3:
        # 7 differentiated TESolo v3 presets with strict balanced <= deep-context <= ultra-context hierarchy
        plans: dict[str, list[dict[str, Any]]] = {
            "balanced": [
            ],
            "solo-speed": [
            ],
            "max-quality": [
            ],
            "deep-context": [
            ],
            "ultra-context": [
            ],
            "multi-slot-swarm": [
            ],
            "low-vram-fast": [
            ],
        }
        return plans[arch_id]

    # Stock GGUF + optional TESolo v3 fast lane on supported cards
    if v >= 90:      # G4 / RTX PRO 6000 96G / H200 / B200 / B300
        tier_map = {
            "balanced": [
                _s("UD-Q6_K_XL", "gguf", "f16", 524288, 4, 32768, engram="gpu"),
                _s("UD-Q6_K_XL", "gguf", "q8_0", 524288, 4, 32768, engram="gpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0", 393216, 2, 24576, engram="gpu"),
            ],
            "solo-speed": [
                _s("UD-Q4_K_XL", "gguf", "q8_0", 262144, 0, 32768, engram="gpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0", 262144, 0, 32768, engram="gpu"),
            ],
            "max-quality": [
                _s("BF16", "gguf", "q8_0", 262144, 0, 32768, engram="cpu"),
                _s("UD-Q8_K_XL", "gguf", "f16", 524288, 0, 32768, engram="gpu"),
                _s("UD-Q8_K_XL", "gguf", "q8_0", 262144, 0, 32768, engram="gpu"),
            ],
            "deep-context": [
                _s("UD-Q8_K_XL", "gguf", "q8_0", 524288, 1, 32768, engram="gpu"),
                _s("UD-Q6_K_XL", "gguf", "q8_0", 786432, 1, 32768, engram="gpu"),
                _s("UD-Q6_K_XL", "gguf", "q8_0", 524288, 1, 32768, engram="cpu"),
            ],
            "ultra-context": [
                _s("UD-Q6_K_XL", "gguf", "q8_0/q4_0", 1048576, 0, 65536, engram="gpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0", 1048576, 0, 65536, engram="gpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0/q4_0", 1048576, 0, 32768, engram="cpu"),
            ],
            "multi-slot-swarm": [
                _s("UD-Q5_K_XL", "gguf", "q8_0", 786432, 8, 24576, engram="gpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0", 524288, 6, 24576, engram="gpu"),
                _s("UD-Q4_K_XL", "gguf", "q8_0", 524288, 6, 16384, engram="gpu"),
            ],
            "low-vram-fast": (
                [_s("UD-IQ4_XS", "gguf", "q8_0", 262144, 2, 24576, engram="gpu"),
                 _s("UD-Q4_K_XL", "gguf", "q8_0/q4_0", 262144, 2, 24576, engram="cpu")]
            ),
        }
    elif v >= 75:    # A100 80G / H100 80G
        tier_map = {
            "balanced": [
                _s("UD-Q6_K_XL", "gguf", "f16", 393216, 4, 32768, engram="gpu"),
                _s("UD-Q6_K_XL", "gguf", "q8_0", 524288, 4, 32768, engram="gpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0", 393216, 2, 24576, engram="gpu"),
            ],
            "solo-speed": [
                _s("UD-Q4_K_XL", "gguf", "q8_0", 262144, 0, 32768, engram="gpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0", 262144, 0, 32768, engram="gpu"),
            ],
            "max-quality": [
                _s("BF16", "gguf", "q8_0", 196608, 0, 32768, engram="cpu"),
                _s("UD-Q8_K_XL", "gguf", "f16", 262144, 0, 32768, engram="gpu"),
            ],
            "deep-context": [
                _s("UD-Q6_K_XL", "gguf", "q8_0", 524288, 1, 32768, engram="gpu"),
                _s("UD-Q6_K_XL", "gguf", "q8_0", 524288, 1, 32768, engram="cpu"),
            ],
            "ultra-context": [
                _s("UD-Q5_K_XL", "gguf", "q8_0/q4_0", 1048576, 0, 32768, engram="gpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0/q4_0", 1048576, 0, 32768, engram="cpu"),
                _s("UD-Q4_K_XL", "gguf", "q4_0", 1048576, 0, 32768, engram="cpu"),
            ],
            "multi-slot-swarm": [
                _s("UD-Q5_K_XL", "gguf", "q8_0", 524288, 8, 24576, engram="gpu"),
                _s("UD-Q4_K_XL", "gguf", "q8_0", 524288, 6, 24576, engram="gpu"),
            ],
            "low-vram-fast": [
                _s("UD-IQ4_XS", "gguf", "q8_0", 262144, 2, 24576, engram="gpu"),
                _s("UD-Q4_K_XL", "gguf", "q8_0", 131072, 2, 16384, engram="cpu"),
            ],
        }
    elif v >= 38:    # A100-40G / L40S 48G / A40 48G / Local 48G
        tier_map = {
            "balanced": [
                _s("UD-Q6_K_XL", "gguf", "q8_0", 262144, 2, 24576, engram="cpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0", 262144, 2, 24576, engram="cpu"),
                _s("UD-Q4_K_XL", "gguf", "q8_0", 196608, 2, 24576, engram="cpu"),
            ],
            "solo-speed": [
                _s("UD-Q4_K_XL", "gguf", "q8_0", 131072, 0, 24576, engram="gpu" if v >= 44 else "cpu"),
                _s("UD-Q4_K_XL", "gguf", "q8_0", 98304, 0, 16384, engram="cpu"),
            ],
            "max-quality": [
                _s("UD-Q8_K_XL", "gguf", "q8_0", 131072, 0, 24576, engram="cpu"),
                _s("UD-Q6_K_XL", "gguf", "f16", 196608, 0, 32768, engram="cpu"),
                _s("UD-Q6_K_XL", "gguf", "f16", 131072, 0, 24576, engram="cpu"),
            ],
            "deep-context": [
                _s("UD-Q5_K_XL", "gguf", "q8_0", 393216, 1, 32768, engram="cpu"),
                _s("UD-Q5_K_XL", "gguf", "q8_0", 262144, 1, 24576, engram="cpu"),
            ],
            "ultra-context": [
                _s("UD-Q4_K_XL", "gguf", "q8_0/q4_0", 786432, 0, 32768, engram="cpu"),
                _s("UD-Q4_K_XL", "gguf", "q4_0", 786432, 0, 32768, engram="cpu"),
                _s("UD-IQ4_XS", "gguf", "q4_0", 524288, 0, 32768, engram="cpu"),
            ],
            "multi-slot-swarm": [
                _s("UD-Q5_K_XL", "gguf", "q8_0", 262144, 4, 24576, engram="cpu"),
                _s("UD-Q4_K_XL", "gguf", "q8_0", 262144, 4, 16384, engram="cpu"),
            ],
            "low-vram-fast": (
                [_s("UD-IQ4_XS", "gguf", "q8_0", 196608, 2, 16384, engram="cpu")]
            ),
        }
    elif v >= 21:    # L4 22.5G / RTX 4090 24G / RTX 5090 32G
        hi32 = v >= 30
        l4_tight = v < 23.0
        tier_map = {
            "balanced": [
                _s("UD-Q4_K_XL" if hi32 else "UD-IQ4_XS", "gguf", "q8_0", 131072 if hi32 else 65536, 2, 16384 if hi32 else 12288, engram="cpu", ot=make_tail_ot(3, 40) if l4_tight else ""),
                _s("UD-IQ4_XS", "gguf", "q8_0", 49152, 1, 12288, engram="cpu", ot=make_tail_ot(3, 40) if l4_tight else ""),
            ],
            "solo-speed": [
                _s("UD-IQ4_XS", "gguf", "q8_0", 98304 if hi32 else 49152, 0, 16384 if hi32 else 12288, engram="cpu"),
                _s("UD-Q3_K_XL", "gguf", "q8_0", 65536, 0, 12288, engram="cpu"),
            ],
            "max-quality": (
                [
                    _s("UD-Q5_K_XL", "gguf", "q8_0", 65536, 0, 16384, engram="cpu"),
                    _s("UD-Q5_K_XL", "gguf", "q8_0", 32768, 0, 12288, engram="cpu"),
                    _s("UD-Q4_K_XL", "gguf", "f16", 65536, 0, 16384, engram="cpu"),
                ]
                if hi32 else
                [
                    _s("UD-Q4_K_XL", "gguf", "q8_0", 32768, 0, 12288, engram="cpu", ot=make_tail_ot(8, 40)),
                    _s("UD-IQ4_XS", "gguf", "f16", 32768, 0, 8192, engram="cpu", ot=make_tail_ot(4, 40)),
                ]
            ),
            "deep-context": [
                _s("UD-Q3_K_XL" if not hi32 else "UD-IQ4_XS", "gguf", "q8_0", 262144 if hi32 else 131072, 1, 24576, engram="cpu", ot=make_tail_ot(4, 40) if l4_tight else ""),
                _s("UD-Q3_K_XL", "gguf", "q8_0", 98304, 1, 16384, engram="cpu"),
            ],
            "ultra-context": [
                _s("UD-IQ2_XS" if not hi32 else "UD-Q3_K_XL", "gguf", "q4_0", 524288 if hi32 else 393216, 0, 32768, engram="cpu"),
                _s("UD-IQ2_XS", "gguf", "q4_0", 262144, 0, 24576, engram="cpu"),
            ],
            "multi-slot-swarm": [
                _s("UD-Q3_K_XL", "gguf", "q8_0", 196608 if hi32 else 98304, 4, 16384, engram="cpu", ot=make_tail_ot(4, 40) if l4_tight else ""),
                _s("UD-IQ2_XS", "gguf", "q8_0", 196608, 4, 16384, engram="cpu"),
            ],
            "low-vram-fast": (
                [_s("UD-IQ2_M", "gguf", "q8_0", 98304, 1, 16384, engram="cpu")]
            ),
        }
    else:            # 15–16 GB cards (Desktop 15.48G / Colab T4 15.0G)
        is_dt = card["id"] == "desktop"
        tier_map = {
            "balanced": [
                _s("UD-IQ2_XS", "gguf", "q8_0", 98304 if is_dt else 49152, 2, 16384 if is_dt else 8192, engram="cpu", ot="" if is_dt else make_tail_ot(4, 40)),
                _s("UD-IQ2_XS", "gguf", "q8_0", 49152, 1, 8192, engram="cpu", ot="" if is_dt else make_tail_ot(4, 40)),
            ],
            "solo-speed": [
                _s("UD-IQ2_XS", "gguf", "q8_0", 65536 if is_dt else 32768, 0, 12288 if is_dt else 6144, engram="cpu", ot="" if is_dt else make_tail_ot(3, 40)),
                _s("UD-IQ2_XS", "gguf", "q8_0/q4_0", 49152, 0, 8192, engram="cpu", ot="" if is_dt else make_tail_ot(3, 40)),
            ],
            "max-quality": (
                [_s("UD-IQ4_XS", "gguf", "q8_0/q4_0", 65536, 0, 12288, engram="cpu"),
                 _s("UD-IQ2_M", "gguf", "q8_0/q4_0", 32768, 0, 12288, engram="cpu")]
                if (is_dt and model_id == "qwen4-35b") else
                [_s("UD-Q3_K_XL", "gguf", "q8_0", 65536, 0, 12288, engram="cpu", ot=make_tail_ot(18 if not is_dt else 14, 40)),
                 _s("UD-IQ2_M", "gguf", "q8_0/q4_0", 32768, 0, 8192, engram="cpu", ot=make_tail_ot(8, 40))]
            ),
            "deep-context": [
                _s("UD-IQ2_XS", "gguf", "q8_0", 131072 if is_dt else 98304, 0, 24576 if is_dt else 16384, engram="cpu", ot="" if is_dt else make_tail_ot(6, 40)),
                _s("UD-IQ2_XS", "gguf", "q8_0/q4_0", 98304, 0, 16384, engram="cpu", ot="" if is_dt else make_tail_ot(6, 40)),
            ],
            "ultra-context": [
                _s("UD-IQ2_XS", "gguf", "q4_0", 196608 if is_dt else 131072, 0, 24576 if is_dt else 16384, engram="cpu", ot="" if is_dt else make_tail_ot(6, 40)),
                _s("UD-IQ2_XS", "gguf", "q4_0", 131072, 0, 16384, engram="cpu", ot="" if is_dt else make_tail_ot(6, 40)),
            ],
            "multi-slot-swarm": [
                _s("UD-IQ2_XS", "gguf", "q8_0/q4_0", 98304 if is_dt else 65536, 3 if is_dt else 2, 12288 if is_dt else 8192, engram="cpu", ot="" if is_dt else make_tail_ot(6, 40)),
                _s("UD-IQ2_XS", "gguf", "q4_0", 65536, 2, 8192, engram="cpu", ot="" if is_dt else make_tail_ot(6, 40)),
            ],
            "low-vram-fast": (
                [_s("UD-IQ2_XS", "gguf", "q4_0", 65536, 1, 12288, engram="cpu", ot=make_tail_ot(6, 40))]
            ),
        }
    return tier_map[arch_id]


def _flash_next_family_candidates(card: dict[str, Any], arch_id: str, inst: int) -> list[dict[str, Any]]:
    v = float(card["usable_vram_gib"])
    idle = int(card["default_idle_min"])

    def _s(quant: str, kv: str, ctx: int, sub: int, out: int, *, ot_layers: int = 0, ple: str = "iq4_nl", use_mtp: bool | None = None) -> dict[str, Any]:
        s_n = 1 if (card["id"] == "desktop" and inst == 1 and sub == 0) else max(2, inst * (1 + sub) + 1)
        per_ctx, p_comp, c_comp, rep = _budget_compaction(ctx, inst, sub, out)
        return {
            "quant": quant, "inference_engine": "gguf", "kv_type": kv, "ctx": ctx, "kv_pool": ctx,
            "per_instance_ctx": per_ctx, "slots": s_n, "instance_slots": inst, "subagents": sub,
            "spawn_depth": 2 if sub >= 4 else (1 if sub > 0 else 0), "depth": "1",
            "parent_comp": p_comp, "child_comp": c_comp,
            "output_limit": rep, "idle_timeout": idle, "engram": "cpu",
            "ple_quant": ple, "extra_ot": make_tail_ot(ot_layers, 48),
            "mmap_ple": (v < 35 or float(card["ram_gib"]) < 48.0),
            "use_mtp": (v >= 55) if use_mtp is None else use_mtp,
        }

    if v >= 90:
        plans = {
            "balanced":        [_s("UD-Q4_K_XL", "q8_0", 262144, 2, 32768), _s("UD-IQ4_XS", "q8_0", 262144, 2, 32768)],
            "solo-speed":      [_s("UD-IQ4_XS",  "q8_0", 131072, 0, 24576), _s("UD-Q3_K_XL", "q8_0", 131072, 0, 24576)],
            "max-quality":     [_s("UD-Q4_K_XL", "f16",  262144, 0, 32768, ple="q8_0" if card["ram_gib"] >= 110 else "iq4_nl")],
            "deep-context":    [_s("UD-Q4_K_XL", "q8_0", 524288, 0, 32768), _s("UD-IQ4_XS", "q8_0", 524288, 1, 32768)],
            "ultra-context":   [_s("UD-IQ4_XS",  "q4_0", 786432, 0, 32768), _s("UD-Q3_K_XL", "q4_0", 786432, 0, 32768)],
            "multi-slot-swarm":[_s("UD-IQ4_XS",  "q8_0", 393216, 4, 24576), _s("UD-Q3_K_XL", "q8_0", 393216, 4, 24576)],
            "low-vram-fast":   [_s("UD-Q3_K_XL", "q8_0", 262144, 2, 24576)],
        }
    elif v >= 75:
        plans = {
            "balanced":        [_s("UD-IQ4_XS",  "q8_0", 262144, 2, 32768)],
            "solo-speed":      [_s("UD-Q3_K_XL", "q8_0", 131072, 0, 24576)],
            "max-quality":     [_s("UD-Q4_K_XL", "f16",  262144, 0, 32768, ot_layers=10), _s("UD-IQ4_XS", "f16", 262144, 0, 32768)],
            "deep-context":    [_s("UD-IQ4_XS",  "q8_0", 524288, 0, 32768)],
            "ultra-context":   [_s("UD-Q3_K_XL", "q4_0", 786432, 0, 32768), _s("UD-IQ4_XS", "q4_0", 524288, 0, 32768)],
            "multi-slot-swarm":[_s("UD-Q3_K_XL", "q8_0", 393216, 4, 24576)],
            "low-vram-fast":   [_s("UD-IQ3_XXS", "q8_0", 262144, 2, 24576)],
        }
    elif v >= 38:
        plans = {
            "balanced":        [_s("UD-IQ2_XS",  "q8_0", 131072, 1, 24576, ot_layers=14), _s("UD-IQ1_M", "q8_0", 131072, 1, 24576, ot_layers=8)],
            "solo-speed":      [_s("UD-IQ1_S",   "q8_0", 65536,  0, 12288, ot_layers=0), _s("UD-IQ1_S", "q8_0", 65536, 0, 12288, ot_layers=4)],
            "max-quality":     [_s("UD-IQ4_XS",  "q8_0", 131072, 0, 24576, ot_layers=24), _s("UD-Q3_K_XL", "q8_0", 131072, 0, 24576, ot_layers=20)],
            "deep-context":    [_s("UD-IQ2_XS",  "q8_0", 262144, 0, 24576, ot_layers=18), _s("UD-IQ1_M", "q8_0", 262144, 0, 24576, ot_layers=12)],
            "ultra-context":   [_s("UD-IQ1_M",   "q4_0", 393216, 0, 32768, ot_layers=12), _s("UD-IQ1_S", "q4_0", 393216, 0, 32768, ot_layers=10)],
            "multi-slot-swarm":[_s("UD-IQ1_M",   "q8_0", 196608, 3, 16384, ot_layers=12), _s("UD-IQ1_S", "q8_0", 196608, 3, 16384, ot_layers=8)],
            "low-vram-fast":   [_s("UD-Q2_0",    "q8_0", 98304,  0, 16384, ot_layers=10)],
        }
    elif v >= 21:  # 22–32 GB hybrid offload
        off_base = 24 if v >= 30 else 32
        plans = {
            "balanced":        [_s("UD-IQ2_XS",  "q8_0", 65536,  0, 12288, ot_layers=off_base), _s("UD-IQ1_M", "q8_0", 65536, 0, 12288, ot_layers=off_base)],
            "solo-speed":      [_s("UD-IQ1_S",   "q8_0", 32768,  0, 8192,  ot_layers=max(14, off_base - 6))],
            "max-quality":     [_s("UD-Q2_K_XL", "q8_0", 65536,  0, 12288, ot_layers=min(44, off_base + 4))],
            "deep-context":    [_s("UD-IQ1_M",   "q8_0", 131072, 0, 16384, ot_layers=min(44, off_base + 2))],
            "ultra-context":   [_s("UD-IQ1_S",   "q4_0", 196608, 0, 24576, ot_layers=min(44, off_base + 2))],
            "multi-slot-swarm":[_s("UD-IQ1_M",   "q8_0", 98304,  2, 12288, ot_layers=min(44, off_base + 2))],
            "low-vram-fast":   [_s("UD-IQ1_M",   "q8_0", 65536,  0, 12288, ot_layers=off_base - 2)],
        }
    else:  # 15–16 GB cards (Desktop 15.48G / T4 15G): hybrid tail offload + mmap PLE
        is_dt = card["id"] == "desktop"
        plans = {
            "balanced":        [_s("UD-IQ1_S",   "q8_0", 65536,  0, 12288, ot_layers=35 if is_dt else 38), _s("UD-IQ1_S", "q8_0", 49152, 0, 8192, ot_layers=36 if is_dt else 40)],
            "solo-speed":      [_s("UD-IQ1_S",   "q8_0", 32768,  0, 8192,  ot_layers=34 if is_dt else 36)],
            "max-quality":     [_s("UD-IQ1_M",   "q8_0", 49152,  0, 8192,  ot_layers=36 if is_dt else 40), _s("UD-IQ1_M", "q4_0", 32768, 0, 8192, ot_layers=36 if is_dt else 40)],
            "deep-context":    [_s("UD-IQ1_S",   "q8_0", 98304,  0, 16384, ot_layers=36 if is_dt else 40)],
            "ultra-context":   [_s("UD-IQ1_S",   "q4_0", 131072, 0, 16384, ot_layers=36 if is_dt else 40)],
            "multi-slot-swarm":[_s("UD-IQ1_S",   "q4_0", 65536 if is_dt else 98304, 1, 12288, ot_layers=34 if is_dt else 40)],
            "low-vram-fast":   [_s("UD-IQ1_S",   "q4_0", 65536,  0, 12288, ot_layers=37 if is_dt else 42)],
        }
    return plans[arch_id]



def _ds41_family_candidates(card: dict[str, Any], arch_id: str, inst: int) -> list[dict[str, Any]]:
    v = float(card["usable_vram_gib"])
    idle = int(card["default_idle_min"])

    def _s(quant: str, kv: str, ctx: int, sub: int, out: int) -> dict[str, Any]:
        s_n = max(2, inst * (1 + sub) + 1)
        per_ctx, p_comp, c_comp, rep = _budget_compaction(ctx, inst, sub, out)
        return {
            "quant": quant, "inference_engine": "gguf", "kv_type": kv, "ctx": ctx, "kv_pool": ctx,
            "per_instance_ctx": per_ctx, "slots": s_n, "instance_slots": inst, "subagents": sub,
            "spawn_depth": 1 if sub > 0 else 0, "depth": "1",
            "parent_comp": p_comp, "child_comp": c_comp,
            "output_limit": rep, "idle_timeout": idle, "engram": "cpu", "use_mtp": False,
        }

    top_q = "UD-IQ3_XXS" if v >= 240 else ("UD-IQ2_XXS" if v >= 165 else "UD-IQ1_M")
    mid_q = "UD-IQ2_XXS" if v >= 165 else "UD-IQ1_S"
    plans = {
        "balanced":        [_s(mid_q,      "q8_0",      262144 if v >= 135 else 131072, 1, 24576)],
        "solo-speed":      [_s("UD-IQ1_S", "q8_0",      131072, 0, 16384)],
        "max-quality":     [_s(top_q,      "f16" if v >= 175 else "q8_0", 131072, 0, 24576)],
        "deep-context":    [_s(mid_q,      "q8_0",      524288 if v >= 135 else 262144, 1, 32768)],
        "ultra-context":   [_s("UD-IQ1_S", "q8_0/q4_0", 1048576, 0, 32768)],
        "multi-slot-swarm":[_s("UD-IQ1_S", "q8_0",      393216 if v >= 135 else 262144, 4 if v >= 135 else 2, 24576)],
        "low-vram-fast":   [_s("UD-IQ1_M", "q8_0/q4_0", 131072, 0, 16384)],
    }
    return plans[arch_id]


def _rental_model_candidates(card: dict[str, Any], m: dict[str, Any], arch_id: str, inst: int) -> list[dict[str, Any]]:
    v = float(card["usable_vram_gib"])
    idle = int(card["default_idle_min"])
    eng = m["default_engine"]
    hi = v >= 135
    mid = v >= 75

    if eng == "llamacpp":
        fast_kv, qual_kv, deep_kv = "f8_e4m3", "f16", "q8_0/q4_0"
    elif eng == "vllm":
        fast_kv = "f8_e4m3"
        qual_kv = "f8_e4m3" if m.get("default_kv_fp8") else "f16"
        deep_kv = "f8_e4m3"
    else:
        fast_kv, qual_kv, deep_kv = "q8_0", "f16", "q4_0"

    def _grid(want_ctx: int, want_rep: int, kv_try: list[str], sub_opts: list[int], *, use_engine: str = eng, engram: str = "auto") -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for kvt in kv_try:
            for sub in sub_opts:
                s_n = max(inst, inst * (1 + sub))
                for ctx_v in [c for c in reversed(CTX_STEPS) if c <= want_ctx] or [16384]:
                    if use_engine == "llamacpp" and inst > 1:
                        pool_trials = sorted({ctx_v * inst, max(ctx_v, (ctx_v * inst) // 2), ctx_v}, reverse=True)
                    else:
                        pool_trials = [ctx_v]
                    for pool_v in pool_trials:
                        eff_pool_for_budget = pool_v if use_engine in ("llamacpp", "tesolo-v3") else ctx_v * s_n
                        per_ctx, p_comp, c_comp, rep = _budget_compaction(eff_pool_for_budget, inst, sub, want_rep)
                        if use_engine not in ("llamacpp", "tesolo-v3") and per_ctx > ctx_v:
                            per_ctx = ctx_v
                        # P7: always keep output_limit <= 50% of window context
                        rep = _pick_reply(min(ctx_v, per_ctx), want_rep)
                        p_comp = min(p_comp, max(4096, per_ctx - rep))
                        out.append({
                            "inference_engine": use_engine,
                            "kv_type": kvt,
                            "ctx": ctx_v,
                            "kv_pool": pool_v,
                            "per_instance_ctx": per_ctx,
                            "slots": s_n,
                            "instance_slots": inst,
                            "subagents": sub,
                            "spawn_depth": 2 if sub >= 4 else (1 if sub > 0 else 0),
                            "depth": "1",
                            "parent_comp": p_comp,
                            "child_comp": c_comp,
                            "output_limit": rep,
                            "idle_timeout": idle,
                            "engram": engram,
                        })
        return out

    if arch_id == "balanced":
        return _grid(262144 if hi else (131072 if mid else 65536), 24576, [fast_kv, deep_kv], [2, 1, 0])
    if arch_id == "solo-speed":
        return _grid(65536 if hi else 32768, 16384, [fast_kv, deep_kv], [0])
    if arch_id == "max-quality":
        return _grid(131072 if hi else 65536, 32768, [qual_kv, fast_kv, deep_kv], [0])
    if arch_id == "deep-context":
        # Prefer larger context cleanly (try sub=0 alongside sub=1 so deep-context >= balanced)
        return _grid(524288 if hi else (262144 if mid else 131072), 32768, [fast_kv, deep_kv], [1, 0])
    if arch_id == "ultra-context":
        return _grid(1048576 if m["native_ctx"] >= 1048576 else 524288, 65536 if hi else 32768, [deep_kv, fast_kv], [0])
    if arch_id == "multi-slot-swarm":
        swarm_subs = ([4, 2, 1, 0] if inst >= 3 else ([6, 4, 2, 1] if hi else [4, 2, 1, 0]))
        return _grid(131072 if hi else 65536, 16384, [fast_kv, deep_kv], swarm_subs)
    # low-vram-fast: lean footprint & fast warmup on the model's exact rental engine
    return _grid(49152 if hi else 32768, 8192, [deep_kv, fast_kv], [0])


MODEL_SLUGS: dict[str, str] = {
    "qwen4-35b": "qwen4-35b",
    "qwen4-35b-base": "qwen4-35b-base",
    "qwen3.8-flash-next": "flash-next",
    "deepseek-v4.1-flash": "ds41-flash",
    "qwen4:35b-a3b": "qwen4-35b-a3b",
    "qwen3.8-flash-next:125b-a6b-q4_K_M": "flash-next-125b-q4km",
    "qwen3.8:27b": "qwen38-27b",
    "Nanbeige/Nanbeige4.3-33B": "nanbeige-43-33b",
    "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ3_XXS": "ds41-1214-iq3-xxs",
    "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ2_XXS": "ds41-1214-iq2-xxs",
    "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_M": "ds41-1214-iq1-m",
    "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_S": "ds41-1214-iq1-s",
    "nvidia/GLM-5.3-Flash-NVFP4": "glm53-nvfp4",
    "unsloth/GLM-5.3-Flash-GGUF:UD-IQ4_XS": "glm53-iq4-xs",
}


def presets_for_card_model(
    card: str | dict[str, Any],
    model: str,
    *,
    instance_slots: int = 1,
    vram_gb: float | None = None,
    ram_gb: float | None = None,
    bw_gbs: float | None = None,
    gpu_label: str = "",
    vendor: str = "",
) -> list[dict[str, Any]]:
    """Return ~7 carefully tuned, distinct, quick-and-usable presets for any (card, model)."""
    c = dict(card) if isinstance(card, dict) else resolve_card(
        card, gpu_label=gpu_label, vram_gb=vram_gb, ram_gb=ram_gb, bw_gbs=bw_gbs, vendor=vendor
    )
    m = resolve_model(model)
    if m is None:
        return []
    inst = max(1, int(instance_slots or 1))
    card_slug = re.sub(r"[^a-z0-9]+", "-", str(c["id"]).lower()).strip("-")
    model_slug = MODEL_SLUGS.get(m["id"]) or re.sub(r"[^a-z0-9]+", "-", str(m["id"]).lower()).strip("-")
    seen_sigs: set[tuple[Any, ...]] = set()
    presets: list[dict[str, Any]] = []
    balanced_ctx = 0
    balanced_qual = 0.0
    deep_ctx = 0

    for arch in ARCHETYPES:
        aid = arch["short_id"]
        if m["kind"] == "family":
            if m["is_qwen4"]:
                cands = _qwen4_family_candidates(c, m["id"], aid, inst)
            elif m["id"] == "qwen3.8-flash-next":
                cands = _flash_next_family_candidates(c, aid, inst)
            else:
                cands = _ds41_family_candidates(c, aid, inst)
        else:
            cands = _rental_model_candidates(c, m, aid, inst)
            if aid in ("deep-context", "ultra-context"):
                # Sort by largest context first so deep-context >= balanced and ultra-context >= deep-context
                cands = sorted(cands, key=lambda x: (int(x["ctx"]), -int(x["subagents"])), reverse=True)

        max_pct = 91.8 if m["kind"] == "rental" else 95.5
        min_ctx_req = balanced_ctx if aid == "deep-context" else (max(balanced_ctx, deep_ctx) if aid == "ultra-context" else 0)
        min_qual_req = balanced_qual if aid == "max-quality" else 0.0
        _, ev = _fit_candidate_list(
            c, m["id"], cands, max_vram_pct=max_pct,
            min_ctx=min_ctx_req, min_quality=min_qual_req, seen_sigs=seen_sigs,
        )
        if aid == "balanced":
            balanced_ctx = int(ev["settings"]["ctx"])
            balanced_qual = float(ev["quality_pct"])
        elif aid == "deep-context":
            deep_ctx = int(ev["settings"]["ctx"])
        is_v3_lane = aid == "low-vram-fast" and ev["engine"] == "tesolo-v3"
        short_label = "TEQwenQuant Fast" if is_v3_lane else arch["short_label"]
        badge = arch["badge"]
        short_goal = "TESolo v3 1M paged KV · max multi-slot speed" if is_v3_lane else arch["short_goal"]
        pid = f"{card_slug}-{model_slug}-w{inst}-{aid}" if inst > 1 else f"{card_slug}-{model_slug}-{aid}"
        is_recommended = bool(arch["recommended"] and ev["fit_level"] != "danger" and not ev["hard_block"])

        presets.append({
            "id": pid,
            "short_id": aid,
            "card_id": c["id"],
            "model_id": m["id"],
            "instance_slots": inst,
            "name": f"{short_label} ({_fmt_tok(ev['settings']['ctx'])} · {ev['quant']})",
            "short_label": short_label,
            "short_goal": short_goal,
            "badge": badge,
            "recommended": is_recommended,
            "is_default": bool(arch["recommended"]),
            "best_for": arch["best_for"],
            "customizable": True,
            "engines": list(m["engines"]),
            "default_idle_min": int(c["default_idle_min"]),
            "settings": ev["settings"],
            "metrics": {
                "vram_steady_gib": ev["memory"]["vram_steady_gib"],
                "vram_peak_gib": ev["memory"]["vram_peak_gib"],
                "vram_cap_gib": ev["memory"]["vram_effective_cap_gib"],
                "ram_gib": ev["memory"]["ram_gib"],
                "ram_cap_gib": ev["memory"]["ram_cap_gib"],
                "vram_pct": ev["memory"]["vram_pct"],
                "ram_pct": ev["memory"]["ram_pct"],
                "per_lead_ctx": ev["settings"]["per_instance_ctx"],
                "solo_tps": ev["speed"]["solo_tps"],
                "agg_tps": ev["speed"]["agg_tps"],
                "per_slot_tps": ev["speed"]["per_slot_tps"],
                "agg_drops_from_peak": ev["speed"]["agg_drops_from_peak"],
                "quality_pct": ev["quality_pct"],
            },
            "engine_behavior": ev["engine_behavior"],
            "fit_level": ev["fit_level"],
            "confirm_word": ev["confirm_word"],
            "headline": ev["headline"],
            "warnings": ev["warnings"],
            "advisories": ev["advisories"],
            "teq_advisory": ev["teq_advisory"],
        })
    return presets


# ---------------------------------------------------------------------------
# Canonical JSON Export for TEHarness JS & Cross-Language Parity
# ---------------------------------------------------------------------------
def export_canonical_spec() -> dict[str, Any]:
    """Build the complete canonical JSON specification consumed by TEHarness JS & CLI."""
    all_presets: list[dict[str, Any]] = []
    # Export ~7 presets for every supported (card, model) cell:
    # - Family models across Local + Colab + Rental cards
    # - Rental models across Rental/Vast/Colab/Local cards (so any card can inspect any model!)
    for c in CARDS:
        cid = c["id"]
        for m in MODELS:
            mid = m["id"]
            if False:
                continue
            if m["kind"] == "family" and c["vendor"] in ("local", "colab", "rental", "vast"):
                all_presets.extend(presets_for_card_model(c, mid, instance_slots=1))
            elif m["kind"] == "rental" and c["vendor"] in ("rental", "vast", "local"):
                all_presets.extend(presets_for_card_model(c, mid, instance_slots=1))

    return {
        "schemaVersion": SCHEMA_VERSION,
        "defaults": {
            "cloudIdleTimeoutMin": DEFAULT_CLOUD_IDLE_TIMEOUT_MIN,
            "localIdleTimeoutMin": DEFAULT_LOCAL_IDLE_TIMEOUT_MIN,
            "outputLimitDefault": DEFAULT_OUTPUT_LIMIT,
        },
        "physicsConstants": {
            "g4VramGib": G4_VRAM_GIB,
            "desktopUsableVramMib": DESKTOP_USABLE_VRAM_MIB,
            "desktopVramCapGib": DESKTOP_VRAM_CAP_GIB,
            "qwen4KvSideKibPerTok": QWEN4_KV_SIDE_KIB_PER_TOK,
            "qwen4IdxKibPerTok": QWEN4_IDX_KIB_PER_TOK,
            "qwen4StockIdxKibPerTok": QWEN4_STOCK_IDX_KIB_PER_TOK,
            "tesoloV3KvKibPerTok": TESOLO_V3_KV_KIB_PER_TOK,
            "flashNextKvKibPerTok": FLASH_NEXT_KV_KIB_PER_TOK,
            "deepseek41KvKibPerTok": DEEPSEEK41_KV_KIB_PER_TOK,
            "kvScale": KV_SCALE,
            "kvQualityDelta": KV_QUALITY_DELTA,
            "desktopQwen4FixedBaseMib": DESKTOP_QWEN4_FIXED_BASE_MIB,
            "desktopQwen4ComputePerTokMib": DESKTOP_QWEN4_COMPUTE_PER_TOK_MIB,
            "desktopQwen4PerSlotMib": DESKTOP_QWEN4_PER_SLOT_MIB,
            "desktopQwen4PeakBurstBaseMib": DESKTOP_QWEN4_PEAK_BURST_BASE_MIB,
            "desktopQwen4PeakBurstPerSlotMib": DESKTOP_QWEN4_PEAK_BURST_PER_SLOT_MIB,
            "desktopQwen4GgufMib": DESKTOP_QWEN4_GGUF_MIB,
            "qwen4Quants": QWEN4_QUANTS,
            "flashNextQuants": FLASH_NEXT_QUANTS,
            "flashNextPleQuants": FLASH_NEXT_PLE_QUANTS,
            "deepseek41Quants": DEEPSEEK41_QUANTS,
            "ctxSteps": list(CTX_STEPS),
            "replySteps": list(REPLY_STEPS),
        },
        "cards": list(CARDS),
        "bandwidthRules": list(BANDWIDTH_RULES),
        "models": list(MODELS),
        "archetypes": list(ARCHETYPES),
        "presets": all_presets,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ToolsEnabled Unified Preset Catalog & Physics Engine")
    parser.add_argument("--export-json", type=Path, help="Write canonical im-presets-physics.v1.json")
    parser.add_argument("--presets", nargs=2, metavar=("CARD", "MODEL"), help="Print ~7 presets for (card, model)")
    parser.add_argument("--instance-slots", type=int, default=1)
    args = parser.parse_args(argv)
    if args.export_json:
        spec = export_canonical_spec()
        args.export_json.parent.mkdir(parents=True, exist_ok=True)
        args.export_json.write_text(json.dumps(spec, separators=(",", ":")) + "\n", encoding="utf-8")
        print(f"Exported {len(spec['presets'])} presets across {len(spec['cards'])} cards and {len(spec['models'])} models -> {args.export_json}")
        return 0
    if args.presets:
        ps = presets_for_card_model(args.presets[0], args.presets[1], instance_slots=args.instance_slots)
        print(json.dumps(ps, indent=2))
        return 0
    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Prefill batch sizing and Qwen4 Colab GPU memory physics shared by the picker, catalog, and server."""
from __future__ import annotations

import math

# Real RTX PRO 6000 Blackwell VRAM reported by Colab G4 drivers (97,887 MiB = 95.593 GiB).
G4_VRAM_GIB = 97887 / 1024
G4_DRAFT_BUDGET_GIB = G4_VRAM_GIB * 0.95

# Exact Qwen4-35B-A3B per-token KV & QSA indexer cache sizes (settled 2026-12-19 from source + logs):
#   - 10 full-attention QSA layers, n_kv=2, head_dim=256 (K and V each 5,120 elems/tok)
#   - 10 QSA indexer layers, n_head_kv=1, n_embd_head_k_full=2*128=256 elems/tok K-only (is_mla()=true, has_v=false)


#     * Custom llama.cpp-qwen4-fast promotes f8_e4m3 indexer -> F16 (5.0 KiB/tok).
#     * Upstream stock llama.cpp b13358 stores f8_e4m3 directly without F16 promotion (2.5 KiB/tok),
#       though stock_llama_kv_type() maps f8_e4m3 -> q8_0 (2.65625 KiB/tok) when launching stock binaries.
QWEN4_KV_SIDE_KIB_PER_TOK: dict[str, float] = {
    "f16": 10.0,
    "f8_e4m3": 5.0,
    "q8_0": 5.3125,   # 34/32 * 5.0
    "q4_0": 2.8125,   # 18/32 * 5.0
}
QWEN4_IDX_KIB_PER_TOK: dict[str, float] = {
    "f16": 5.0,
    "f8_e4m3": 5.0,      # custom llama-memory-hybrid-idx promotes f8_e4m3 indexer to F16
    "q8_0": 2.65625,     # 34/32 * 2.5
    "q4_0": 1.40625,     # 18/32 * 2.5
}
QWEN4_STOCK_IDX_KIB_PER_TOK: dict[str, float] = {
    "f16": 5.0,
    "f8_e4m3": 2.5,      # stock b13358 stores f8_e4m3 indexer without F16 promotion (1 B/elem)
    "q8_0": 2.65625,     # 34/32 * 2.5
    "q4_0": 1.40625,     # 18/32 * 2.5
}


def _split_kv(kv_type: str) -> tuple[str, str]:
    s = str(kv_type or "f8_e4m3").strip().lower()
    if s == "h_q4_0":
        return "q4_0", "q4_0"
    if "/" in s:
        tk, tv = (part.strip() for part in s.split("/", 1))
        if tk in QWEN4_KV_SIDE_KIB_PER_TOK and tv in QWEN4_KV_SIDE_KIB_PER_TOK:
            return tk, tv
    base = s if s in QWEN4_KV_SIDE_KIB_PER_TOK else "f8_e4m3"
    return base, base


def qwen4_kv_kib_per_tok(kv_type: str) -> float:
    tk, tv = _split_kv(kv_type)
    return QWEN4_KV_SIDE_KIB_PER_TOK[tk] + QWEN4_KV_SIDE_KIB_PER_TOK[tv]


def qwen4_qsa_idx_kib_per_tok(kv_type: str) -> float:
    tk, _ = _split_kv(kv_type)
    return QWEN4_IDX_KIB_PER_TOK[tk]


def qwen4_mtp_kv_kib_per_tok(draft_kv_type: str = "f16") -> float:
    """blk.40 MTP draft context has 1 QSA layer + 1 QSA indexer layer (= 0.1x of main 10 QSA layers)."""
    return 0.1 * (qwen4_kv_kib_per_tok(draft_kv_type) + qwen4_qsa_idx_kib_per_tok(draft_kv_type))


def prefill_batches(target: str, ctx: int, slots: int) -> tuple[int, int]:
    """Smooth prefill (batch, ubatch) sizing keeping ctx * ubatch <= 262144 * 1024."""
    tgt = str(target or "").strip().lower()
    slots_n = max(1, int(slots))
    ctx_n = max(1, int(ctx))
    large_gpu = tgt in ("a100", "h100", "g4") and slots_n <= 2
    batch, ubatch = (4096, 2048) if large_gpu else (2048, 512)
    while ubatch > 8 and ctx_n * ubatch > 262144 * 1024:
        ubatch //= 2
    if ctx_n > 262144 or ctx_n * ubatch > 262144 * 512:
        batch = min(batch, max(slots_n, 4 * ubatch))
    return batch, ubatch


def qwen4_tgt_n_seq(target: str, slots: int, *, include_mtp: bool = True) -> int:
    """Effective ctx_tgt n_seq_max after llama-context.cpp SpecInfer Tree-MTP auto-expansion."""
    slots_n = max(1, int(slots))
    if not include_mtp or slots_n < 2:
        return slots_n
    tgt = str(target or "").strip().lower()
    # llama-context.cpp auto-expands n_seq_max by +2 on >=24 GiB GPUs (A100/G4/H100) and +1 on 12..24 GiB (T4/L4).
    extra = 2 if tgt in ("a100-40", "a100", "g4", "h100") else 1
    return slots_n + extra


def qwen4_qsa_compute_gib(ctx: int, n_seq: int, ubatch: int) -> float:
    """Exact QSA k-pool compute buffer reserved by llama-memory-hybrid-idx + qwen4exp::build_qsa_sel.

    In llama_memory_hybrid_idx_context(init_full), n_pool_max = (ctx // 4) * n_seq_max.
    Peak CUDA0 reservation in build_qsa_sel is max of:
      - Phase 1 (pooling): rows (512) + pooled_new (128) + dev inputs (15) + pool_mask (0.5*ub) per (ctx * n_seq)
      - Phase 2 (scoring + mask): (143 + 1.5*ub) per (ctx * n_seq) + sel (2*ub) per ctx.
    """
    ctx_n = max(0, int(ctx))
    seq_n = max(1, int(n_seq))
    ub = max(8, int(ubatch))
    if ctx_n <= 0:
        return 0.0
    phase1 = (655.0 + 0.5 * ub) * ctx_n * seq_n
    phase2 = (143.0 + 1.5 * ub) * ctx_n * seq_n + 2.0 * ctx_n * ub
    return max(phase1, phase2) / (1024.0 ** 3)


def long_context_workspace_gib(
    target: str,
    ctx: int,
    slots: int,
    *,
    include_mtp: bool = True,
    is_flash_next: bool = False,
) -> float:
    """Compute-graph CUDA0 workspace for Colab launches (0.0 on Desktop, which models compute separately)."""
    tgt = str(target or "").strip().lower()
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
    n_seq_tgt = qwen4_tgt_n_seq(tgt, slots, include_mtp=include_mtp)
    return qwen4_qsa_compute_gib(ctx, n_seq_tgt, ubatch)


def qwen4_colab_steady_overhead_gib(slots: int) -> float:
    """Steady CUDA context + LoRA bank + fixed non-QSA compute graph overhead on Colab."""
    return 0.95 + 0.035 * min(max(1, int(slots)), 32)


def qwen4_colab_peak_burst_gib(slots: int) -> float:
    """Allocator fragmentation / runtime peak burst headroom on Colab."""
    return 0.20 if max(1, int(slots)) <= 8 else 0.35


def g4_qwen4_overhead_gib(slots: int) -> float:
    """Combined steady + peak-burst non-KV/non-QSA overhead for Colab Qwen4."""
    return qwen4_colab_steady_overhead_gib(slots) + qwen4_colab_peak_burst_gib(slots)


def qwen4_draft_vram_gib(
    ctx: int,
    slots: int = 1,
    *,
    draft_kv_type: str = "f16",
    draft_ubatch: int = 64,
) -> float:
    """Total CUDA0 VRAM for Qwen4-35B draft-mtp context (blk.40 KV + QSA indexer + QSA k-pool compute)."""
    ctx_n = max(0, int(ctx))
    slots_n = max(1, int(slots))
    if ctx_n <= 0:
        return 0.0
    kv_gib = (ctx_n * qwen4_mtp_kv_kib_per_tok(draft_kv_type)) / (1024.0 * 1024.0)
    compute_gib = qwen4_qsa_compute_gib(ctx_n, slots_n, draft_ubatch)
    return kv_gib + compute_gib


def g4_draft_cache_gib(ctx: int, slots: int = 18) -> float:
    """Backwards-compatible alias for qwen4_draft_vram_gib."""
    return qwen4_draft_vram_gib(ctx, slots)


def g4_draft_fits(base_vram: float, ctx: int, slots: int = 18) -> bool:
    """Check whether base_vram + MTP draft fits within G4's 95% budget."""
    return base_vram + qwen4_draft_vram_gib(ctx, slots) <= G4_DRAFT_BUDGET_GIB


# ---------------------------------------------------------------------------
# Engine-aware physics: Stock llama.cpp ("gguf") vs TESolo v3 ("tesolo-v3")
# ---------------------------------------------------------------------------
TESOLO_V3_SUPPORTED_TARGETS = ("desktop", "l4", "g4")
TESOLO_V3_KV_TYPES = ("h_q4_0", "q8_0", "fp16")
STOCK_LLAMA_KV_TYPES = ("f16", "q8_0", "q8_0/q4_0", "q4_0")

# TESolo v3 per-token paged KV + q8_row QSA indexer sizes (10 QSA + 10 indexer layers).
TESOLO_V3_KV_KIB_PER_TOK: dict[str, float] = {
    "h_q4_0": 5.625 + 2.65625,   # 8.28125 KiB/tok
    "q8_0": 10.625 + 2.65625,    # 13.28125 KiB/tok
    "fp16": 20.0 + 2.65625,      # 22.65625 KiB/tok
}


def stock_llama_kv_type(kv_type: str) -> str:
    """Map any preset KV dtype onto what unmodified stock llama.cpp runs (f8_e4m3 -> q8_0)."""
    s = str(kv_type or "q8_0").strip().lower()
    if s in ("f8_e4m3", "fp8", "fp8_e4m3"):
        return "q8_0"
    if s in ("h_q4_0",):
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
    """Map KV dtype onto TESolo v3 paged-KV dtypes (h_q4_0, q8_0, fp16)."""
    s = str(kv_type or "h_q4_0").strip().lower()
    if s in ("h_q4_0", "q4_0", "q8_0/q4_0", "f8_e4m3", "fp8", "fp8_e4m3"):
        return "h_q4_0"
    if s in ("fp16", "f16"):
        return "fp16"
    return "q8_0"


def colab_dynamic_cache_ram_gib(
    target: str,
    ram_cap_gib: float,
    slots: int,
    *,
    is_flash_next: bool = False,
    ple_quant: str = "bundled",
    base_ram_gib: float = 0.0,
) -> float:
    """Expected dynamic --cache-ram budget (GiB): half of free VM RAM, capped at 80 GiB on G4/A100/H100."""
    tgt = str(target or "").strip().lower()
    slots_n = max(1, int(slots))
    if tgt == "desktop":
        return 4.0 if slots_n > 1 else 0.0
    if is_flash_next and tgt in ("t4", "l4", "a100-40"):
        return 0.0
    if not is_flash_next and tgt not in ("a100", "h100", "g4") and slots_n <= 1:
        return 0.0
    free_est = max(0.0, float(ram_cap_gib) - float(base_ram_gib) - 4.0)
    half_free = free_est * 0.50
    if is_flash_next:
        cap = 16.0 if ple_quant != "q8_0" else 8.0
        return round(min(cap, half_free), 2)
    cap = 80.0 if tgt in ("a100", "h100", "g4") else 16.0
    floor = 16.0 if (tgt in ("a100", "h100", "g4") and free_est >= 24.0) else (4.0 if slots_n > 1 and free_est >= 8.0 else 0.0)
    return round(max(floor, min(cap, half_free)), 2)


def tesolo_v3_memory_physics(
    target: str,
    vram_cap_gib: float,
    ram_cap_gib: float,
    ctx: int,
    slots: int,
    kv_type: str,
    *,
    include_loras: bool = True,
    gpu_hot_kv_mib: int | None = None,
) -> dict:
    """Exact VRAM / Host-RAM / CPU-spill physics for multi-slot KV pool memory physics."""
    tgt = str(target or "").strip().lower()
    slots_n = max(1, int(slots))
    ctx_n = max(1024, int(ctx))
    v3_kv = normalize_tesolo_v3_kv(kv_type)
    kv_kib = TESOLO_V3_KV_KIB_PER_TOK[v3_kv]

    # Measured sm_120a silicon footprint (2026-12-17 tesolo-v3 --check-vram on 16 GB Desktop GPU 16G):
    
    #   Verify/MTP/GDN CUDA graphs + arena + 4-way TinyLFU GPU row cache auto-sized in tesolo_v3_branch.sh:
    #     Base 8-slot (4way32k, hot=96, fp16 GDN): 15.05 GiB (436 MiB free)
    #     Multi-LoRA 8-slot (4way8k, hot=64, q8_0 GDN): 15.03 GiB (454 MiB free)
    #     Base 16-slot (4way16k, hot=64, q8_0 GDN): 15.04 GiB (451 MiB free)
    #     Multi-LoRA 16-slot (4way4k, hot=64, q8_0 GDN): 14.93 GiB (559 MiB free)
    if tgt == "desktop":
        slab_gib = 14.16 if include_loras else 13.90
        gdn_per_slot = 0.025 if (slots_n >= 12 or include_loras) else 0.032
        deltanet_gib = round(gdn_per_slot * slots_n, 2)
        if include_loras:
            overhead_gib = 0.34 if slots_n >= 12 else 0.44
        else:
            overhead_gib = 0.50 if slots_n >= 12 else 0.62
        fixed_vram_gib = slab_gib + deltanet_gib + overhead_gib
        total_kv_gib = (ctx_n * kv_kib) / (1024.0 * 1024.0)
        default_hot_mib = 64 if (slots_n >= 12 or include_loras) else 96
        eff_hot_mib = min(default_hot_mib, int(gpu_hot_kv_mib)) if (gpu_hot_kv_mib is not None and int(gpu_hot_kv_mib) > 0) else default_hot_mib
        hot_kv_gib = min(total_kv_gib, eff_hot_mib / 1024.0)
    else:
        slab_gib = 14.65 if include_loras else 14.38
        gdn_per_slot = 0.032
        deltanet_gib = round(gdn_per_slot * slots_n, 2)
        overhead_gib = round(0.10 + 0.005 * min(slots_n, 32), 2)
        fixed_vram_gib = slab_gib + deltanet_gib + overhead_gib
        total_kv_gib = (ctx_n * kv_kib) / (1024.0 * 1024.0)
        if gpu_hot_kv_mib is not None and int(gpu_hot_kv_mib) > 0:
            hot_kv_gib = min(total_kv_gib, int(gpu_hot_kv_mib) / 1024.0)
        else:
            avail_for_kv = max(0.11, float(vram_cap_gib) - fixed_vram_gib - 1.50)
            hot_kv_gib = min(total_kv_gib, avail_for_kv)

    cold_kv_gib = max(0.0, total_kv_gib - hot_kv_gib)
    hot_ratio = 1.0 if total_kv_gib <= 1e-6 else max(0.0, min(1.0, hot_kv_gib / total_kv_gib))
    spills_to_cpu = cold_kv_gib > 0.05

    steady_vram_gib = round(fixed_vram_gib + hot_kv_gib, 2)
    max_vram_gib = round(steady_vram_gib + (0.08 if tgt == "desktop" else 0.35), 2)

    # Host RAM: OS (2.8) + Q8_0 PLE shard mmap/pinned (~10.5 GiB resident active subset; 11.5 GiB peak)
    # + cold paged KV in pinned/host RAM + prefix cache.
    ple_ram_gib = 11.0
    prefix_cache_gib = 1.0 if tgt == "desktop" else round(min(48.0, max(2.0, (float(ram_cap_gib) - 18.0 - cold_kv_gib) * 0.35)), 1)
    host_ram_gib = round(2.8 + ple_ram_gib + cold_kv_gib + prefix_cache_gib, 1)

    return {
        "kv_type": v3_kv,
        "slab_gib": round(slab_gib, 2),
        "deltanet_gib": deltanet_gib,
        "overhead_gib": overhead_gib,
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
        "arch_supported": tgt in TESOLO_V3_SUPPORTED_TARGETS,
    }


def estimate_stock_llama_throughput(
    target: str,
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
) -> dict:
    """Honest, empirically calibrated solo and multi-slot aggregate tok/s for Stock llama.cpp.

    Models two real effects missed by linear solo*batch scaling:
      1. Speculative decoding (MTP) speedup compresses under multi-slot batching.
      2. Stock llama.cpp on 256-expert MoE models saturates/flattens past ~4-6 concurrent streams
         and slightly declines past ~10-12 streams due to expert fanout + graph/prefill contention.
    """
    tgt = str(target or "").strip().lower()
    streams = max(1, int(active_streams))
    inst_n = max(1, int(inst_slots))

    if is_deepseek41:
        cpu_frac = (offloaded_layers / 40.0) * 0.65
        gpu_act = float(active_gb) * (1.0 - cpu_frac * 0.90)
        cpu_act = float(active_gb) * (cpu_frac * 0.90)
        mem_ms = (gpu_act * 1000.0) / max(400.0, float(bw_gbs)) + (cpu_act * 1000.0) / 160.0 + 6.5
        base_solo = max(12.0, min(95.0, 1000.0 / (3.0 + mem_ms)))
        solo_mtp = 1.0
    elif is_flash_next:
        eff_active = float(active_gb) + 1.50
        arch_eff = {"desktop": 0.34, "t4": 0.22, "l4": 0.26, "a100-40": 0.20, "a100": 0.20, "g4": 0.30, "h100": 0.30}.get(tgt, 0.25)
        engram_pen = 0.82
        ot_mult = 1.0 / (1.0 + 0.125 * offloaded_layers) if offloaded_layers > 0 else 1.0
        base_solo = max(5.0 if offloaded_layers > 0 else 15.0, (float(bw_gbs) / eff_active) * arch_eff * engram_pen * ot_mult)
        solo_mtp = ({"desktop": 1.30, "t4": 1.25, "l4": 1.30, "a100-40": 1.35, "a100": 1.38, "g4": 1.40, "h100": 1.45}.get(tgt, 1.35)) if use_mtp else 1.0
    else:
        # Stock upstream llama.cpp (b13358) on Qwen4-35B-A3B: no custom SM120a fused kernels / no Tree-MTP.
        eff_active = float(active_gb) + 0.85
        arch_eff = {"desktop": 0.44, "t4": 0.27, "l4": 0.31, "a100-40": 0.22, "a100": 0.22, "g4": 0.33, "h100": 0.33}.get(tgt, 0.28)
        engram_pen = 0.86 if engram == "cpu" else 1.0
        ot_mult = 1.0 / (1.0 + 0.125 * offloaded_layers) if offloaded_layers > 0 else 1.0
        base_solo = max(14.0, (float(bw_gbs) / eff_active) * arch_eff * engram_pen * ot_mult)
        solo_mtp = ({"desktop": 1.42, "t4": 1.28, "l4": 1.36, "a100-40": 1.44, "a100": 1.44, "g4": 1.48, "h100": 1.52}.get(tgt, 1.40)) if use_mtp else 1.0

    raw_solo = base_solo * solo_mtp
    # Per-layer kernel-launch & MoE dispatch latency floor (~1.6 ms/tok -> realistic ~550-600 tok/s solo cap on B200/B300)
    solo_cap = 580.0 if not is_flash_next else 420.0
    solo_tps = max(5, int(round(raw_solo / math.sqrt(1.0 + (raw_solo / solo_cap) ** 2))))
    eff_base_solo = solo_tps / max(1.0, solo_mtp)

    def _agg_for_n(n: int) -> int:
        if n <= 1:
            return solo_tps
        # Base batch scaling saturates sharply on stock llama.cpp (MoE 256-expert fanout + graph rebuilds).
        if engram == "cpu" or is_flash_next or is_deepseek41:
            # CPU-Engram / offloaded: mild batch gain peaking around ~1.30-1.45x base, flattening/dipping past B=8.
            climb = 1.0 + 0.42 * (1.0 - (0.72 ** (n - 1)))
            contention_pen = 1.0 if n <= 8 else max(0.84, 1.0 - 0.018 * (n - 8))
            base_mult = climb * contention_pen
        else:
            # GPU-Engram (G4/A100/H100): climbs cleanly through B=4..6 (~2.1-2.4x base), then flattens/dips slightly at B>=12.
            climb = 1.0 + 1.55 * (1.0 - (0.70 ** (n - 1)))
            contention_pen = 1.0 if n <= 8 else max(0.78, 1.0 - 0.024 * (n - 8))
            base_mult = climb * contention_pen
        # Concurrent MTP effectiveness decays as batch grows (more experts touched per verify step).
        if solo_mtp > 1.0:
            conc_mtp = 1.0 + (solo_mtp - 1.0) * max(0.18, 1.0 / (1.0 + 0.28 * (n - 1)))
        else:
            conc_mtp = 1.0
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
    target: str,
    bw_gbs: float,
    *,
    active_streams: int,
    inst_slots: int,
    hot_ratio: float,
    ctx: int,
) -> dict:
    """Empirically calibrated solo & multi-slot tok/s for TESolo v3 (sm120_v7_tesolo_v3_silicon_proof + 1M proof)."""
    tgt = str(target or "").strip().lower()
    streams = max(1, int(active_streams))
    inst_n = max(1, int(inst_slots))

    # Measured 16 GB Desktop GPU (180 W, 448 GB/s, 2026-12-17 tesolo-v3: 4-way TinyLFU GPU row cache,
    # verify/MTP/GDN CUDA graphs, fused MTP LM-head, paired MoE expert-r2, --mtp-vocab-limit 32768):
    #   fair-h2h01: B=1 131-154 tok/s (beats stock b13358 by 12-18%), B=8 ~428 (near-full 1M) to ~664 (cached), B=16 ~831 warmed.
    bw_scale = {
        "desktop": 1.00,
        "l4": 0.58,      # 300 GB/s Ada sm_89
        "g4": 2.55,      # 1800 GB/s Blackwell sm_120a (conservative vs 4x peak BW)
    }.get(tgt, max(0.45, min(2.60, float(bw_gbs) / 448.0 * 0.70)))

    def _gpu_hot_agg(n: int) -> float:
        if n <= 1:
            return 135.0 * bw_scale
        if n <= 4:
            # 135 -> 380 across B=1..4
            return (135.0 + (380.0 - 135.0) * ((n - 1) / 3.0)) * bw_scale
        if n <= 8:
            # 380 -> 620 across B=4..8
            return (380.0 + (620.0 - 380.0) * ((n - 4) / 4.0)) * bw_scale
        if n <= 16:
            # 620 -> 830 across B=8..16
            return (620.0 + (830.0 - 620.0) * ((n - 8) / 8.0)) * bw_scale
        return (830.0 + 20.0 * min(n - 16, 16)) * bw_scale

    # With 4-way TinyLFU GPU row cache + zero-copy mapped cold KV (TESOLO_MAPPED_KV=3),
    # active solo prompts stay GPU-cached (~135 tok/s) and near-full 1M 8-slot edits sustain ~428-620 agg tok/s.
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
        "per_agent_tps": per_agent_tps,
        "concurrent_inst_tps": concurrent_inst_tps,
        "spills_to_cpu": hot_ratio < 0.85,
        "agg_drops_from_peak": False,
    }


# ---------------------------------------------------------------------------

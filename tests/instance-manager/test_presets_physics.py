"""Unit, physics parity, preset differentiation, and privacy/safety guard tests for tegpu_presets.py."""
from __future__ import annotations
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import json
import re
import sys
import unittest
from pathlib import Path

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
sys.path.insert(0, str(ROOT / "cli"))
import tegpu_presets as tp  # noqa: E402

SURFACE_SVC = _IM_ROOT / "cli"
CATALOG_JSON = tp.physics_catalog_path()


class PresetCatalogCoverageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = json.loads(CATALOG_JSON.read_text(encoding="utf-8"))

    def test_exported_json_matches_live_generator(self):
        live = tp.export_canonical_spec()
        self.assertEqual(self.spec["schemaVersion"], 1)
        self.assertEqual(self.spec["defaults"], live["defaults"])
        self.assertEqual(len(self.spec["presets"]), len(live["presets"]))
        self.assertEqual(self.spec["presets"], live["presets"])

    def test_globally_unique_preset_ids_and_self_consistent_reevaluation(self):
        ids = [p["id"] for p in self.spec["presets"]]
        self.assertEqual(len(ids), len(set(ids)), "Preset IDs must be globally unique across all cards & models")
        for p in self.spec["presets"]:
            ev = tp.evaluate_config(p["card_id"], p["model_id"], p["settings"])
            self.assertAlmostEqual(ev["memory"]["vram_peak_gib"], p["metrics"]["vram_peak_gib"], delta=0.01, msg=p["id"])
            self.assertAlmostEqual(ev["memory"]["ram_gib"], p["metrics"]["ram_gib"], delta=0.1, msg=p["id"])
            self.assertEqual(ev["speed"]["solo_tps"], p["metrics"]["solo_tps"], msg=p["id"])
            self.assertEqual(ev["speed"]["agg_tps"], p["metrics"]["agg_tps"], msg=p["id"])
            self.assertEqual(ev["fit_level"], p["fit_level"], msg=p["id"])
            self.assertEqual([w["code"] for w in ev["warnings"]], [w["code"] for w in p["warnings"]], msg=p["id"])

    def test_seven_distinct_presets_per_card_model_with_idle_and_output_limits(self):
        by_cm: dict[tuple[str, str], list[dict]] = {}
        for p in self.spec["presets"]:
            by_cm.setdefault((p["card_id"], p["model_id"]), []).append(p)
        self.assertGreaterEqual(len(by_cm), 200)
        expected_ids = [a["short_id"] for a in tp.ARCHETYPES]
        for (cid, mid), ps in by_cm.items():
            with self.subTest(card=cid, model=mid):
                self.assertEqual(len(ps), 7)
                self.assertEqual([p["short_id"] for p in ps], expected_ids)
                self.assertEqual(sum(1 for p in ps if p["is_default"]), 1)
                c = tp.CARD_BY_ID[cid]
                m = tp.MODEL_BY_ID[mid]
                by_aid = {p["short_id"]: p for p in ps}
                # P2: recommended strictly requires fit_level != "danger" and not hard_block
                for p in ps:
                    if p["recommended"]:
                        self.assertNotEqual(p["fit_level"], "danger", p["id"])
                        self.assertFalse(p.get("hard_block", False), p["id"])
                if c["usable_vram_gib"] >= m["recommended_min_vram_gib"]:
                    self.assertEqual(sum(1 for p in ps if p["recommended"]), 1, (cid, mid))
                # P1: rental models strictly stay on their rental engine
                if m["kind"] == "rental":
                    for p in ps:
                        self.assertEqual(p["settings"]["inference_engine"], m["default_engine"], p["id"])
                # Public release exposes only real open/stock engines
                for p in ps:
                    self.assertIn(p["settings"]["inference_engine"], ("gguf", "llamacpp", "ollama", "vllm"), p["id"])
                # P3: max-quality >= balanced quality on recommended cards
                if c["usable_vram_gib"] >= m["recommended_min_vram_gib"]:
                    self.assertGreaterEqual(
                        by_aid["max-quality"]["metrics"]["quality_pct"],
                        by_aid["balanced"]["metrics"]["quality_pct"],
                        f"P3 max-quality < balanced on {(cid, mid)}",
                    )
                # P4: balanced <= deep-context <= ultra-context on all fitting cells
                if by_aid["balanced"]["fit_level"] != "danger" and by_aid["deep-context"]["fit_level"] != "danger":
                    self.assertLessEqual(
                        by_aid["balanced"]["settings"]["ctx"],
                        by_aid["deep-context"]["settings"]["ctx"],
                        f"P4 deep-context < balanced on {(cid, mid)}",
                    )
                if by_aid["deep-context"]["fit_level"] != "danger" and by_aid["ultra-context"]["fit_level"] != "danger":
                    self.assertLessEqual(
                        by_aid["deep-context"]["settings"]["ctx"],
                        by_aid["ultra-context"]["settings"]["ctx"],
                        f"P4 ultra-context < deep-context on {(cid, mid)}",
                    )
                # P5: NVFP4 on non-Blackwell cards MUST emit NON_BLACKWELL_NVFP4
                if m.get("quant_short") == "NVFP4" and c.get("arch") not in tp.BLACKWELL_ARCHS:
                    for p in ps:
                        self.assertIn("NON_BLACKWELL_NVFP4", {w["code"] for w in p["warnings"]}, p["id"])
                sigs = set()
                for p in ps:
                    for req in ("badge", "short_label", "short_goal", "recommended", "best_for",
                                "engines", "metrics", "engine_behavior", "advisories", "warnings",
                                "fit_level", "confirm_word", "customizable"):
                        self.assertIn(req, p)
                    self.assertTrue(p["customizable"])
                    s = p["settings"]
                    # P7: output token limit strictly <= 50% of window context
                    self.assertGreater(s["output_limit"], 0)
                    self.assertLessEqual(s["output_limit"], s["ctx"] // 2, p["id"])
                    # P6: realistic stock llama.cpp solo tok/s ceiling (<=600 tok/s even on B200/B300)
                    if s["inference_engine"] in ("gguf", "llamacpp"):
                        self.assertLessEqual(p["metrics"]["solo_tps"], 600, p["id"])
                    # Default idle auto-stop: 15 min on cloud/rentals, 0 on local
                    want_idle = 15 if c["is_cloud"] else 0
                    self.assertEqual(s["idle_timeout"], want_idle)
                    self.assertEqual(p["default_idle_min"], want_idle)
                    # Recommended cards must never ship danger presets
                    if c["usable_vram_gib"] >= m["recommended_min_vram_gib"]:
                        self.assertNotEqual(p["fit_level"], "danger", (cid, mid, p["id"], p["headline"]))
                    sig = (s["inference_engine"], s["quant"], s["kv_type"], s["ctx"],
                           s["slots"], s["subagents"], s["engram"], s["extra_ot"], s["output_limit"])
                    sigs.add(sig)
                self.assertEqual(len(sigs), 7, f"Duplicate presets in {(cid, mid)}")

    def test_rental_high_slot_b200_ds41_swarm_stays_under_92pct_ok(self):
        for inst in (1, 2, 3, 4, 6, 8):
            ps = tp.presets_for_card_model("rental-b200", "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_S", instance_slots=inst)
            self.assertEqual(len(ps), 7)
            for p in ps:
                self.assertEqual(p["fit_level"], "ok", (inst, p["id"], p["headline"]))
                self.assertLessEqual(p["metrics"]["vram_pct"], 92.0, (inst, p["id"], p["metrics"]["vram_pct"]))

    def test_presets_are_card_tuned_not_copy_pasted(self):
        t4_ps = tp.presets_for_card_model("t4", "qwen4-35b")
        g4_ps = tp.presets_for_card_model("g4", "qwen4-35b")
        dt_ps = tp.presets_for_card_model("desktop", "qwen4-35b")
        self.assertNotEqual(t4_ps[0]["settings"]["quant"], g4_ps[0]["settings"]["quant"])
        self.assertLess(t4_ps[0]["settings"]["ctx"], g4_ps[0]["settings"]["ctx"])
        self.assertGreater(g4_ps[0]["metrics"]["solo_tps"], t4_ps[0]["metrics"]["solo_tps"])
        self.assertEqual(dt_ps[0]["settings"]["idle_timeout"], 0)
        self.assertEqual(g4_ps[0]["settings"]["idle_timeout"], 15)


class PhysicsAndWarningsTests(unittest.TestCase):
    def test_qwen4_qsa_indexer_and_colab_prefill_parity(self):
        self.assertAlmostEqual(tp.qwen4_qsa_idx_kib_per_tok("f16"), 5.0, places=6)
        self.assertAlmostEqual(tp.qwen4_qsa_idx_kib_per_tok("f8_e4m3"), 5.0, places=6)
        self.assertAlmostEqual(tp.qwen4_qsa_idx_kib_per_tok("f8_e4m3", stock=True), 2.5, places=6)
        self.assertAlmostEqual(tp.qwen4_qsa_idx_kib_per_tok("q8_0"), 2.65625, places=6)
        self.assertAlmostEqual(tp.qwen4_qsa_idx_kib_per_tok("q4_0"), 1.40625, places=6)

        if (SURFACE_SVC / "im_prefill.py").is_file():
            sys.path.insert(0, str(SURFACE_SVC))
            import im_prefill as cp
            for kv in ("f16", "f8_e4m3", "q8_0", "q8_0/q4_0", "q4_0"):
                self.assertAlmostEqual(tp.qwen4_kv_kib_per_tok(kv), cp.qwen4_kv_kib_per_tok(kv), places=6)
                self.assertAlmostEqual(tp.qwen4_qsa_idx_kib_per_tok(kv), cp.qwen4_qsa_idx_kib_per_tok(kv), places=6)

    def test_engine_specific_behaviors_and_warnings(self):
        # 1. Ollama overflow -> CPU spill slowdown, NOT OOM crash
        ev_ol = tp.evaluate_config("rental-l40s", "qwen3.8:27b", {"slots": 4, "ctx": 131072, "output_limit": 8192})
        self.assertEqual(ev_ol["fit_level"], "danger")
        self.assertEqual(ev_ol["engine_behavior"], "cpu_spill")
        self.assertFalse(ev_ol["hard_block"])
        self.assertEqual(ev_ol["confirm_word"], "RENT UNSAFE")
        self.assertIn("OLLAMA_CPU_SPILL", {w["code"] for w in ev_ol["warnings"]})
        ev_ol_ok = tp.evaluate_config("rental-l40s", "qwen3.8:27b", {"slots": 1, "ctx": 32768, "output_limit": 8192})
        self.assertLess(ev_ol["speed"]["solo_tps"], ev_ol_ok["speed"]["solo_tps"])

        # 2. vLLM boot OOM -> hard startup crash warning (still overridable)
        ev_vllm = tp.evaluate_config("rental-h200", "Nanbeige/Nanbeige4.3-33B", {"slots": 1, "ctx": 524288, "output_limit": 8192})
        self.assertEqual(ev_vllm["fit_level"], "danger")
        self.assertEqual(ev_vllm["engine_behavior"], "likely_oom")
        self.assertFalse(ev_vllm["hard_block"])
        self.assertIn("VRAM_OOM_CRASH", {w["code"] for w in ev_vllm["warnings"]})

        # 3. Stock llama.cpp multi-slot aggregate tok/s drop-off warning
        ev_drop = tp.evaluate_config("g4", "qwen4-35b", {
            "quant": "UD-Q5_K_XL", "engram": "gpu", "ctx": 524288, "slots": 18,
            "subagents": 15, "kv_type": "q8_0", "output_limit": 16384, "inference_engine": "gguf",
        })
        self.assertTrue(ev_drop["speed"]["agg_drops_from_peak"])
        self.assertLess(ev_drop["speed"]["agg_tps"], ev_drop["speed"]["peak_agg_tps"])
        self.assertIn("AGG_TPS_DROP", {w["code"] for w in ev_drop["warnings"]})

        # 4. L4 overflow on Qwen4 emits honest VRAM danger warning with zero private-engine advisories
        ev_adv = tp.evaluate_config("l4", "qwen4-35b", {
            "quant": "UD-Q5_K_XL", "engram": "cpu", "ctx": 262144, "slots": 8,
            "subagents": 6, "kv_type": "q8_0", "output_limit": 16384, "inference_engine": "gguf",
        })
        self.assertEqual(ev_adv["fit_level"], "danger")
        self.assertNotIn("teq_advisory", ev_adv)
        self.assertNotIn("GGUF_FITS_AS_TEQ", {a["code"] for a in ev_adv["advisories"]})

        # 5. Output limit >= context -> INVALID_TOKEN_LIMITS
        ev_lim = tp.evaluate_config("rental-l40s", "qwen4:35b-a3b", {"ctx": 16384, "output_limit": 16384})
        self.assertEqual(ev_lim["fit_level"], "danger")
        self.assertIn("INVALID_TOKEN_LIMITS", {w["code"] for w in ev_lim["warnings"]})

        # 6. Idle auto-stop off on cloud -> IDLE_AUTO_STOP_OFF advisory
        ev_idle = tp.evaluate_config("g4", "qwen4-35b", {"quant": "UD-Q6_K_XL", "ctx": 131072, "idle_timeout": 0})
        self.assertIn("IDLE_AUTO_STOP_OFF", {a["code"] for a in ev_idle["advisories"]})

        # 7. Explicit ollama / vllm engine override on family models must NOT silently revert to gguf (#36)
        ev_fam_ol = tp.evaluate_config("desktop", "qwen4-35b", {
            "inference_engine": "ollama", "quant": "UD-IQ2_XS", "ctx": 524288, "slots": 2, "output_limit": 8192,
        })
        self.assertEqual(ev_fam_ol["engine"], "ollama")
        self.assertEqual(ev_fam_ol["engine_behavior"], "cpu_spill")
        self.assertIn("OLLAMA_CPU_SPILL", {w["code"] for w in ev_fam_ol["warnings"]})
        ev_fam_vllm = tp.evaluate_config("desktop", "qwen4-35b", {
            "inference_engine": "vllm", "quant": "UD-IQ2_XS", "ctx": 524288, "slots": 1, "output_limit": 8192,
        })
        self.assertEqual(ev_fam_vllm["engine"], "vllm")
        self.assertEqual(ev_fam_vllm["engine_behavior"], "likely_oom")
        self.assertIn("VRAM_OOM_CRASH", {w["code"] for w in ev_fam_vllm["warnings"]})

    def test_zero_unauthorized_hard_blockers_and_missing_files_preflight(self):
        # Huge model on small card must warn (danger + override), NEVER hard_block
        ev_huge = tp.evaluate_config("rental-l40s", "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ3_XXS", {"ctx": 65536})
        self.assertEqual(ev_huge["fit_level"], "danger")
        self.assertFalse(ev_huge["hard_block"])
        self.assertEqual(ev_huge["confirm_word"], "RENT UNSAFE")

        # Missing launch files MUST hard_block
        ev_miss = tp.evaluate_config("l4", "qwen4-35b-base", {"ctx": 524288}, missing_files=["model-weights.gguf"])
        self.assertTrue(ev_miss["hard_block"])
        self.assertEqual(ev_miss["fit_level"], "hard_block")
        self.assertEqual(ev_miss["engine_behavior"], "hard_block")
        self.assertIsNone(ev_miss["confirm_word"])
        self.assertIn("MISSING_LAUNCH_FILES", {w["code"] for w in ev_miss["warnings"]})

    def test_dynamic_vast_and_nebius_bandwidth_resolution(self):
        self.assertEqual(tp.gpu_bandwidth_gbs(24, "RTX 4090"), 1008.0)
        self.assertEqual(tp.gpu_bandwidth_gbs(32, "RTX 5090"), 1792.0)
        self.assertEqual(tp.gpu_bandwidth_gbs(24, "L4"), 300.0)
        self.assertEqual(tp.gpu_bandwidth_gbs(48, "A40"), 696.0)
        self.assertEqual(tp.gpu_bandwidth_gbs(48, "RTX A6000"), 768.0)
        self.assertEqual(tp.gpu_bandwidth_gbs(48, "L40S"), 864.0)
        self.assertEqual(tp.gpu_bandwidth_gbs(96, "RTX PRO 6000"), 1792.0)
        self.assertEqual(tp.gpu_bandwidth_gbs(141, "H200"), 4800.0)
        self.assertEqual(tp.gpu_bandwidth_gbs(180, "B200"), 8000.0)


class PresetCatalogSyncAndParityTests(unittest.TestCase):
    def test_preset_catalog_synced_and_zero_errors_across_all_presets(self):
        pc_paths = (
            SURFACE_SVC / "preset_catalog.py",
            (_IM_ROOT / "cli" / "preset_catalog.py"),
            (_IM_ROOT / "cli" / "preset_catalog.py"),
        )
        if not all(p.is_file() for p in pc_paths):
            self.skipTest("Surface preset_catalog.py copies not present")
        raws = [p.read_bytes() for p in pc_paths]
        self.assertEqual(raws[0], raws[1], "bundled preset_catalog.py drift")
        self.assertEqual(raws[1], raws[2], "bundled preset_catalog.py consistency")

        sys.path.insert(0, str(SURFACE_SVC))
        import preset_catalog as pc
        for p in pc.CATALOG_PRESETS:
            res = pc.estimate_preset_resources(p)
            self.assertNotEqual(res.get("fit_level"), "danger", (p["id"], res.get("warnings")))
            self.assertFalse(res.get("hard_block", False))
            self.assertEqual(p["idle_timeout"], 0 if p["target"] == "desktop" else 15)
            self.assertLess(p["output_limit"], p["per_instance_ctx"])
            # Regression check for TARGETS.get crash bug on catalog presets
            v = pc.estimate_manager_vram_gib(
                p["quant"], p["engram"], p["ctx"], p["slots"], p["kv_type"],
                model_family=p["model_family"], ple_quant=p.get("ple_quant", "iq4_nl"),
                extra_ot=p.get("extra_ot", ""), target=p["target"],
                inference_engine=p.get("inference_engine", "gguf"),
            )
            self.assertGreater(v, 0.0)
        for mf in pc.MODEL_FAMILY_ORDER:
            for tid in pc.TARGET_ORDER:
                ps = pc.presets_for(tid, mf, 1)
                if ps:
                    self.assertGreaterEqual(len(ps), 7, f"{mf}@{tid} has only {len(ps)} slot=1 presets")


class SafetyPrivacyTests(unittest.TestCase):
    def test_zero_personal_data_and_zero_forbidden_models_in_public_files(self):
        structural_forbidden = (
            re.compile(r"(?<![A-Za-z0-9._-])/(?:home|Users)/[A-Za-z0-9._-]+/", re.IGNORECASE),
            re.compile(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b"),
            re.compile(r"/run/user/\d+"),
            re.compile(r"personal\s+12\.", re.IGNORECASE),
        )
        qwen3_35b_re = re.compile(r"qwen3(?:\.5)?[-_: ]*35b", re.IGNORECASE)
        private_engine_re = re.compile(
            r"(?:tesolo[-_]v[3]|teqwen[q]uant|teq_[p]reset|h_q4_[0]|glimmer-[e]ngine|csrc_v[3]|\bteq[1]\b)",
            re.IGNORECASE,
        )
        targets = [ROOT / "cli" / "tegpu_presets.py", CATALOG_JSON]
        for extra in (SURFACE_SVC / "im_prefill.py", SURFACE_SVC / "preset_catalog.py", ROOT / "cli" / "tegpu_rent.py"):
            if extra.is_file():
                targets.append(extra)
        for path in targets:
            text = path.read_text(encoding="utf-8")
            for rx in structural_forbidden:
                self.assertIsNone(rx.search(text), f"Personal path/IP leak {rx.pattern!r} in {path}")
            self.assertIsNone(qwen3_35b_re.search(text), f"Retired model reference in {path}")
            self.assertIsNone(private_engine_re.search(text), f"Private engine token leaked in {path}")

    def test_release_preflight_blocks_private_engine_tokens(self):
        preflight = (Path(__file__).resolve().parents[2] / "scripts" / "release-preflight.sh").read_text(encoding="utf-8")
        self.assertIn("privateEngineTokenRe", preflight)
        m = re.search(r"const privateEngineTokenRe = (/[^;]+/[a-z]*);", preflight)
        self.assertIsNotNone(m, "release-preflight.sh must define privateEngineTokenRe")
        pat = m.group(1)
        body = pat[1:pat.rfind("/")]
        rx = re.compile(body, re.IGNORECASE)
        # Preflight script itself must not self-trigger
        self.assertIsNone(rx.search(preflight))
        # Must catch all forbidden private-engine tokens
        for bad in ("tesolo" + "-v3", "tesolo" + "_v3", "TESolo" + " v3", "TEQwen" + "Quant", "teq_" + "preset", "h_q4_" + "0"):
            self.assertIsNotNone(rx.search(bad), f"privateEngineTokenRe failed to match {bad!r}")


if __name__ == "__main__":
    unittest.main()

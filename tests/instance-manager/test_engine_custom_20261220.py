"""Customization-first rental setup: engine choice, TESolo v3 shared-pool physics, no presets. Zero paid calls."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str((Path(__file__).resolve().parents[2] / "instance-manager")))

from cli import tegpu_picker as picker  # noqa: E402
from cli import tegpu_rent as rental  # noqa: E402

QWEN4 = "qwen4:35b-a3b"


def v3_settings(agents, ctx, pool):
    return rental.checked_settings(dict(
        slots=agents, instance_slots=1, context=ctx, output_limit=8192, timeout=0, idle_timeout=15,
        subagents=agents - 1, kv_type="q4_0", engine="tesolo-v3", kv_pool=pool,
    ))


class Row:
    preset = "1gpu-16vcpu-64gb"
    label = "RTX 5090"
    vram = 32
    region = "test"
    total = 0.5


class EngineChoice(unittest.TestCase):

    def test_engine_setting_is_validated(self):
        with self.assertRaises(ValueError):
            rental.checked_settings(dict(rental.preset_settings("standard"), engine="bogus"))
        ok = rental.checked_settings(dict(rental.preset_settings("standard"), engine="tesolo-v3"))
        self.assertEqual(ok["engine"], "tesolo-v3")

    def test_fifty_agents_fit_a_5090_on_tesolo_v3(self):
        est = rental.evaluate_nebius_config(QWEN4, v3_settings(50, 20480, 1048576), vram=32, ram=64,
                                            gpu_label="RTX 5090", vendor="vast")
        self.assertEqual(est["runner"], "tesolo-v3")
        self.assertEqual(est["risk_level"], "safe")
        self.assertLess(est["vram_peak_gib"], 32)
        self.assertEqual(est["effective_pool"], 1048576)
        self.assertGreater(est["agg_tps"], 1000)

    def test_v3_pool_is_shared_not_one_agent_window(self):
        # Without kv_pool the pool defaults to agents x context, never to a single agent's window.
        cfg = v3_settings(50, 20480, 1048576)
        cfg.pop("kv_pool")
        est = rental.evaluate_nebius_config(QWEN4, cfg, vram=32, ram=64, gpu_label="RTX 5090", vendor="vast")
        self.assertEqual(est["effective_pool"], 50 * 20480)
        self.assertFalse(any("overcommit" in w for w in est["critical_warnings"]))


    def test_ollama_launch_still_plans(self):
        cfg = rental.checked_settings(dict(rental.preset_settings("standard")))
        plan = rental.plan_for(Row(), 60, QWEN4, None, cfg)
        self.assertEqual(plan["model"], QWEN4)


class Customization(unittest.TestCase):
    def state(self, model=QWEN4):
        cfg = rental.checked_settings(dict(rental.preset_settings("standard"), slots=4, subagents=3))
        return {"row": Row(), "model": model, "settings": cfg, "file_bytes": None, "presets": [],
                "focus_idx": 0, "finetune_expanded": True, "minutes": 60, "open": "api",
                "toast": "", "toast_until": 0.0}

    def test_no_preset_rows_in_setup(self):
        st = self.state()
        picker._refresh_presets(st)
        self.assertEqual(st["presets"], [])
        self.assertFalse(any(k.startswith("preset:") for k, _ in picker._setup_focus_rows(st)))



    def test_subagent_steps_reach_fifty_agents(self):
        self.assertIn(49, rental.SUBAGENT_STEPS)

    def test_typed_value_highlight_never_crashes_on_older_terminal(self):
        class OldUI:
            def highlight_query(self, text, query, tone="body", bold=False, back="panel"):
                return text
        self.assertEqual(picker._highlight_query(OldUI(), "50 slots", "50"), "50 slots")


if __name__ == "__main__":
    unittest.main()



class PublicEngineContract(unittest.TestCase):
    def test_public_models_exclude_private_v3_engine(self):
        import tegpu_rent as rental
        for tag, *_ in rental.CATALOG:
            engs = rental.engine_options_for_model(tag)
            self.assertNotIn("tesolo-v3", engs)
            self.assertNotIn("tesolo-glimmer", engs)

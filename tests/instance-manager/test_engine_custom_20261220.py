"""Customization-first rental setup: stock engine choices, shared-pool physics, no presets. Zero paid calls."""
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
LLAMACPP_MODEL = "unsloth/GLM-5.3-Flash-GGUF:UD-IQ4_XS"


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
        with self.assertRaises(ValueError):
            rental.checked_settings(dict(rental.preset_settings("standard"), engine="tesolo-" + "v3"))
        for stock in ("ollama", "llamacpp", "vllm"):
            ok = rental.checked_settings(dict(rental.preset_settings("standard"), engine=stock))
            self.assertEqual(ok["engine"], stock)

    def test_shared_pool_applies_only_to_llamacpp(self):
        self.assertTrue(rental.shared_pool(LLAMACPP_MODEL))
        self.assertFalse(rental.shared_pool(QWEN4))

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


class PublicEngineContract(unittest.TestCase):
    def test_public_models_expose_only_stock_open_engines(self):
        allowed = {"ollama", "llamacpp", "vllm"}
        self.assertEqual(set(rental.ENGINE_LABELS), allowed)
        for tag, *_ in rental.CATALOG:
            engs = rental.engine_options_for_model(tag)
            self.assertTrue(set(engs).issubset(allowed), (tag, engs))


if __name__ == "__main__":
    unittest.main()

"""A rental always runs the settings its memory check described (2026-12-19).

A Vast A6000 rental with no saved settings let Ollama choose a 262,144-token context, which no
fit check had covered. Plans now carry the GPU's default preset explicitly."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import contextlib
import gzip
import base64
import io
import re
from pathlib import Path
import sys
import unittest

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
sys.path.insert(0, str(ROOT / "cli"))

import tegpu_rent as rental  # noqa: E402
import tegpu_vast as vast  # noqa: E402

QWEN27 = rental.MODELS[2]


class ExplicitSettings(unittest.TestCase):
    def plan(self, **kw):
        return dict(version=1, gpu="RTX A6000", vram=48, region="Vast · ES", vcpu=8, ram=64,
                    rate=0.63, minutes=30, model=QWEN27, **kw)

    def test_missing_settings_become_the_gpu_default_preset(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            plan = rental.with_explicit_settings(self.plan())
        want = rental.default_nebius_preset_for(QWEN27, vram=48, ram=64)["settings"]
        self.assertEqual(plan["settings"], want)
        self.assertIn("No settings saved", out.getvalue())
        fit = rental.assess_fit(QWEN27, 48, ram=64, settings=plan["settings"])
        self.assertEqual(fit["level"], "ok")

    def test_saved_settings_are_kept(self):
        saved = rental.preset_settings("compact")
        self.assertEqual(rental.with_explicit_settings(self.plan(settings=saved))["settings"], saved)

    def test_vast_start_script_sets_the_context(self):
        with contextlib.redirect_stdout(io.StringIO()):
            s = rental.with_explicit_settings(self.plan())["settings"]
        spec = dict(rental.runtime_spec(QWEN27), settings={"slots": s["slots"], "context": s["context"],
                    **({"kv_type": s["kv_type"]} if s.get("kv_type") not in (None, "auto") else {})})
        env = rental._host_env(spec)
        self.assertEqual(env.get("OLLAMA_CONTEXT_LENGTH"), str(s["context"]))
        start = vast.onstart(QWEN27, spec["image"], env)
        blobs = re.findall(r"[A-Za-z0-9+/=]{40,}", start)
        text = "".join(gzip.decompress(base64.b64decode(b)).decode() for b in blobs)
        self.assertIn("OLLAMA_CONTEXT_LENGTH=" + str(s["context"]), text)

    def test_qwen27_kv_matches_the_measured_run(self):
        # 262,144 tokens on an A6000 measured about 32.6 GiB in total.
        need = rental.estimate_model_need(QWEN27, dict(rental.preset_settings("standard"), context=262144))
        self.assertLess(abs(need["vram_used"] - 32.6), 4.0)

    def test_ollama_overflow_says_slow_not_crash(self):
        fit = rental.assess_fit(QWEN27, 24, ram=64, settings=dict(rental.preset_settings("standard"),
                                                                  slots=4, context=262144))
        self.assertEqual(fit["level"], "danger")
        text = " ".join(fit["reasons"])
        self.assertIn("CPU", text)
        self.assertNotIn("WILL CRASH", text)


if __name__ == "__main__":
    unittest.main()

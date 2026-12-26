"""Tests for setup-first pre-configuration and harsh OOM/crash warnings. Zero paid calls."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

try:
    import pexpect
except ImportError:
    pexpect = None

sys.path.insert(0, str((Path(__file__).resolve().parents[2] / "instance-manager")))
from cli import tegpu_nebius as cloud, tegpu_picker as picker, tegpu_rent as rental, tegpu_terminal as ui

L40S = cloud.Offer("L40S", "gpu-l40s-a", "1gpu-8vcpu-32gb", 48, 0.75, "eu-north1", 4, "prj", disk=0.01)
RTX6000 = cloud.Offer(
    "RTX PRO 6000", "gpu-rtx6000-a", "1gpu-24vcpu-218gb", 96, 1.38, "eu-south1", 4, "prj",
    disk=0.01, tier="preemptible", on_demand_price=1.80, evict_30d_pct=2.0,
    extra_rates=((288, 1.408), (352, 1.414)),
)
H100 = cloud.Offer(
    "H100", "gpu-h100-sxm", "1gpu-16vcpu-200gb", 80, 2.15, "eu-north1", 4, "prj",
    disk=0.01, extra_rates=((288, 2.178), (352, 2.184)),
)
H200 = cloud.Offer(
    "H200", "gpu-h200-sxm", "1gpu-16vcpu-200gb", 141, 2.38, "eu-west1", 3, "prj",
    disk=0.01, rate160=2.395, extra_rates=((288, 2.408), (352, 2.414)),
)
B200 = cloud.Offer(
    "B200", "gpu-b200-sxm", "1gpu-20vcpu-224gb", 180, 3.50, "us-central1", 4, "prj",
    disk=0.01, rate160=3.516, tier="preemptible", on_demand_price=8.50, evict_30d_pct=4.0,
    extra_rates=((224, 3.522), (352, 3.534)),
)
B300 = cloud.Offer(
    "B300", "gpu-b300-sxm", "1gpu-24vcpu-346gb", 270, 5.93, "us-north1", 2, "prj",
    disk=0.01, rate160=5.946, tier="preemptible", on_demand_price=9.50, evict_30d_pct=41.6,
    extra_rates=((224, 5.952), (288, 5.958), (352, 5.964), (448, 5.974)),
)


def make_offers(*items):
    rows = cloud.Offers()
    rows.extend(items)
    return rows


class MemoryAndCrashWarnings(unittest.TestCase):
    def test_standard_safe_fits_all_catalog_models(self):
        std = rental.preset_settings("standard")
        cases = (
            (rental.MODELS[0], L40S),
            (rental.MODELS[2], L40S),
            (rental.FLASH, H200),
            (rental.NANBEIGE, H200),
            (rental.DS41_IQ1_S, H100),
            (rental.DS41_IQ1_S, RTX6000),
            (rental.DS41_IQ1_S, H200),
            (rental.DS41_IQ1_M, H100),
            (rental.DS41_IQ1_M, RTX6000),
            (rental.DS41_IQ1_M, H200),
            (rental.DS41_IQ2, H100),
            (rental.DS41_IQ2, RTX6000),
            (rental.DS41_IQ2, H200),
            (rental.DS41_IQ2, B200),
            (rental.GLM53_IQ4, B200),
            (rental.DS41_IQ3, B300),
            (rental.GLM53_NVFP4, B300),
        )
        for model, gpu in cases:
            with self.subTest(model=model, gpu=gpu.label):
                fit = rental.assess_fit(
                    model, gpu.vram, ram=rental.host_ram_gib(gpu), settings=std, minutes_val=60,
                )
                self.assertEqual(fit["level"], "ok", fit)
                self.assertTrue(fit["memory_line"])

    def test_hardware_incompatible_models_warn_danger_without_hard_blocking(self):
        # policy / D5: never hard-block user GPU/model choices — emit clear danger warning + RENT UNSAFE instead.
        for model, gpu in (
            (rental.DS41_IQ3, H100),
            (rental.GLM53_NVFP4, B200),
            (rental.GLM53_IQ4, H200),
            (rental.DS41_IQ2, L40S),
            (rental.DS41_IQ1_M, L40S),
            (rental.DS41_IQ1_S, L40S),
            (rental.FLASH, L40S),
        ):
            with self.subTest(model=model, gpu=gpu.label):
                fit = rental.assess_fit(model, gpu.vram, ram=rental.host_ram_gib(gpu))
                self.assertEqual(fit["level"], "danger")
                self.assertTrue(
                    any(tok in fit["reasons"][0].upper() for tok in ("VRAM", "OOM", "SPILL", "MEMORY")),
                    fit["reasons"],
                )

    def test_vram_overflow_and_vllm_cap_trigger_harsh_danger(self):
        # DeepSeek 2-bit on B200 with 1M context overflows 180 GB VRAM.
        huge_ctx = dict(rental.preset_settings("standard"), context=1048576)
        fit_ds = rental.assess_fit(rental.DS41_IQ2, B200.vram, ram=224, settings=huge_ctx)
        self.assertEqual(fit_ds["level"], "danger")
        self.assertIn("WILL CRASH", fit_ds["headline"])

        # Nanbeige BF16 on H200 (vLLM 0.88 cap = 124.1 GiB) with 512K context crashes vLLM at boot.
        vllm_boom = dict(rental.preset_settings("standard"), context=524288)
        fit_nb = rental.assess_fit(rental.NANBEIGE, H200.vram, ram=200, settings=vllm_boom)
        self.assertEqual(fit_nb["level"], "danger")
        self.assertIn("STARTUP CRASH", fit_nb["reasons"][0])

        # Qwen 3.8 27B on L40S 48 GB with 4 slots x 128K overflows VRAM (64 KiB/token KV, measured 2026-12-19).
        dense_oom = dict(rental.preset_settings("standard"), slots=4, context=131072)
        fit_q27 = rental.assess_fit(rental.MODELS[2], L40S.vram, ram=32, settings=dense_oom)
        self.assertEqual(fit_q27["level"], "danger")
        self.assertIn("VRAM OVERFLOW", fit_q27["reasons"][0])

    def test_host_ram_overflow_triggers_danger(self):
        fit = rental.assess_fit(rental.DS41_IQ2, 180, ram=64, settings=rental.preset_settings("standard"))
        self.assertEqual(fit["level"], "danger")
        self.assertTrue(any("HOST RAM OVERFLOW" in r for r in fit["reasons"]))

    def test_reply_ge_context_triggers_danger(self):
        bad = dict(rental.preset_settings("standard"), context=16384, output_limit=16384)
        fit = rental.assess_fit(rental.MODELS[0], L40S.vram, ram=32, settings=bad)
        self.assertEqual(fit["level"], "danger")
        self.assertTrue(any("INVALID TOKEN LIMITS" in r for r in fit["reasons"]))

    def test_short_duration_and_high_eviction_spot_and_unified_kv_warn(self):
        fit_short = rental.assess_fit(
            rental.DS41_IQ3, B300.vram, ram=346, settings=rental.preset_settings("standard"),
            minutes_val=15, tier="preemptible", evict_30d_pct=41.6,
        )
        self.assertEqual(fit_short["level"], "warn")
        joined = "\n".join(fit_short["reasons"])
        self.assertIn("SHORT RENTAL FOR HUGE DOWNLOAD", joined)
        self.assertIn("HIGH SPOT EVICTION RISK", joined)

        split_kv = dict(rental.preset_settings("standard"), slots=4, context=32768)
        fit_kv = rental.assess_fit(rental.DS41_IQ2, B200.vram, ram=224, settings=split_kv, minutes_val=60)
        self.assertEqual(fit_kv["level"], "warn")
        self.assertTrue(any("SHARED KV POOL" in r.upper() for r in fit_kv["reasons"]))

    def test_estimate_model_need_before_gpu_selection(self):
        need_ds1s = rental.estimate_model_need(rental.DS41_IQ1_S, rental.preset_settings("standard"))
        self.assertEqual(need_ds1s["min_gpu"], "H100 80 GB+")
        need_ds1m = rental.estimate_model_need(rental.DS41_IQ1_M, rental.preset_settings("standard"))
        self.assertEqual(need_ds1m["min_gpu"], "H100 80 GB+")
        need_ds2 = rental.estimate_model_need(rental.DS41_IQ2, rental.preset_settings("standard"))
        self.assertEqual(need_ds2["min_gpu"], "H100 80 GB+")
        need_glm4 = rental.estimate_model_need(rental.GLM53_IQ4, rental.preset_settings("standard"))
        self.assertEqual(need_glm4["min_gpu"], "B200 180 GB+")
        need_ds3 = rental.estimate_model_need(rental.DS41_IQ3, rental.preset_settings("standard"))
        self.assertEqual(need_ds3["min_gpu"], "B300 270 GB")
        huge = dict(rental.preset_settings("standard"), context=4 * 1024 * 1024)
        need_over = rental.estimate_model_need(rental.DS41_IQ3, huge)
        self.assertIn("EXCEEDS ALL", need_over["min_gpu"])

    def test_review_escalates_confirmation_to_rent_unsafe_on_oom_danger(self):
        bad_settings = dict(rental.preset_settings("standard"), slots=8, context=65536)
        plan = rental.plan_for(L40S, 60, rental.MODELS[2], None, bad_settings)
        out = io.StringIO()
        out.isatty = lambda: True
        with (
            patch.object(rental.sys.stdin, "isatty", return_value=True),
            patch.object(rental.shutil, "which", return_value="/usr/bin/true"),
            patch.object(rental, "rental_rows", return_value=[L40S]),
            patch.object(rental, "subnet_choice", return_value="sub-1"),
            patch.object(rental, "rent") as do_rent,
            patch("builtins.input", return_value="RENT"),
            contextlib.redirect_stdout(out),
        ):
            rc = rental.review(plan, selected=L40S)
        self.assertEqual(rc, 0)
        do_rent.assert_not_called()
        self.assertIn("CRITICAL OOM / CRASH WARNING", out.getvalue())
        self.assertIn("Canceled", out.getvalue())

        out2 = io.StringIO()
        out2.isatty = lambda: True
        with (
            patch.object(rental.sys.stdin, "isatty", return_value=True),
            patch.object(rental.shutil, "which", return_value="/usr/bin/true"),
            patch.object(rental, "rental_rows", return_value=[L40S]),
            patch.object(rental, "subnet_choice", return_value="sub-1"),
            patch.object(rental, "rent") as do_rent2,
            patch("builtins.input", return_value="RENT UNSAFE"),
            contextlib.redirect_stdout(out2),
        ):
            rc2 = rental.review(plan, selected=L40S)
        self.assertEqual(rc2, 0)
        do_rent2.assert_called_once()


class SetupFirstFlows(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        env = patch.dict(
            os.environ,
            dict(HOME=str(self.home), LANG="C.UTF-8", TERM="xterm-256color"),
            clear=True,
        )
        env.start()
        self.addCleanup(env.stop)

    def test_setup_first_model_and_settings_frames_fit_all_viewports(self):
        std = rental.preset_settings("standard")
        for cols, height in ((26, 10), (60, 16), (96, 24)):
            with patch.object(ui, "size", return_value=(cols, height)):
                nav = {}
                frame = picker.model_frame(ui, None, nav, 5, 60, "solo", "", settings=std, has_setup=True)
                lines = ui.ANSI.sub("", frame).replace("\033[2J\033[H", "").splitlines()
                self.assertLessEqual(len(lines), height)
                self.assertLessEqual(max(map(ui.cells, lines), default=0), cols)
                if cols >= 60:
                    text = "\n".join(lines)
                    self.assertIn("Pre-configure setup", text)
                    self.assertIn("H100 80 GB+", text)
                    self.assertIn("Customize", text)

                snav = {}
                oom_cfg = dict(std, context=1048576)
                sframe = picker.settings_frame(ui, snav, oom_cfg, 3, None, "", row=B200, model=rental.DS41_IQ2)
                slines = ui.ANSI.sub("", sframe).replace("\033[2J\033[H", "").splitlines()
                self.assertLessEqual(len(slines), height)
                self.assertLessEqual(max(map(ui.cells, slines), default=0), cols)
                if cols >= 60 and height >= 16:
                    self.assertIn("WILL CRASH", "\n".join(slines))

    def test_gpu_frame_with_preselected_setup_shows_exact_disk_price_and_blocks_small_gpus(self):
        args = SimpleNamespace(minutes=60, open="solo", preset=None)
        for key in rental.SETTING_NAMES:
            setattr(args, key, None)
        setup = picker.setup_descriptor((rental.DS41_IQ2, None), args)
        rows = make_offers(B200, L40S)
        with patch.object(ui, "size", return_value=(100, 24)):
            nav = {}
            frame = cloud.gpu_frame(
                ui, rows, 0, cloud.timestamp(), nav,
                tier="preemptible", counts={"on_demand": 0, "preemptible": 2},
                setup=setup, allow_setup=True,
            )
            text = ui.ANSI.sub("", frame).replace("\033[2J\033[H", "")
            self.assertIn("◈ Setup", text)
            self.assertIn("352G USD/h", text)
            self.assertIn("$3.53/h", text)
            self.assertIn("✕ OOM", text)
            self.assertIn("Enter  Review", text)
            self.assertIn("M  Edit setup", text)

            # Focusing L40S warns loudly without hard-blocking Enter (policy/D5).
            nav2 = {}
            frame2 = cloud.gpu_frame(
                ui, rows, 1, cloud.timestamp(), nav2,
                tier="preemptible", counts={"on_demand": 0, "preemptible": 2},
                setup=setup, allow_setup=True,
            )
            text2 = ui.ANSI.sub("", frame2).replace("\033[2J\033[H", "")
            self.assertIn("OOM", text2)
            self.assertNotIn("HARDWARE BLOCKED", text2)

    def test_gpu_picker_m_opens_setup_x_clears_and_warns_without_hard_blocking_enter(self):
        args = SimpleNamespace(minutes=60, open="solo", preset=None)
        for key in rental.SETTING_NAMES:
            setattr(args, key, None)
        setup = picker.setup_descriptor((rental.DS41_IQ2, None), args)

        def run_picker(keys, active_setup=None):
            it = iter(keys)
            loaded = []
            design = Mock(MOUSE_ON="", MOUSE_OFF="", MOVES={"DOWN", "UP"})
            design.pointer.side_effect = lambda k, _: k
            design.display_changed.return_value = False
            design.move.side_effect = lambda i, n, k: (i + (1 if k == "DOWN" else -1)) % n

            def read_key(_fd, _t):
                if not loaded:
                    return None
                return next(it, "ESC")

            design.read_key.side_effect = read_key
            seen = []

            def draw(d, rows, idx, *a, **kw):
                if rows:
                    loaded.append(True)
                    seen.append((list(rows), idx, kw.get("message", "")))
                return ""

            def loader(read):
                return make_offers(L40S, B200._replace(tier="on_demand"))

            with (
                patch.object(cloud, "gpu_frame", side_effect=draw),
                patch.object(cloud.sys, "stdin", Mock()),
                patch("termios.tcgetattr", return_value=[]),
                patch("termios.tcsetattr"),
                patch("tty.setraw"),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                res = cloud.gpu_picker(design, loader, setup=active_setup, allow_setup=True)
            return res, seen

        # Pressing M returns SETUP sentinel.
        res, _ = run_picker(["m"], active_setup=None)
        self.assertEqual(res[0], "SETUP")

        # Pressing X clears active setup.
        res, _ = run_picker(["x"], active_setup=setup)
        self.assertEqual(res[0], "CLEAR_SETUP")

        # Compatible GPU (B200) sorts ahead of risky L40S, and Enter on L40S is NOT hard-blocked (policy/D5).
        res, seen = run_picker(["DOWN", "ENTER"], active_setup=setup)
        self.assertEqual(seen[0][0][0], B200._replace(tier="on_demand"))
        self.assertEqual(res[0], L40S)


    @unittest.skipUnless(pexpect, "requires pexpect PTY")
    def test_pty_setup_first_flow_preselects_model_and_skips_to_review(self):
        env = dict(HOME=str(self.home), PATH=str(self.home), LANG="C.UTF-8", TERM="xterm-256color")
        proc = pexpect.spawn(
            sys.executable, ["-EsB", __file__, "--fixture"],
            cwd=str(self.home), env=env, dimensions=(26, 102), encoding="utf-8", timeout=10,
        )
        self.addCleanup(proc.close)
        proc.expect_exact("Setup first")
        proc.send("m")
        proc.expect_exact("Pre-configure setup")
        # Pick [6] DeepSeek V4.1 Flash 1214 2-bit, change duration to 90 min, confirm setup.
        proc.send("6")
        proc.expect_exact("Needs H100 80 GB+")
        proc.send("m90\r")
        proc.expect_exact("90 min")
        proc.send("\r")
        # Step 2 Colab-style Preset & Fine-Tune screen opens before returning to GPU picker!
        proc.expect_exact("Fine-tune")
        proc.expect_exact("Custom")
        proc.send("\r")
        # Back in GPU picker: active setup banner, B200 sorted first with 352 GiB rate, L40S warns ✕ OOM.
        proc.expect_exact("◈ Setup")
        proc.expect_exact("352G USD/h")
        proc.expect_exact("✕ OOM")
        proc.expect_exact("Review")
        # Press Enter on B200 -> skips Model screen completely and lands directly on Review!
        proc.send("\r")
        proc.expect_exact("DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ2_XXS")
        proc.expect_exact("Auto-stop after 90 min")
        proc.expect_exact("352 GiB SSD")
        proc.expect_exact("Memory check")
        proc.expect_exact("Type RENT to start")
        proc.sendline("")
        proc.expect_exact("Canceled")
        proc.expect(pexpect.EOF)
        proc.close()
        self.assertEqual(proc.exitstatus, 0)


def _run_pty_fixture():
    def fake_live(project=None, region=None, read=None):
        if read is not None and read.disk_gib == 352:
            return make_offers(B200._replace(tier="on_demand", disk=0.034, disk_gib=352))
        return make_offers(L40S, B200._replace(tier="on_demand"))

    cloud.cloud = lambda *a, **k: (_ for _ in ()).throw(AssertionError("unexpected cloud call"))
    rental.rent = lambda *a, **k: (_ for _ in ()).throw(AssertionError("unexpected rent call"))
    cloud.live_rows = fake_live
    rental.shutil.which = lambda _: "/usr/bin/true"
    rental.subnet_choice = lambda *_: "sub-fixture"
    rental.client_for = lambda *a: None
    return cloud.main(["--open", "api"])


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixture"]:
        sys.exit(_run_pty_fixture() or 0)
    unittest.main(verbosity=2)

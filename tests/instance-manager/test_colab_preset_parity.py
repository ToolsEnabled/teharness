"""Regression suite for Colab-parity Step 2 Presets, 2-column Fine-tune, physics, and host flags. Zero paid calls."""
from __future__ import annotations
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import base64
import gzip
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

try:
    import pexpect
except ImportError:
    pexpect = None

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
sys.path.insert(0, str(ROOT))
from cli import (
    tegpu_host as host,
    tegpu_launcher as app,
    tegpu_managed as managed,
    tegpu_nebius as cloud,
    tegpu_picker as picker,
    tegpu_rent as rental,
    tegpu_terminal as ui,
)

L40S = cloud.Offer("L40S", "gpu-l40s-a", "1gpu-8vcpu-32gb", 48, 0.75, "eu-north1", 4, "prj", disk=0.01)
H100 = cloud.Offer("H100", "gpu-h100-sxm", "1gpu-16vcpu-200gb", 80, 2.15, "eu-north1", 4, "prj", disk=0.01, extra_rates=((288, 2.178), (352, 2.184)))
RTX6000 = cloud.Offer("RTX PRO 6000", "gpu-rtx6000-a", "1gpu-24vcpu-218gb", 96, 1.80, "eu-south1", 4, "prj", disk=0.01, extra_rates=((288, 1.828), (352, 1.834)))
H200 = cloud.Offer("H200", "gpu-h200-sxm", "1gpu-16vcpu-200gb", 141, 2.38, "eu-west1", 3, "prj", disk=0.01, rate160=2.395, extra_rates=((288, 2.408), (352, 2.414)))
B200 = cloud.Offer(
    "B200", "gpu-b200-sxm", "1gpu-20vcpu-224gb", 180, 3.50, "us-central1", 4, "prj",
    disk=0.01, rate160=3.516, extra_rates=((224, 3.522), (288, 3.528), (352, 3.534)),
)
B300 = cloud.Offer(
    "B300", "gpu-b300-sxm", "1gpu-24vcpu-346gb", 270, 5.93, "us-north1", 2, "prj",
    disk=0.01, rate160=5.946, extra_rates=((224, 5.952), (288, 5.958), (352, 5.964), (448, 5.974)),
)


def _blocked(*args, **kwargs):
    raise AssertionError("Unexpected provider or client launch in offline test")


def _b300_preview_fixture():
    """Run real PTY Step 2 Preset & Fine-Tune flow on simulated public B300 quotes."""
    cloud.cloud = app.handoff = rental.rent = _blocked

    class Resp:
        status = 200

        def getheader(self, k, default=None):
            return "application/json"

        def read(self, limit):
            item = dict(
                name="B300", region="us-north1", rate=5.93, vram=270, vcpu=24, ram=346,
                available=2, rate160=5.946,
                disk_rates={"224": 5.952, "288": 5.958, "352": 5.964, "448": 5.974},
            )
            return json.dumps(dict(items=[item], checked=cloud.timestamp(), ttl=25)).encode()[:limit]

    class Conn:
        def __init__(self, host_name, timeout):
            assert host_name == "toolsenabled.ai"

        def request(self, method, url, headers):
            assert (method, url) == ("GET", "/quotes/nebius")

        def getresponse(self):
            return Resp()

        def close(self):
            pass

    app.http.client.HTTPSConnection = Conn
    cloud.live_rows = _blocked
    return app.main(["solo", "--preview"])


class ColabPresetParityTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.env = dict(
            HOME=str(self.home),
            PATH=str(self.home),
            LANG="C.UTF-8",
            TERM="xterm-256color",
            XDG_STATE_HOME=str(self.home / "state"),
        )
        p = patch.dict(os.environ, self.env, clear=True)
        p.start()
        self.addCleanup(p.stop)

    def test_all_pareto_presets_fit_vram_and_default_to_15m_idle(self):
        tiers = (L40S, H100, RTX6000, H200, B200, B300)
        for model in rental.MODELS:
            for gpu in tiers:
                if rental.model_issue(model, gpu.vram):
                    continue
                ram = rental.host_ram_gib(gpu)
                windows = rental.valid_nebius_instance_slots(model, gpu.vram)
                self.assertGreaterEqual(len(windows), 1)
                for inst in windows:
                    presets = rental.nebius_presets_for(
                        model, vram=gpu.vram, ram=ram, instance_slots=inst, gpu_label=gpu.label,
                    )
                    self.assertEqual(
                        [p["short_id"] for p in presets],
                        [
                            "balanced",
                            "solo-speed",
                            "max-quality",
                            "deep-context",
                            "ultra-context",
                            "multi-slot-swarm",
                            "low-vram-fast",
                        ],
                    )
                    self.assertEqual(sum(1 for p in presets if p["is_default"]), 1)
                    for p in presets:
                        cfg = p["settings"]
                        self.assertEqual(cfg["idle_timeout"], 15)
                        self.assertEqual(cfg["instance_slots"], inst)
                        self.assertLess(cfg["output_limit"], cfg["context"])
                        ev = rental.evaluate_nebius_config(
                            model, cfg, vram=gpu.vram, ram=ram, gpu_label=gpu.label, minutes_val=60,
                        )
                        self.assertFalse(ev["hard_oom"], (model, gpu.label, inst, p["short_id"], ev))
                        if inst == 1:
                            self.assertLessEqual(ev["vram_pct"], 95.0, (model, gpu.label, p["short_id"], ev))
                        matched = rental.match_nebius_preset(
                            cfg, model=model, vram=gpu.vram, ram=ram, gpu_label=gpu.label,
                        )
                        self.assertIsNotNone(matched)

    def test_kv_precision_and_kv_pool_and_engram_physics_monotonicity(self):
        base = dict(slots=2, instance_slots=1, context=262144, output_limit=32768, timeout=0, idle_timeout=15)
        kv_vram = {}
        for kt in ("f16", "q8_0", "f8_e4m3", "q8_0/q4_0", "q4_0"):
            est = rental.estimate_model_need(rental.DS41_IQ3, dict(base, kv_type=kt))
            kv_vram[kt] = est["vram_kv"]
        self.assertGreater(kv_vram["f16"], kv_vram["q8_0"])
        self.assertGreaterEqual(kv_vram["q8_0"], kv_vram["f8_e4m3"])
        self.assertGreater(kv_vram["f8_e4m3"], kv_vram["q8_0/q4_0"])
        self.assertGreater(kv_vram["q8_0/q4_0"], kv_vram["q4_0"])

        # Engram GPU preload shifts preload GiB from host RAM to GPU VRAM.
        cpu_est = rental.estimate_model_need(rental.DS41_IQ2, dict(base, kv_type="q8_0", engram="cpu"))
        gpu_est = rental.estimate_model_need(rental.DS41_IQ2, dict(base, kv_type="q8_0", engram="gpu"))
        self.assertGreater(gpu_est["vram_weights"], cpu_est["vram_weights"])
        self.assertLess(gpu_est["ram_used"], cpu_est["ram_used"])

        # Unified kv_pool sizes llama.cpp -c in vm_config while preserving per-window context in plan.
        pooled = dict(base, context=65536, kv_pool=262144, kv_type="q8_0/q4_0", engram="gpu")
        spec = rental.runtime_spec(rental.DS41_IQ3)
        raw_cloud = rental.vm_config("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixture test", 9999999999, spec, pooled)
        payload = json.loads(raw_cloud.split("\n", 1)[1])
        files = {Path(w["path"]).name: gzip.decompress(base64.b64decode(w["content"])) for w in payload["write_files"]}
        rel = json.loads(files["release.json"])
        self.assertEqual(rel["settings"], {"slots": 2, "context": 262144, "kv_type": "q8_0/q4_0", "engram": "gpu"})
        cmd = host.command(rel)
        self.assertEqual(cmd[cmd.index("-c") + 1], "262144")
        self.assertEqual(cmd[cmd.index("-ctk") + 1], "q8_0")
        self.assertEqual(cmd[cmd.index("-ctv") + 1], "q4_0")
        self.assertIn("--no-mmap", cmd)

    def test_setup_choices_memory_and_help_frames_reflow_and_hit_maps(self):
        cfg = rental.default_nebius_preset_for(rental.DS41_IQ3, vram=270, ram=346)["settings"]
        state = {
            "row": B300,
            "model": rental.DS41_IQ3,
            "path": None,
            "file_bytes": None,
            "settings": dict(cfg),
            "minutes": 60,
            "open": "solo",
            "finetune_expanded": True,
            "presets": [],
            "focus_idx": 0,
            "chooser": None,
            "memory_review": False,
            "key_help": False,
            "help_index": 0,
            "toast": "",
            "toast_until": 0.0,
            "has_setup": False,
            "modal_only": False,
            "direct_model": False,
        }
        picker._refresh_presets(state)
        snap = (B300, cloud.timestamp(), False)

        for mode in ("dark", "light"):
            ui.save(cloud.picker_home(), mode)
            for cols, height in ((14, 6), (26, 10), (60, 16), (80, 24), (104, 30), (124, 36)):
                with patch.object(ui, "size", return_value=(cols, height)):
                    for expanded in (True, False):
                        state["finetune_expanded"] = expanded
                        state["chooser"] = None
                        state["memory_review"] = False
                        state["key_help"] = False
                        nav = {}
                        frame = picker.setup_frame(ui, state, nav, snapshot=snap)
                        lines = ui.ANSI.sub("", frame).replace("\033[2J\033[H", "").splitlines()
                        self.assertLessEqual(len(lines), height)
                        self.assertLessEqual(max(map(ui.cells, lines), default=0), cols)
                        for y, x, hi, target in nav.get("_hits", ()):
                            self.assertTrue(0 < y <= height and 0 < x <= hi <= cols + 1)
                            self.assertEqual(ui.pointer(f"MOUSE,0,{x},{y}", nav), target)

                    # Value chooser with live typed query.
                    picker._open_value_chooser(state, "ctrl:per_instance_ctx")
                    state["chooser"]["query"] = "192K"
                    picker._sync_chooser_query(state["chooser"])
                    cnav = {}
                    cframe = picker.setup_frame(ui, state, cnav, snapshot=snap)
                    clines = ui.ANSI.sub("", cframe).replace("\033[2J\033[H", "").splitlines()
                    self.assertLessEqual(len(clines), height)
                    self.assertLessEqual(max(map(ui.cells, clines), default=0), cols)
                    state["chooser"] = None

                    # Critical OOM Memory gate frame.
                    oom_state = dict(state, memory_review=True, settings=dict(cfg, context=2097152))
                    mnav = {}
                    mframe = picker.setup_frame(ui, oom_state, mnav, snapshot=snap)
                    mlines = ui.ANSI.sub("", mframe).replace("\033[2J\033[H", "").splitlines()
                    self.assertLessEqual(len(mlines), height)
                    self.assertLessEqual(max(map(ui.cells, mlines), default=0), cols)

                    # 2-column & 1-column Keyboard Shortcuts frame.
                    h_state = dict(state, key_help=True, help_index=2)
                    hnav = {}
                    hframe = picker.setup_frame(ui, h_state, hnav, snapshot=snap)
                    hlines = ui.ANSI.sub("", hframe).replace("\033[2J\033[H", "").splitlines()
                    self.assertLessEqual(len(hlines), height)
                    self.assertLessEqual(max(map(ui.cells, hlines), default=0), cols)

    def test_solo_command_and_managed_start_preserve_strict_contracts(self):
        rich_cfg = rental.checked_settings(dict(
            slots=5, instance_slots=2, context=262144, output_limit=32768,
            timeout=300, idle_timeout=15, kv_pool=524288, kv_type="q8_0/q4_0",
            engram="cpu", subagents=3, depth=6, spawn_depth=2,
            parent_comp=196608, child_comp=98304,
        ))
        with patch.object(cloud, "solo_binary", return_value="/usr/bin/true"):
            cmd, env = cloud.solo_command("http://127.0.0.1:18999/v1", rental.DS41_IQ3, settings=rich_cfg)
        raw_json = cmd[cmd.index("--rental-settings") + 1]
        parsed = json.loads(raw_json)
        self.assertEqual(
            set(parsed),
            {"slots", "instance_slots", "context", "output_limit", "timeout", "idle_timeout"},
        )
        self.assertEqual(parsed["context"], 262144)
        self.assertEqual(parsed["idle_timeout"], 15)
        self.assertEqual(env["TESOLO_SUBAGENTS"], "3")
        self.assertEqual(env["TESOLO_DEPTH"], "6")
        self.assertEqual(env["TESOLO_SPAWN_DEPTH"], "2")
        self.assertEqual(env["TESOLO_PARENT_COMP"], "196608")
        self.assertEqual(env["TESOLO_CHILD_COMP"], "98304")

        # tegpu_managed accepts & validates extended fine-tune kwargs cleanly.
        rec = dict(
            id="tegpu-" + ("a" * 24),
            endpoint_url="http://127.0.0.1:18999/v1",
            model=rental.DS41_IQ3,
            gpu_id="B300",
            rate=5.974,
            expires=time.time() + 3600,
            **rich_cfg,
        )
        validated = managed.validate(rec)
        self.assertEqual(validated["kv_type"], "q8_0/q4_0")
        self.assertEqual(validated["subagents"], 3)
        pub = managed.summary(validated)
        self.assertIn("524,288 KV pool", pub)
        self.assertIn("KV q8_0/q4_0", pub)
        with self.assertRaises(ValueError):
            managed.validate(dict(rec, kv_type="invalid_kv"))

    @unittest.skipUnless(pexpect, "requires pexpect PTY")
    def test_pty_step2_finetune_quant_switch_help_and_oom_gate(self):
        proc = pexpect.spawn(
            sys.executable, ["-EsB", __file__, "--fixture-b300"],
            cwd=str(self.home), env=self.env, dimensions=(32, 110),
            encoding="utf-8", timeout=10,
        )
        self.addCleanup(proc.close)
        proc.expect_exact("B300")
        proc.send("\r")
        proc.expect_exact("Choose a model")
        # Pick [6] DeepSeek V4.1 Flash 1214 2-bit -> lands in Colab-parity Step 2 Setup.
        proc.send("6\r")
        proc.expect_exact("Fine-tune")
        proc.expect_exact("Custom")
        proc.expect_exact("UD-IQ2_XXS")

        # Open 2-column ? Keyboard shortcuts sheet and close it.
        proc.send("?")
        proc.expect_exact("Keyboard shortcuts")
        proc.send("\033")
        proc.expect_exact("Fine-tune")

        # Fold & re-expand Fine-tune to focus Quantization (index 0), press Right arrow to upgrade 2-bit -> 3-bit!
        proc.send("tt\033[C")
        proc.expect_exact("UD-IQ3_XXS")
        proc.expect_exact("$5.9740/h")

        # Re-anchor on Quantization (tt), move 1 row down to Engram -> Right arrow switches CPU RAM -> GPU VRAM.
        # On 395 GB DeepSeek V4.1, preloading Engram into 270 GB VRAM triggers Menu.memory OOM gate on L confirm!
        proc.send("tt\033[B\033[C")
        proc.expect_exact("GPU VRAM")
        proc.send("l")
        proc.expect_exact("CRITICAL OOM WARNING")
        proc.send("\r")
        proc.expect_exact("Fine-tune")
        # Switch Engram back to CPU RAM (lazy mmap) so 395 GB model fits cleanly in 270 GB VRAM + 346 GB RAM.
        proc.send("tt\033[B\033[D")
        proc.expect_exact("CPU RAM")

        # Move 2 rows down to KV precision -> set K8/V4 (q8_0/q4_0) via V value chooser.
        proc.send("\033[B\033[Bv")
        proc.expect_exact("KV precision")
        proc.send("K8/V4\r")
        proc.expect_exact("K8/V4")

        # Move 1 row down to Subagents -> set 4 subagents.
        proc.send("\033[Bv")
        proc.expect_exact("Subagents")
        proc.send("4\r")

        # Set 128K context via F2 (focus lands on ctrl:per_instance_ctx, where Enter confirms Step 2!).
        proc.send("\033OQ")
        proc.expect_exact("Context limit")
        proc.send("128K\r")

        # Confirm Step 2 -> lands cleanly on Review with upgraded 3-bit model & 448 GiB SSD price -> Save plan!
        proc.send("\r")
        proc.expect_exact("UD-IQ3_XXS")
        proc.expect_exact("Current rate $5.9740/h")
        proc.sendline("s")
        proc.expect(pexpect.EOF)
        proc.close()
        self.assertEqual(proc.exitstatus, 0)

        saved_dir = self.home / ".local/state/tegpu/setups"
        plan = rental.get_setup(next(saved_dir.iterdir()))
        self.assertEqual(plan["model"], rental.DS41_IQ3)
        self.assertEqual(plan["rate"], 5.974)
        self.assertEqual(plan["settings"]["context"], 131072)
        self.assertEqual(plan["settings"]["kv_type"], "q8_0/q4_0")
        self.assertEqual(plan["settings"]["engram"], "cpu")
        self.assertEqual(plan["settings"]["subagents"], 4)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixture-b300"]:
        sys.exit(_b300_preview_fixture())
    unittest.main(verbosity=2)

"""End-to-end offline & adversarial verification suite for Unified Instance Manager (Gates G1-G8).

ZERO paid cloud spend, ZERO Colab CU burn, ZERO real network calls.
"""
from __future__ import annotations
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import base64
import contextlib
import gzip
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "cli"))

from cli import (
    tegpu_launcher as launcher,
    tegpu_managed as managed,
    tegpu_nebius as cloud,
    tegpu_picker as picker,
    tegpu_presets as presets,
    tegpu_rent as rental,
    tegpu_vast as vast,
)

CLI = ROOT / "cli" / "te-instance-manager"
SURFACE_IM = ROOT / "cli/im_picker.py"
SURFACE_TESOLO_IM = ROOT / "cli/im_picker.py"
SURFACE_COLAB_MGR = ROOT / "cli/im_picker.py"
TESOLO_SRC = Path(os.environ.get("TEGPU_TESOLO_DIR") or (_IM_ROOT.parent / "tesolo"))


def _vast_offer(oid=101, gpu="RTX 5090", hosting=1, price=0.49, cc="US", ram=64_000, frac=1.0, **kw):
    row = {
        "id": oid,
        "gpu_name": gpu,
        "hosting_type": hosting,
        "num_gpus": 1,
        "gpu_ram": 32_600,
        "pcie_bw": 48.0,
        "inet_down": 1200.0,
        "reliability2": 0.996,
        "gpu_frac": frac,
        "cpu_ram": ram,
        "compute_cap": 1200,
        "dph_base": price,
        "storage_cost": 0.36,
        "inet_down_cost": 0.0026,
        "cpu_cores_effective": 16,
        "geolocation": f"Dallas, {cc}",
    }
    row.update(kw)
    return row


def _nebius_offer():
    return cloud.Offer(
        "H100", "gpu-h100-sxm", "1gpu-16vcpu-200gb", 80, 2.15,
        "eu-north1", 4, "prj-demo", disk=0.01,
    )


class GateG1PrivacyAndSnapshot(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        env = patch.dict(
            os.environ,
            {"HOME": str(self.home), "PATH": os.environ.get("PATH", ""), "LANG": "C.UTF-8"},
            clear=True,
        )
        env.start()
        self.addCleanup(env.stop)

    def test_overlay_loader_rejects_world_readable_and_symlinks_and_accepts_0600(self):
        cfg_dir = self.home / ".config" / "tegpu"
        cfg_dir.mkdir(parents=True, mode=0o700)
        cfg = cfg_dir / "local-gpus.json"
        payload = {
            "version": 1,
            "local_gpus": [
                {
                    "id": "local-0",
                    "slot": 0,
                    "gpu_name": "Sample Workstation GPU",
                    "vram_gb": 24,
                    "port": 18100,
                }
            ],
        }
        # World-readable config MUST be ignored (fail closed on permissions)
        cfg.write_text(json.dumps(payload), encoding="utf-8")
        cfg.chmod(0o644)
        self.assertEqual(managed.load_local_gpu_overlay(), {})

        # Symlink config MUST be ignored
        target = self.home / "outside.json"
        target.write_text(json.dumps(payload), encoding="utf-8")
        target.chmod(0o600)
        cfg.unlink()
        cfg.symlink_to(target)
        self.assertEqual(managed.load_local_gpu_overlay(), {})

        # Private 0600 regular file is accepted cleanly
        cfg.unlink()
        cfg.write_text(json.dumps(payload), encoding="utf-8")
        cfg.chmod(0o600)
        loaded = managed.load_local_gpu_overlay()
        self.assertEqual(loaded["local_gpus"][0]["gpu_name"], "Sample Workstation GPU")

    def test_snapshot_cli_returns_unified_schema2_without_personal_data(self):
        res = subprocess.run(
            [sys.executable, str(CLI), "snapshot", "--json"],
            capture_output=True, text=True, timeout=20, check=True,
        )
        data = json.loads(res.stdout)
        self.assertTrue(data["ok"])
        self.assertEqual(data["schema"], 2)
        self.assertEqual(data["roof_label"], "ToolsEnabled GPU Rentals")
        self.assertIn("local_gpus", data)
        self.assertIn("rentals", data)
        self.assertIn("vendors", data["rentals"])
        self.assertIn("nebius", data["rentals"]["vendors"])
        self.assertIn("vast", data["rentals"]["vendors"])
        self.assertIs(data["rentals"]["vendors"]["vast"]["secure_cloud_only"], True)
        self.assertNotRegex(res.stdout, r"(?<![A-Za-z0-9._-])/(?:home|Users)/[A-Za-z0-9._-]+/")
        self.assertNotIn("local-host", res.stdout)

    def test_static_privacy_and_framing_scan_across_owned_files(self):
        structural_forbidden = (
            re.compile(r"(?<![A-Za-z0-9._-])/(?:home|Users)/[A-Za-z0-9._-]+/"),
            re.compile(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b"),
            re.compile(r"/run/user/\d+"),
        )
        targets = [
            ROOT / "cli" / "tegpu_nebius.py",
            ROOT / "cli" / "tegpu_vast.py",
            ROOT / "cli" / "tegpu_rent.py",
            ROOT / "cli" / "tegpu_presets.py",
            ROOT / "cli" / "tegpu_hpcc.py",
            ROOT / "cli" / "im_picker.py",
            ROOT / "cli" / "preset_catalog.py",
            ROOT / "cli" / "im_bindings.py",
            ROOT / "cli" / "im_prefill.py",
        ]
        for path in targets:
            if not path.is_file():
                continue
            text = path.read_text(encoding="utf-8")
            for rx in structural_forbidden:
                self.assertIsNone(rx.search(text), f"Privacy leak {rx.pattern!r} found in {path}")
    def test_quote_payload_schema2_and_vendor_filtering(self):
        with patch.object(vast, "search", return_value=[_vast_offer(101), _vast_offer(102, hosting=0, price=0.05)]):
            v_rows = cloud.live_rows(None, None, cloud.QuoteRead(), vendor="vast")
        self.assertEqual(len(v_rows), 1)
        self.assertEqual(v_rows[0].platform, "vast")
        self.assertEqual(v_rows[0].region, "Vast · US")

        # Vendor="vast" works even if Nebius CLI fails completely
        with patch.object(cloud, "fetch_offers", side_effect=AssertionError("Nebius must not be called")), \
                patch.object(vast, "search", return_value=[_vast_offer(101)]):
            only_vast = cloud.live_rows(None, None, cloud.QuoteRead(), vendor="vast")
        self.assertEqual([r.platform for r in only_vast], ["vast"])

        # Vendor="nebius" skips Vast completely
        neb = cloud.Offers()
        neb.extend([_nebius_offer()])
        with patch.object(cloud, "fetch_offers", return_value=neb), \
                patch.object(vast, "search", side_effect=AssertionError("Vast must not be called")):
            only_neb = cloud.live_rows(None, None, cloud.QuoteRead(), vendor="nebius")
        self.assertEqual([r.platform for r in only_neb], ["gpu-h100-sxm"])

        payload = cloud.quote_payload([only_vast[0], only_neb[0]], "2026-12-20T00:00:00Z")
        self.assertEqual(payload["schema"], 2)
        self.assertEqual(payload["roof_label"], "ToolsEnabled GPU Rentals")
        self.assertEqual(payload["display_refresh_seconds"], 120)
        v_item, n_item = payload["gpus"]
        self.assertEqual(v_item["provider"], "vast")
        self.assertEqual(v_item["vendor_label"], "Vast.ai")
        self.assertTrue(v_item["secure_cloud"])
        self.assertEqual(v_item["hosting_type"], 1)
        self.assertTrue(v_item["rentable"])
        self.assertEqual(v_item["card_id"], "vast-rtx5090")
        self.assertEqual(v_item["ram_gb"], 62)
        self.assertEqual(n_item["provider"], "nebius")
        self.assertEqual(n_item["vendor_label"], "Nebius")
        self.assertTrue(n_item["rentable"])
        self.assertEqual(n_item["card_id"], "rental-h100")

    def test_rentals_cli_models_and_evaluate_verbs(self):
        m_res = subprocess.run(
            [sys.executable, str(CLI), "rentals", "models", "--vram", "96", "--provider", "vast", "--json"],
            capture_output=True, text=True, timeout=20, check=True,
        )
        m_data = json.loads(m_res.stdout)
        self.assertTrue(m_data["ok"])
        self.assertEqual(m_data["provider"], "vast")
        self.assertEqual(len(m_data["models"]), len(rental.MODELS))
        for item in m_data["models"]:
            self.assertEqual(len(item["presets"]), 7, item["tag"])

        e_res = subprocess.run(
            [
                sys.executable, str(CLI), "rentals", "evaluate",
                "--model", rental.MODELS[0], "--card-id", "vast-rtx5090",
                "--ctx", "262144", "--slots", "2", "--output-limit", "16384",
                "--idle-timeout", "15", "--json",
            ],
            capture_output=True, text=True, timeout=20, check=True,
        )
        e_data = json.loads(e_res.stdout)
        self.assertTrue(e_data["ok"])
        self.assertEqual(e_data["card_id"], "vast-rtx5090")
        self.assertIn("memory", e_data)
        self.assertIn("speed", e_data)
        self.assertIn("warnings", e_data)
        self.assertEqual(e_data["engine_behavior"], "cpu_spill")
        self.assertEqual(e_data["confirm_word"], "RENT UNSAFE")

    def test_headless_vast_quote_forwards_custom_settings_and_enriches_physics(self):
        with patch.object(vast, "search", return_value=[_vast_offer(101)]):
            row = cloud.vast_rows(cloud.QuoteRead())[0]
        args = SimpleNamespace(
            tier="on-demand", vendor="vast", trial=False, json=False, connect=False,
            setup_network=False, projects=False, model_file=None, personal_gguf=None,
            open="harness", gpu="vast", region=row.region, model=rental.MODELS[0],
            quote=True, confirm=None, max_usd_hr=None, project=row.project,
            host_preset=None, minutes=45, subnet=None, preset=None, preset_id=None,
            slots=2, instance_slots=1, context=65536, output_limit=8192,
            timeout=0, idle_timeout=15, kv_pool=None, kv_type="q4_0", engram=None,
            subagents=1, depth=None, spawn_depth=None, parent_comp=None, child_comp=None,
        )
        out = io.StringIO()
        with (
            patch.object(cloud, "live_rows", return_value=[row]),
            patch.object(vast, "exact_offer", return_value=_vast_offer(101)),
            contextlib.redirect_stdout(out),
        ):
            rc = cloud.headless_rental(args, picker, True)
        self.assertEqual(rc, 0)
        q = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertTrue(q["ok"])
        self.assertEqual(q["provider"], "vast")
        self.assertTrue(q["secure_cloud"])
        self.assertEqual(q["hosting_type"], 1)
        self.assertEqual(q["effective_settings"]["context"], 65536)
        self.assertEqual(q["effective_settings"]["kv_type"], "q4_0")
        self.assertEqual(q["effective_settings"]["idle_timeout"], 15)
        self.assertIn("memory", q)
        self.assertIn("speed", q)
        self.assertEqual(q["missing_files"], [])
        self.assertGreater(q["transfer_usd"], 0)

    def test_mocked_end_to_end_vast_launch_all_three_engines(self):
        # Zero paid calls: exercises rent_vast() end-to-end for Ollama, llama.cpp GGUF, and vLLM native!
        for model, expected_engine in (
            (rental.MODELS[0], "ollama"),
            (rental.DS41_IQ2, "llamacpp"),
            (rental.NANBEIGE, "vllm"),
        ):
            with self.subTest(model=model, engine=expected_engine), tempfile.TemporaryDirectory() as td:
                need_disk = rental.disk_size(model)
                with patch.object(vast, "search", return_value=[_vast_offer(555, gpu="H200", ram=200_000, gpu_ram=144_000)]):
                    row = cloud.vast_rows(cloud.QuoteRead(disk_gib=need_disk))[0]
                seen_serve = {}
                seen_create = {}
                fake_root = Path(td) / "leases"
                fake_root.mkdir()

                def fake_create(oid, **kw):
                    seen_create.update(oid=oid, **kw)
                    return (9001, row.total)

                def fake_serve(folder, record, guard, plan, weights, start_client):
                    seen_serve.update(folder=folder, record=dict(record), plan=plan)

                def fake_release(folder):
                    rec = cloud.current(folder)
                    rec["state"] = "released"
                    cloud.save(folder, rec)

                fake_guard = MagicMock()
                fake_guard.poll.return_value = None
                fake_guard.stdin = MagicMock()
                plan = rental.plan_for(
                    row, 30, model, None,
                    rental.default_nebius_preset_for(model, vram=141, ram=200, gpu_label="H200")["settings"],
                )
                with (
                    patch.object(rental, "ROOT", fake_root),
                    patch.object(rental, "arm_release", return_value=fake_guard),
                    patch.object(vast, "create", side_effect=fake_create),
                    patch.object(vast, "attach_key") as m_key,
                    patch.object(rental, "serve", side_effect=fake_serve),
                    patch.object(vast, "release", side_effect=fake_release) as m_release,
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    rental.rent_vast(plan, row, None)
                self.assertEqual(seen_create["oid"], 555)
                self.assertIn("@sha256:", seen_create["image"])
                self.assertEqual(seen_create["disk_gib"], need_disk)
                m_key.assert_called_once()
                m_release.assert_called_once()
                self.assertEqual(seen_serve["record"]["platform"], "vast")
                self.assertEqual(seen_serve["record"]["provider"], "vast")
                self.assertIs(seen_serve["record"]["secure_cloud"], True)
                self.assertEqual(rental.runner_for_model(seen_serve["plan"]["model"]), expected_engine)

    def test_dl_verify_python_fallback_downloads_and_verifies_sha256_without_curl(self):
        blob = b"ToolsEnabled verified GGUF test payload\n" * 64
        digest = hashlib.sha256(blob).hexdigest()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", str(len(blob)))
                self.end_headers()
                self.wfile.write(blob)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

        sc = vast.onstart_for_spec(rental.runtime_spec(rental.DS41_IQ2), deadline_seconds=1800)
        dec = gzip.decompress(base64.b64decode(sc.split(" ", 2)[1])).decode("utf-8")
        # Extract the dl_verify(){ ... } definition and run it with curl hidden from PATH
        m = re.search(r"dl_verify\(\)\{.*?\n.*?\}", dec, re.S)
        self.assertIsNotNone(m)
        dl_fn = m.group(0)
        with tempfile.TemporaryDirectory() as td:
            bin_dir = Path(td) / "bin"
            bin_dir.mkdir()
            for tool in ("python3", "wc", "sha256sum", "mv", "test"):
                src = subprocess.check_output(["which", tool], text=True).strip()
                (bin_dir / tool).symlink_to(src)
            dest = Path(td) / "model.gguf"
            cmd = f"{dl_fn}\ndl_verify http://127.0.0.1:{srv.server_port}/f {dest} {digest} {len(blob)}\n"
            res = subprocess.run(
                ["/bin/bash", "-ec", cmd],
                env={"PATH": str(bin_dir)},
                capture_output=True, text=True, timeout=15,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(dest.read_bytes(), blob)


class GateG3SecureCloudHardening(unittest.TestCase):
    def test_usable_rejects_non_finite_and_invalid_numeric_fields(self):
        self.assertTrue(vast.usable(_vast_offer()))
        for field, bad_val in (
            ("dph_base", float("inf")),
            ("dph_base", float("nan")),
            ("dph_base", 0),
            ("dph_base", True),
            ("gpu_ram", float("inf")),
            ("gpu_ram", float("nan")),
            ("storage_cost", float("inf")),
            ("storage_cost", -0.1),
            ("inet_down_cost", float("nan")),
            ("inet_down_cost", -1.0),
            ("gpu_frac", 1.5),
            ("gpu_frac", float("inf")),
            ("reliability2", float("nan")),
            ("pcie_bw", float("inf")),
            ("cpu_ram", float("inf")),
        ):
            with self.subTest(field=field, bad_val=bad_val):
                self.assertFalse(vast.usable(_vast_offer(**{field: bad_val})))

    def test_validate_runtime_flags_enforces_loopback_and_port(self):
        good = ["-m", "/weights/a.gguf", "--host", "127.0.0.1", "--port", "11434"]
        self.assertTrue(vast._validate_runtime_flags(good))
        for bad in (
            ["-m", "/weights/a.gguf", "--host", "0.0.0.0", "--port", "11434"],
            ["-m", "/weights/a.gguf", "--host=0.0.0.0", "--port=11434"],
            ["-m", "/weights/a.gguf", "--host", "::", "--port", "11434"],
            ["-m", "/weights/a.gguf", "--host", "127.0.0.1", "--port", "8080"],
            ["-m", "/weights/a.gguf", "--port", "11434"],
            ["-m", "/weights/a.gguf", "--host", "127.0.0.1"],
        ):
            with self.subTest(bad=bad), self.assertRaises(vast.VastError):
                vast._validate_runtime_flags(bad)


class GateG4G5G6G7G8PresetsWarningsAndHygiene(unittest.TestCase):
    def test_zero_unauthorized_hard_blocks_and_engine_behavior_distinction(self):
        # policy/policy: assess_fit NEVER returns "block" on any model/GPU size.
        for model in rental.MODELS:
            for vram in (16, 24, 32, 48, 80, 96, 141, 180, 270):
                fit = rental.assess_fit(model, vram, ram=32)
                self.assertNotEqual(fit["level"], "block", (model, vram, fit))

        # Ollama overflow -> cpu_spill; llama.cpp/vLLM overflow -> oom_crash
        ev_ol = rental.evaluate_nebius_config(
            rental.MODELS[0],
            dict(rental.preset_settings("standard"), context=262144, slots=4),
            vram=32, ram=64, gpu_label="RTX 5090", card_id="vast-rtx5090",
        )
        self.assertEqual(ev_ol["engine_behavior"], "cpu_spill")
        self.assertTrue(any("spill" in w["message"].lower() for w in ev_ol["warnings_structured"]))

        ev_llama = rental.evaluate_nebius_config(
            rental.DS41_IQ3,
            dict(rental.preset_settings("standard"), context=262144, slots=4),
            vram=48, ram=32, gpu_label="L40S", card_id="rental-l40s",
        )
        self.assertEqual(ev_llama["engine_behavior"], "likely_oom")

        # Regression for #37: RTX 5090 (32G) + qwen4:35b-a3b Balanced Daily must be unified "ok"
        # across assess_fit() AND evaluate_nebius_config() — never contradictory Safe vs CRITICAL OOM!
        bal_5090 = rental.default_nebius_preset_for(rental.MODELS[0], vram=32, ram=62, gpu_label="RTX 5090")["settings"]
        fit_5090 = rental.assess_fit(rental.MODELS[0], 32, ram=62, settings=bal_5090)
        ev_5090 = rental.evaluate_nebius_config(rental.MODELS[0], bal_5090, vram=32, ram=62, gpu_label="RTX 5090")
        self.assertEqual(fit_5090["level"], "ok", fit_5090)
        self.assertFalse(ev_5090["hard_oom"], ev_5090)
        self.assertNotIn("CUDA OOM", " ".join(fit_5090["reasons"]))

    def test_vendor_switch_preserves_cursor_and_model_frame_never_shows_blocked_or_none_minutes(self):
        # Regression for #37: vendor switch V resets idx to 0 instead of losing selection
        from cli import tegpu_terminal as ui
        with patch.object(vast, "search", return_value=[_vast_offer(101), _vast_offer(102, gpu="A100", gpu_ram=81_000, price=1.10)]):
            v_rows = cloud.vast_rows(cloud.QuoteRead())
        all_offers = cloud.Offers()
        all_offers.extend([_nebius_offer(), *v_rows])

        it = iter(["v", "v", "ENTER"])
        loaded = []
        design = MagicMock(MOUSE_ON="", MOUSE_OFF="", MOVES={"DOWN", "UP"})
        design.pointer.side_effect = lambda k, _: k
        design.display_changed.return_value = False
        design.move.side_effect = lambda i, n, k: (i + (1 if k == "DOWN" else -1)) % n

        def read_key(_fd, _t):
            if not loaded:
                return None
            return next(it, "ESC")

        design.read_key.side_effect = read_key
        frames = []

        def draw(d, rows, idx, *a, **kw):
            if rows:
                loaded.append(True)
                frames.append((len(rows), idx, kw.get("vendor"), kw.get("message", "")))
            return ""

        with (
            patch.object(cloud, "gpu_frame", side_effect=draw),
            patch.object(cloud.sys, "stdin", MagicMock()),
            patch("termios.tcgetattr", return_value=[]),
            patch("termios.tcsetattr"),
            patch("tty.setraw"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            picked, _, _ = cloud.gpu_picker(design, lambda _r: all_offers)
        self.assertEqual(picked.platform, "vast")
        vast_frames = [f for f in frames if f[2] == "vast"]
        self.assertTrue(vast_frames)
        self.assertEqual(vast_frames[-1][1], 0)
        self.assertEqual(vast_frames[-1][3], "")

        # Regression for #37: estimate() never prints "BLOCKED" and model_frame(duration=None) never prints "None min"
        with patch.object(ui, "size", return_value=(100, 28)):
            nav = {}
            frame = picker.model_frame(
                ui, v_rows[0], nav, 1, None, "solo", "",
                snapshot=(v_rows[0], cloud.timestamp(), False),
            )
            plain = ui.ANSI.sub("", frame)
            self.assertNotIn("BLOCKED", plain)
            self.assertNotIn("None min", plain)
            self.assertNotIn("Nonem", plain)


    def test_redraw_throttle_120s_and_hygiene(self):
        # policy: 120s display refresh preserved across TEGPUBusiness and tesolo-instance-manager
        self.assertEqual(cloud.DISPLAY_REFRESH_SECONDS, 120)
        if SURFACE_TESOLO_IM.is_file():
            t_text = SURFACE_TESOLO_IM.read_text(encoding="utf-8")
            self.assertIn("120.0", t_text)
        # policy: Zero Qwen3/3.5 35B references across owned files
        bad_qwen = re.compile(r"qwen3(?:\.5)?[-_:]35b", re.I)
        for path in (*sorted((ROOT / "cli").glob("*.py")), CLI):
            text = path.read_text(encoding="utf-8", errors="ignore")
            self.assertIsNone(bad_qwen.search(text), f"Forbidden Qwen3/3.5 35B match in {path}")

    def test_p0_native_manager_and_separate_vendors_never_smushed(self):
        from cli import tegpu_terminal as ui

        # 1. Bundled im_picker.py is resolved first by native_manager() even with an empty HOME
        with tempfile.TemporaryDirectory() as td:
            thome = Path(td)
            with patch.dict(os.environ, {"HOME": str(thome), "PATH": "", "TEGPU_PICKER_BIN": ""}, clear=True):
                found = launcher.native_manager()
                self.assertIsNotNone(found)
                self.assertEqual(Path(found).name, "im_picker.py")
                cmd = launcher.command("solo", "colab", [])
                self.assertEqual(cmd, [found, "--action", "popup"])

        # 2. Explicit TEGPU_PICKER_BIN override still works cleanly
        with tempfile.TemporaryDirectory() as td:
            thome = Path(td)
            picker_bin = thome / "custom-im-picker"
            picker_bin.write_text("#!/usr/bin/env python3\n", encoding="utf-8")
            picker_bin.chmod(0o755)
            with patch.dict(os.environ, {"HOME": str(thome), "PATH": "", "TEGPU_PICKER_BIN": str(picker_bin)}, clear=True):
                self.assertEqual(launcher.native_manager(), str(picker_bin))

        # 3. Vendor tabs ALWAYS visible even when Nebius returns 0 rows, separate Vendor/Region columns,
        #    and ZERO smushed "Nebius · Vast.ai" or generic "Nebius · Spot" headers when vendor=="all"!
        with patch.object(vast, "search", return_value=[_vast_offer(101)]):
            v_only = cloud.Offers()
            v_only.extend(cloud.vast_rows(cloud.QuoteRead()))
            v_only.partial = True
        with patch.object(ui, "size", return_value=(116, 30)):
            nav = {}
            frame_all = cloud.gpu_frame(
                ui, v_only, 0, cloud.timestamp(), nav,
                tier="on_demand",
                counts={"on_demand": 1, "preemptible": 0},
                vendor="all",
                vendor_counts={"all": 1, "nebius": 0, "vast": 1},
            )
            plain_all = ui.ANSI.sub("", frame_all)
            self.assertIn("All Vendors (1)", plain_all)
            self.assertIn("Nebius (0)", plain_all)
            self.assertIn("Vast.ai · Secure Cloud (1)", plain_all)
            self.assertIn("Vendor", plain_all)
            self.assertIn("Region", plain_all)
            self.assertIn("Nebius offers unavailable", plain_all)
            self.assertNotIn("Nebius · Vast", plain_all)
            self.assertNotIn("Nebius · Spot", plain_all)

            # Spot tab with vendor=="all" MUST say "Spot · All Vendors", NEVER "Nebius · Spot"!
            neb_spot = cloud.Offers()
            neb_spot.extend([_nebius_offer()._replace(tier="preemptible", on_demand_price=3.0)])
            frame_spot = cloud.gpu_frame(
                ui, neb_spot, 0, cloud.timestamp(), {},
                tier="preemptible",
                counts={"on_demand": 0, "preemptible": 1},
                vendor="all",
                vendor_counts={"all": 1, "nebius": 1, "vast": 0},
            )
            plain_spot = ui.ANSI.sub("", frame_spot)
            self.assertIn("Spot · All Vendors", plain_spot)
            self.assertNotIn("Nebius · Spot", plain_spot)
            self.assertNotIn("Nebius · Vast", plain_spot)


if __name__ == "__main__":
    unittest.main(verbosity=2)

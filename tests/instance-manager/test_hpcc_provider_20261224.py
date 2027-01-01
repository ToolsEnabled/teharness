"""Unit, policy-compliance, and dry-run SLURM tests for tegpu_hpcc + Muse-Glimmer-1.5."""
from __future__ import annotations
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
sys.path.insert(0, str(ROOT / "cli"))
import tegpu_guard as guard  # noqa: E402
import tegpu_hpcc as hpcc  # noqa: E402
import tegpu_managed as managed  # noqa: E402
import tegpu_presets as presets  # noqa: E402


def _make_sample_cfg(tmp: Path) -> Path:
    cfg_path = tmp / "hpcc.json"
    cfg = {
        "version": 1,
        "cluster_name": "test-cluster",
        "ssh_alias": "cluster-login",
        "user": "alice",
        "account": "research",
        "gpu_partition": "gpu_part",
        "cpu_partition": "cpu_part",
        "gres": "gpu:ada6000:1",
        "gpu_label": "RTX 6000 Ada (HPCC)",
        "gpu_type": "ada6000",
        "gpu_vram_gb": 48,
        "max_gpus": 2,
        "cpus_per_gpu": 16,
        "mem_gb": 140,
        "remote_root": "/scratch/alice/work",
        "remote_state_dir": "/scratch/alice/work/state",
        "tunnel_mode": "proxyjump",
        "default_nice": 15000,
        "default_hours": 4,
        "idle_minutes": 20,
        "yield_on_reasons": ["AssocGrpGRES", "AssocGrpCpu", "AssocGrpMem"],
        "default_model": "qwen4-35b-base",
        "models": {
            "qwen4-35b-base": {
                "model_id": "qwen4-35b-base",
                "preset_model": "qwen4-35b-base",
                "engine": "llama.cpp",
                "bin": "/scratch/alice/bin/llama-server",
                "slab": "/scratch/alice/models/muse.tgl",
                "tokenizer": "/scratch/alice/models/tokenizer.json",
                "slots": 48,
                "ctx": 110000,
                "kv_pool": 65536,
            },
            "qwen4-35b-a3b": {
                "model_id": "qwen4-35b-base",
                "preset_model": "qwen4-35b-base",
                "engine": "llama.cpp",
                "bin": "/scratch/alice/bin/llama-server",
                "model_path": "/scratch/alice/models/qwen4.gguf",
                "slots": 16,
                "ctx": 131072,
                "kv_pool": 65536,
            },
        },
    }
    cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    os.chmod(cfg_path, 0o600)
    return cfg_path


def _bundle(
    sinfo="node01|gpu_part|up|gpu:ada6000:4|64|512000",
    user_sq="",
    part_sq="",
    sacct="research|alice|cpu=32,gres/gpu=2,mem=300G|",
    scontrol="NodeName=node01 CPUAlloc=16 CPUEfctv=64 RealMemory=512000 AllocMem=65536 State=MIXED CfgTRES=cpu=64,gres/gpu=4 AllocTRES=cpu=16,gres/gpu=1",
):
    return (
        "===TEGPU_SEC:SINFO===\n" + sinfo + "\n"
        "===TEGPU_SEC:USER_SQUEUE===\n" + user_sq + "\n"
        "===TEGPU_SEC:PART_SQUEUE===\n" + part_sq + "\n"
        "===TEGPU_SEC:SACCTMGR===\n" + sacct + "\n"
        "===TEGPU_SEC:SCONTROL===\n" + scontrol + "\n"
        "===TEGPU_SEC:END===\n"
    )


class TestHpccProviderCompliance(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.tmp = Path(self.td.name)
        self.cfg_path = _make_sample_cfg(self.tmp)
        self.state_path = self.tmp / "state"
        self.guard_dir = self.tmp / "guard"
        self._env_backup = {k: os.environ.get(k) for k in ("TEGPU_HPCC_CONFIG", "TEGPU_HPCC_STATE", "TEGPU_GUARD_DIR")}
        os.environ["TEGPU_HPCC_CONFIG"] = str(self.cfg_path)
        os.environ["TEGPU_HPCC_STATE"] = str(self.state_path)
        os.environ["TEGPU_GUARD_DIR"] = str(self.guard_dir)

    def tearDown(self):
        for k, v in self._env_backup.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.td.cleanup()

    def test_private_config_permissions_single_gpu_and_d181_tier_ranges(self):
        os.chmod(self.cfg_path, 0o644)
        with self.assertRaises(hpcc.HpccError):
            hpcc.load_config()
        os.chmod(self.cfg_path, 0o600)
        cfg = hpcc.load_config()
        self.assertEqual(cfg["default_nice"], 15000)

        # Multi-GPU GRES (both numeric and comma-separated) MUST be rejected
        for bad_gres in ("gpu:ada6000:2", "gpu:ada6000:1,gpu:a100:1"):
            bad = json.loads(self.cfg_path.read_text())
            bad["gres"] = bad_gres
            self.cfg_path.write_text(json.dumps(bad))
            os.chmod(self.cfg_path, 0o600)
            with self.assertRaises(hpcc.HpccError):
                hpcc.load_config()

        # Priority tier bounds: P1 = 0..200 (default 100), P2 = 500..2000 (default 1000), P3/agent = 15000+
        self.assertEqual(hpcc.resolve_tier_nice("priority1"), ("priority1", 100))
        self.assertEqual(hpcc.resolve_tier_nice("p1", 200), ("priority1", 200))
        self.assertEqual(hpcc.resolve_tier_nice("priority2"), ("priority2", 1000))
        self.assertEqual(hpcc.resolve_tier_nice("bench", 500), ("priority2", 500))
        self.assertEqual(hpcc.resolve_tier_nice("quant", 2000), ("priority2", 2000))
        self.assertEqual(hpcc.resolve_tier_nice("agent"), ("agent", 15000))

        # Out-of-range nice values MUST be rejected
        for bad_tier, bad_nice in (("priority1", 201), ("priority1", 500), ("priority2", 200), ("priority2", 2001), ("agent", 2000)):
            with self.assertRaises(hpcc.HpccError):
                hpcc.resolve_tier_nice(bad_tier, bad_nice)

        # Tier rank boundaries: nice=500 MUST be rank 2 (never rank 1!)
        self.assertEqual(hpcc._tier_rank(0), 1)
        self.assertEqual(hpcc._tier_rank(200), 1)
        self.assertEqual(hpcc._tier_rank(500), 2)
        self.assertEqual(hpcc._tier_rank(1000), 2)
        self.assertEqual(hpcc._tier_rank(2000), 2)
        self.assertEqual(hpcc._tier_rank(15000), 3)

    def test_sbatch_script_and_loopback_tunnel_invariants(self):
        cfg = hpcc.load_config()
        for model_key in ("qwen4-35b-base", "qwen4-35b-a3b"):
            dry = hpcc.start_instance(cfg, model=model_key, dry_run=True, skip_remote=True)
            self.assertTrue(dry["ok"])
            self.assertEqual(dry["tier"], "agent")
            self.assertEqual(dry["nice"], 15000)
            script = dry["sbatch_script"]
            self.assertIn("#SBATCH --gres=gpu:ada6000:1", script)
            self.assertIn("#SBATCH --nice=15000", script)
            self.assertIn("#SBATCH --signal=B:TERM@120", script)
            self.assertIn("--host 127.0.0.1", script)
            self.assertNotIn("0.0.0.0", script)
            chk = subprocess.run(["bash", "-n"], input=script, text=True, capture_output=True)
            self.assertEqual(chk.returncode, 0, f"bash -n failed for {model_key}: {chk.stderr}")
            tun = dry["tunnel_cmd_template"]
            self.assertIn("-J", tun)
            self.assertIn("127.0.0.1:24100:127.0.0.1:8080", tun)
            self.assertNotIn("-R", tun)

        serve_cfg = {
            "account": "research",
            "gpu_partition": "gpu_part",
            "gres": "gpu:ada6000:1",
            "cpus_per_gpu": 16,
            "mem_gb": 140,
            "remote_state_dir": "/scratch/alice/work/state",
        }
        slab_script = hpcc.build_sbatch_script(
            serve_cfg, rental_id="tegpu-slab", job_name="tegpu-slab", model_key="muse",
            mcfg={"engine": "teserve", "bin": "/scratch/alice/bin/serve", "model_id": "muse",
                  "slab": "/scratch/alice/models/muse.tgl", "tokenizer": "/scratch/alice/models/tokenizer.json"},
            nice=15000, hours=1, slots=4, ctx=1024,
        )
        self.assertIn("--slab", slab_script)
        self.assertIn("--host 127.0.0.1", slab_script)
        self.assertNotIn("0.0.0.0", slab_script)
        ckpt_script = hpcc.build_sbatch_script(
            serve_cfg, rental_id="tegpu-ckpt", job_name="tegpu-ckpt", model_key="qwen",
            mcfg={"engine": "TEServe", "bin": "/scratch/alice/bin/serve", "model_id": "qwen",
                  "checkpoint": "/scratch/alice/models/model.ckpt", "ple_file": "/scratch/alice/models/model.ple"},
            nice=15000, hours=1, slots=4, ctx=1024,
        )
        self.assertIn("--checkpoint", ckpt_script)
        self.assertIn("--ple-file", ckpt_script)
        self.assertIn("--serve", ckpt_script)
        self.assertIn("--host 127.0.0.1", ckpt_script)
        self.assertNotIn("0.0.0.0", ckpt_script)

    def test_preflight_blocks_missing_artifacts_zero_gpus_and_higher_prio_pending(self):
        cfg = hpcc.load_config()

        def runner_missing(_c, cmd, **_kw):
            if "TEGPU_SEC:SINFO" in cmd:
                return subprocess.CompletedProcess(cmd, 0, _bundle(), "")
            return subprocess.CompletedProcess(cmd, 0, "MISSING:/scratch/alice/models/muse.tgl\nARTIFACT_CHECK_DONE\n", "")

        with self.assertRaisesRegex(hpcc.HpccError, "Missing remote artifacts"):
            hpcc.preflight(cfg, runner=runner_missing)

        full_node = (
            "NodeName=node01 CPUAlloc=64 CPUEfctv=64 RealMemory=512000 AllocMem=512000 "
            "State=ALLOCATED CfgTRES=cpu=64,gres/gpu=4 AllocTRES=cpu=64,gres/gpu=4"
        )
        done = "ARTIFACT_CHECK_DONE\n"

        def runner_full(_c, cmd, **_kw):
            if "ARTIFACT_CHECK_DONE" in cmd:
                return subprocess.CompletedProcess(cmd, 0, done, "")
            return subprocess.CompletedProcess(cmd, 0, _bundle(scontrol=full_node), "")

        queued = hpcc.preflight(cfg, runner=runner_full)
        self.assertTrue(queued["ok"])
        self.assertTrue(queued["queued_for_gpu"])
        self.assertEqual(queued["available_gpus"], 0)

        busy = "\n".join([
            "7001|gpu_part|job-a|RUNNING|0:10|4:00:00|gres/gpu:ada6000:1|8|64G|node01|alice|1|15000",
            "7002|gpu_part|job-b|RUNNING|0:10|4:00:00|gres/gpu:ada6000:1|8|64G|node01|alice|1|15000",
        ])

        def runner_quota(_c, cmd, **_kw):
            if "ARTIFACT_CHECK_DONE" in cmd:
                return subprocess.CompletedProcess(cmd, 0, done, "")
            return subprocess.CompletedProcess(cmd, 0, _bundle(scontrol=full_node, user_sq=busy), "")

        held = hpcc.preflight(cfg, runner=runner_quota)
        self.assertTrue(held["ok"])
        self.assertTrue(held["queued_for_gpu"])
        self.assertEqual(held["available_gpus"], 0)
        self.assertIsNone(hpcc.launch_wait_reason({
            "probe_ok": True, "user_quota_free_gpus": 0, "physical_free_gpus": 0,
        }))

        attempts = {"n": 0}

        def runner_blip(_c, cmd, **_kw):
            if "TEGPU_SEC:SINFO" in cmd:
                attempts["n"] += 1
                if attempts["n"] == 1:
                    return subprocess.CompletedProcess(cmd, 1, "", "temporary slurm blip")
                return subprocess.CompletedProcess(cmd, 0, _bundle(scontrol=full_node), "")
            if "ARTIFACT_CHECK_DONE" in cmd:
                return subprocess.CompletedProcess(cmd, 0, done, "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        retried = hpcc.preflight_keeping_on(cfg, runner=runner_blip, attempts=3, pause_s=0)
        self.assertTrue(retried["queued_for_gpu"])
        self.assertGreaterEqual(attempts["n"], 2)


        def runner_pending_p1(_c, cmd, **_kw):
            if "ARTIFACT_CHECK_DONE" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "ARTIFACT_CHECK_DONE\n", "")
            p1_line = "99001|gpu_part|p1-job|PENDING|0:00|4:00:00|gres/gpu:ada6000:1|8|64G|(AssocGrpGRES)|alice|120000000|100"
            return subprocess.CompletedProcess(cmd, 0, _bundle(user_sq=p1_line), "")

        # A higher-priority job stays ahead in SLURM; Launch still submits and
        # waits instead of refusing the press.
        pending = hpcc.preflight(cfg, tier="agent", runner=runner_pending_p1)
        self.assertTrue(pending["ok"])

    def test_drained_node_keeps_trying_instead_of_failing_the_press(self):
        cfg = hpcc.load_config()
        drain = (
            "NodeName=node01 CPUAlloc=16 CPUEfctv=64 RealMemory=512000 AllocMem=65536 "
            "State=MIXED+DRAIN CfgTRES=cpu=64,gres/gpu=10 AllocTRES=cpu=16,gres/gpu=3"
        )
        node = hpcc.parse_scontrol_nodes(drain)["nodes"][0]
        self.assertEqual(node["free_gpus"], 0)
        self.assertEqual(node["idle_gpus"], 7)
        self.assertFalse(node["schedulable"])
        probe = hpcc.parse_probe_bundle(cfg, _bundle(scontrol=drain))
        self.assertTrue(probe["node_draining"])
        self.assertEqual(probe["idle_gpus_while_unschedulable"], 7)
        self.assertEqual(probe["available_gpus"], 0)
        self.assertTrue(hpcc._allocation_refused(
            "allocation failure: Requested node configuration is not available"
        ))
        self.assertFalse(hpcc._allocation_refused("Access denied"))

        calls = {"sbatch": 0}

        def runner(_c, cmd, **_kw):
            if "ARTIFACT_CHECK_DONE" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "ARTIFACT_CHECK_DONE\n", "")
            if str(cmd).startswith("sbatch"):
                calls["sbatch"] += 1
                return subprocess.CompletedProcess(
                    cmd, 1, "", "allocation failure: Requested node configuration is not available",
                )
            return subprocess.CompletedProcess(cmd, 0, _bundle(scontrol=drain), "")

        detached = []

        def fake_detach(rid, job_name):
            detached.append(job_name)
            return "detached"

        with unittest.mock.patch.object(hpcc, "_detach_supervisor", fake_detach):
            out = hpcc.start_instance(cfg, runner=runner)
        self.assertEqual(calls["sbatch"], 1)
        self.assertTrue(out["ok"])
        self.assertTrue(out["queued_for_gpu"])
        self.assertEqual(out["state"], "retrying_submit")
        self.assertNotIn("sbatch_script", out)
        self.assertIn("keeps trying", out["message"])
        self.assertIn("7 GPUs are idle", out["message"])
        disk = json.loads((self.state_path / f"{out['id']}.json").read_text())
        self.assertIn("#SBATCH --gres=", disk["sbatch_script"])
        self.assertEqual(disk["state"], "retrying_submit")
        self.assertEqual(detached, [out["job_name"]])

        def runner_denied(_c, cmd, **_kw):
            if "ARTIFACT_CHECK_DONE" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "ARTIFACT_CHECK_DONE\n", "")
            if str(cmd).startswith("sbatch"):
                return subprocess.CompletedProcess(cmd, 1, "", "Access denied")
            return subprocess.CompletedProcess(cmd, 0, _bundle(scontrol=drain), "")

        detached.clear()
        # Fresh state: the first part left a reusable queued launch behind.
        for _p in self.state_path.glob("*.json"):
            _p.unlink()
        # Any non-zero sbatch exit is a refusal, not a fatal error: the
        # launch is recorded as retrying_submit and the supervisor keeps
        # submitting until SLURM accepts a job.
        with unittest.mock.patch.object(hpcc, "_detach_supervisor", fake_detach):
            out_denied = hpcc.start_instance(cfg, runner=runner_denied)
        self.assertTrue(out_denied["ok"])
        self.assertTrue(out_denied["queued_for_gpu"])
        self.assertEqual(out_denied["state"], "retrying_submit")
        self.assertEqual(detached, [out_denied["job_name"]])
        disk_denied = json.loads((self.state_path / f"{out_denied['id']}.json").read_text())
        self.assertEqual(disk_denied["state"], "retrying_submit")
        self.assertIn("Access denied", disk_denied["last_submit_error"])

    def test_submit_retries_until_slurm_accepts(self):
        cfg = hpcc.load_config()
        rid = "tegpu-" + ("a" * 24)
        rec = {
            "id": rid,
            "sbatch_script": "#!/bin/bash\n#SBATCH --job-name=tegpu-hpcc-test\ntrue\n",
            "queue_deadline": time.time() + 3600,
            "node_draining": True,
            "idle_gpus_while_unschedulable": 7,
            "state": "retrying_submit",
        }
        path = self.state_path / f"{rid}.json"
        hpcc._atomic_write_json(path, rec)
        seen = {"n": 0}

        def runner(_c, cmd, **_kw):
            seen["n"] += 1
            if seen["n"] == 1:
                return subprocess.CompletedProcess(cmd, 1, "", "Requested node configuration is not available")
            return subprocess.CompletedProcess(cmd, 0, "12345\n", "")

        jid = hpcc._submit_until_accepted(
            cfg, rec, path, self.state_path / f"{rid}.stop", pause_s=0, runner=runner,
        )
        self.assertEqual(jid, "12345")
        saved = json.loads(path.read_text())
        self.assertEqual(saved["state"], "submitted")
        self.assertEqual(saved["slurm_job_id"], "12345")
        # The script is kept so the supervisor can resubmit if this
        # job ends before ready.
        self.assertEqual(saved["sbatch_script"], rec["sbatch_script"])
        self.assertEqual(seen["n"], 2)

        # No time cap: an expired queue_deadline must not stop the retry.
        # Only a stop flag ends the wait.
        rid2 = "tegpu-" + ("b" * 24)
        rec2 = {
            "id": rid2,
            "sbatch_script": "#!/bin/bash\ntrue\n",
            "queue_deadline": time.time() - 1,
            "state": "retrying_submit",
        }
        path2 = self.state_path / f"{rid2}.json"
        hpcc._atomic_write_json(path2, rec2)
        seen2 = {"n": 0}

        def runner2(_c, cmd, **_kw):
            seen2["n"] += 1
            if seen2["n"] == 1:
                return subprocess.CompletedProcess(cmd, 1, "", "Requested node configuration is not available")
            return subprocess.CompletedProcess(cmd, 0, "54321\n", "")

        jid2 = hpcc._submit_until_accepted(
            cfg, rec2, path2, self.state_path / f"{rid2}.stop", pause_s=0, runner=runner2,
        )
        self.assertEqual(jid2, "54321")
        self.assertEqual(seen2["n"], 2)

        rid3 = "tegpu-" + ("c" * 24)
        rec3 = {
            "id": rid3,
            "sbatch_script": "#!/bin/bash\ntrue\n",
            "state": "retrying_submit",
        }
        path3 = self.state_path / f"{rid3}.json"
        hpcc._atomic_write_json(path3, rec3)
        (self.state_path / f"{rid3}.stop").touch()

        def boom(*_a, **_k):
            raise AssertionError("sbatch must not run after a stop flag")

        self.assertIsNone(hpcc._submit_until_accepted(
            cfg, rec3, path3, self.state_path / f"{rid3}.stop", pause_s=0, runner=boom,
        ))
        self.assertEqual(json.loads(path3.read_text())["stop_reason"], "stopped")

    def test_submit_retries_ssh_and_controller_errors(self):
        # SSH timeouts and SLURM controller errors are transient: the
        # submit loop keeps trying until SLURM accepts the job.
        cfg = hpcc.load_config()
        rid = "tegpu-" + ("d" * 24)
        rec = {"id": rid, "sbatch_script": "#!/bin/bash\ntrue\n", "state": "retrying_submit"}
        path = self.state_path / f"{rid}.json"
        hpcc._atomic_write_json(path, rec)
        seen = {"n": 0}

        def runner(_c, cmd, **_kw):
            seen["n"] += 1
            if seen["n"] == 1:
                raise subprocess.TimeoutExpired(cmd, 30)
            if seen["n"] == 2:
                return subprocess.CompletedProcess(cmd, 1, "", "Unable to contact slurm controller")
            return subprocess.CompletedProcess(cmd, 0, "24680\n", "")

        jid = hpcc._submit_until_accepted(
            cfg, rec, path, self.state_path / f"{rid}.stop", pause_s=0, runner=runner,
        )
        self.assertEqual(jid, "24680")
        self.assertEqual(seen["n"], 3)

    def test_submit_cancels_job_accepted_after_stop(self):
        # A stop arriving while sbatch is being accepted must cancel the
        # just-accepted job instead of leaking it.
        cfg = hpcc.load_config()
        rid = "tegpu-" + ("e" * 24)
        rec = {"id": rid, "sbatch_script": "#!/bin/bash\ntrue\n", "state": "retrying_submit"}
        path = self.state_path / f"{rid}.json"
        hpcc._atomic_write_json(path, rec)
        calls = {"sbatch": 0, "scancel": 0}

        def runner(_c, cmd, **_kw):
            if str(cmd).startswith("sbatch"):
                calls["sbatch"] += 1
                return subprocess.CompletedProcess(cmd, 0, "13579\n", "")
            if str(cmd).startswith("scancel "):
                calls["scancel"] += 1
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        stop_after_submit = {"flag": False}

        def stop_check():
            return stop_after_submit["flag"]

        orig_runner = runner

        def checking_runner(_c, cmd, **_kw):
            out = orig_runner(_c, cmd, **_kw)
            if str(cmd).startswith("sbatch"):
                stop_after_submit["flag"] = True
            return out

        self.assertIsNone(hpcc._submit_until_accepted(
            cfg, rec, path, self.state_path / f"{rid}.stop", pause_s=0,
            runner=checking_runner, stop_check=stop_check,
        ))
        self.assertEqual(calls["scancel"], 1)
        self.assertEqual(json.loads(path.read_text())["stop_reason"], "stopped")

    def test_submit_retries_exit_zero_without_job_id(self):
        # Exit 0 with no job ID (empty output, or a banner before the
        # ID) must keep trying, not give up or lose the job.
        cfg = hpcc.load_config()
        rid = "tegpu-" + ("f" * 24)
        rec = {"id": rid, "sbatch_script": "#!/bin/bash\ntrue\n", "state": "retrying_submit"}
        path = self.state_path / f"{rid}.json"
        hpcc._atomic_write_json(path, rec)
        seen = {"n": 0}

        def runner(_c, cmd, **_kw):
            seen["n"] += 1
            if seen["n"] == 1:
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.CompletedProcess(cmd, 0, "login banner\n77777;extra\n", "")

        jid = hpcc._submit_until_accepted(
            cfg, rec, path, self.state_path / f"{rid}.stop", pause_s=0, runner=runner,
        )
        self.assertEqual(jid, "77777")
        self.assertEqual(seen["n"], 2)
        saved = json.loads(path.read_text())
        self.assertEqual(saved["state"], "submitted")
        self.assertEqual(saved["sbatch_script"], rec["sbatch_script"])

    def test_submit_records_failed_cancel_after_stop(self):
        # A failed cancel after a stop must be recorded, not hidden:
        # the job may still be live.
        cfg = hpcc.load_config()
        rid = "tegpu-" + ("0" * 24)
        rec = {"id": rid, "sbatch_script": "#!/bin/bash\ntrue\n", "state": "retrying_submit"}
        path = self.state_path / f"{rid}.json"
        hpcc._atomic_write_json(path, rec)

        def runner(_c, cmd, **_kw):
            if str(cmd).startswith("sbatch"):
                return subprocess.CompletedProcess(cmd, 0, "13579\n", "")
            if str(cmd).startswith("scancel "):
                raise RuntimeError("scancel unreachable")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        stop_after_submit = {"flag": False}

        def stop_check():
            return stop_after_submit["flag"]

        def checking_runner(_c, cmd, **_kw):
            out = runner(_c, cmd, **_kw)
            if str(cmd).startswith("sbatch"):
                stop_after_submit["flag"] = True
            return out

        self.assertIsNone(hpcc._submit_until_accepted(
            cfg, rec, path, self.state_path / f"{rid}.stop", pause_s=0,
            runner=checking_runner, stop_check=stop_check,
        ))
        saved = json.loads(path.read_text())
        self.assertEqual(saved["stop_reason"], "stopped")
        self.assertTrue(saved["cancel_failed"])
        self.assertFalse(saved["confirmed_off"])
        self.assertIn("scancel unreachable", saved["teardown_error"])

    def test_first_submit_transport_error_queues_launch(self):
        # A timeout on the first sbatch must not fail the launch: the
        # record is created as retrying_submit and the supervisor
        # keeps submitting.
        cfg = hpcc.load_config()

        def runner(_c, cmd, **_kw):
            if "ARTIFACT_CHECK_DONE" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "ARTIFACT_CHECK_DONE\n", "")
            if str(cmd).startswith("sbatch"):
                raise subprocess.TimeoutExpired(cmd, 30)
            return subprocess.CompletedProcess(cmd, 0, _bundle(), "")

        detached = []

        def fake_detach(rid, job_name):
            detached.append(job_name)
            return "detached"

        with unittest.mock.patch.object(hpcc, "_detach_supervisor", fake_detach):
            out = hpcc.start_instance(cfg, runner=runner)
        self.assertEqual(out["state"], "retrying_submit")
        self.assertTrue(out["queued_for_gpu"])
        disk = json.loads((self.state_path / f"{out['id']}.json").read_text())
        self.assertIn("#SBATCH --gres=", disk["sbatch_script"])
        self.assertEqual(detached, [out["job_name"]])

    def _supervise_rec(self, rid, **over):
        rec = {
            "id": rid,
            "provider": "hpcc",
            "slurm_job_id": "11111",
            "model_id": "qwen4-35b-base",
            "engine": "llama.cpp",
            "slots": 16,
            "ctx": 131072,
            "idle_minutes": 0,
            "hours": 0.0001,
            "state": "waiting_slurm",
            "sbatch_script": "#!/bin/bash\ntrue\n",
        }
        rec.update(over)
        path = self.state_path / f"{rid}.json"
        hpcc._atomic_write_json(path, rec)
        return path

    def _supervise_patches(self, poll_responses, healthy_seq, register_fn=None):
        """Patch the SSH/tunnel/registry seams of _supervise.

        poll_responses: list of stdout strings for the SQUEUE_RC poll.
        healthy_seq: sequence of _endpoint_healthy results.
        """
        calls = {"sbatch": 0, "rm": 0, "scancel": 0}
        queue = list(poll_responses)
        healthy = list(healthy_seq)

        def fake_ssh(_c, cmd, **_kw):
            if "SQUEUE_RC" in cmd:
                if not queue:
                    raise AssertionError("unexpected extra poll")
                return subprocess.CompletedProcess(cmd, 0, queue.pop(0), "")
            if str(cmd).startswith("sbatch"):
                calls["sbatch"] += 1
                return subprocess.CompletedProcess(cmd, 0, "22222\n", "")
            if str(cmd).startswith("rm -f"):
                calls["rm"] += 1
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if str(cmd).startswith("scancel "):
                calls["scancel"] += 1
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        class FakeProc:
            pid = 4242

            def poll(self):
                return None

            def terminate(self):
                pass

            def wait(self, timeout=None):
                return 0

        def fake_popen(*_a, **_k):
            return FakeProc()

        def fake_healthy(_port):
            return healthy.pop(0) if healthy else True

        patches = [
            unittest.mock.patch.object(hpcc, "_ssh_run", fake_ssh),
            unittest.mock.patch.object(hpcc, "build_tunnel_cmd", lambda *a, **k: ["ssh", "tunnel"]),
            unittest.mock.patch.object(hpcc, "_pick_local_port", lambda: 24101),
            unittest.mock.patch.object(hpcc, "_endpoint_healthy", fake_healthy),
            unittest.mock.patch.object(hpcc, "probe_live", lambda *a, **k: {"probe_ok": False}),
            unittest.mock.patch.object(hpcc, "in_use", lambda *a, **k: False),
            unittest.mock.patch.object(hpcc.time, "sleep", lambda *a, **k: None),
            unittest.mock.patch.object(subprocess, "Popen", fake_popen),
        ]
        if register_fn is None:
            class _OkCtx:
                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

            register_fn = lambda _row: _OkCtx()
        patches.append(unittest.mock.patch.object(managed, "register", register_fn))
        return patches, calls

    def test_supervise_squeue_outage_is_not_job_gone(self):
        # A failing squeue (SQUEUE_RC:1) must keep polling, never
        # resubmit: the empty STATE is not evidence the job ended.
        rid = "tegpu-" + ("1" * 24)
        path = self._supervise_rec(rid)
        ready = '{"host": "node01", "port": 8080}'
        patches, calls = self._supervise_patches(
            ["STATE:\nSQUEUE_RC:1\n", "STATE:\nSQUEUE_RC:1\n", f"STATE:RUNNING\nSQUEUE_RC:0\n{ready}"],
            [True],
        )
        for p in patches:
            p.start()
        try:
            self.assertEqual(hpcc._supervise(rid), 0)
        finally:
            for p in patches:
                p.stop()
        saved = json.loads(path.read_text())
        # The supervisor reached ready (ready_utc set) and then tore
        # down on the short TTL, marking the record stopped.
        self.assertIn("ready_utc", saved)
        self.assertEqual(saved["slurm_job_id"], "11111")
        self.assertTrue(saved["confirmed_off"])
        self.assertEqual(calls["sbatch"], 0)
        self.assertEqual(calls["rm"], 0)

    def test_supervise_resubmits_terminal_job_and_clears_ready_file(self):
        # A job that ends before ready is resubmitted from the kept
        # script, after clearing the stale ready file.
        rid = "tegpu-" + ("2" * 24)
        path = self._supervise_rec(rid)
        ready = '{"host": "node01", "port": 8080}'
        patches, calls = self._supervise_patches(
            ["STATE:FAILED\nSQUEUE_RC:0\n", f"STATE:RUNNING\nSQUEUE_RC:0\n{ready}"],
            [True],
        )
        for p in patches:
            p.start()
        try:
            self.assertEqual(hpcc._supervise(rid), 0)
        finally:
            for p in patches:
                p.stop()
        saved = json.loads(path.read_text())
        self.assertIn("ready_utc", saved)
        self.assertEqual(saved["slurm_job_id"], "22222")
        self.assertEqual(calls["sbatch"], 1)
        self.assertEqual(calls["rm"], 1)

    def test_supervise_invalid_job_id_resubmits(self):
        # A purged job reports "Invalid job id" with a non-zero squeue
        # exit: that is evidence the job ended, so resubmit.
        rid = "tegpu-" + ("5" * 24)
        path = self._supervise_rec(rid)
        ready = '{"host": "node01", "port": 8080}'
        patches, calls = self._supervise_patches(
            ["STATE:slurmstepd: error: Invalid job id specified\nSQUEUE_RC:1\n",
             f"STATE:RUNNING\nSQUEUE_RC:0\n{ready}"],
            [True],
        )
        for p in patches:
            p.start()
        try:
            self.assertEqual(hpcc._supervise(rid), 0)
        finally:
            for p in patches:
                p.stop()
        saved = json.loads(path.read_text())
        self.assertIn("ready_utc", saved)
        self.assertEqual(saved["slurm_job_id"], "22222")
        self.assertEqual(calls["sbatch"], 1)
        self.assertEqual(calls["rm"], 1)

    def test_supervise_writes_supervisor_pid_before_first_submit(self):
        # Quota and stop paths key off supervisor_pid, so it must be
        # recorded before any submit attempt, not only after acceptance.
        rid = "tegpu-" + ("6" * 24)
        path = self._supervise_rec(rid, slurm_job_id="")
        (self.state_path / f"{rid}.stop").write_text("", encoding="utf-8")
        self.assertEqual(hpcc._supervise(rid), 0)
        saved = json.loads(path.read_text())
        self.assertEqual(saved["supervisor_pid"], os.getpid())

    def test_submit_adopts_job_after_ssh_timeout(self):
        # A submit whose result was lost (SSH timeout) may already be
        # queued: adopt it by job name instead of submitting a duplicate.
        cfg = hpcc.load_config()
        rid = "tegpu-" + ("7" * 24)
        rec = {
            "id": rid,
            "job_name": "tegpu-hpcc-77777777",
            "sbatch_script": "#!/bin/bash\n#SBATCH --job-name=tegpu-hpcc-77777777\ntrue\n",
            "state": "retrying_submit",
        }
        path = self.state_path / f"{rid}.json"
        hpcc._atomic_write_json(path, rec)
        seen = {"sbatch": 0}

        def runner(_c, cmd, **_kw):
            if str(cmd).startswith("sbatch"):
                seen["sbatch"] += 1
                raise OSError("ssh timeout")
            if "squeue" in str(cmd):
                return subprocess.CompletedProcess(
                    cmd, 0, "99999|tegpu-hpcc-77777777|PENDING\n", "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        jid = hpcc._submit_until_accepted(
            cfg, rec, path, self.state_path / f"{rid}.stop", pause_s=0, runner=runner,
        )
        self.assertEqual(jid, "99999")
        self.assertEqual(seen["sbatch"], 1)
        saved = json.loads(path.read_text())
        self.assertEqual(saved["state"], "submitted")
        self.assertEqual(saved["slurm_job_id"], "99999")

    def test_submit_adopts_job_after_exit_zero_without_id(self):
        # Exit 0 with no job ID may mean the submit landed without
        # printing its ID: adopt the queued job by name.
        cfg = hpcc.load_config()
        rid = "tegpu-" + ("8" * 24)
        rec = {
            "id": rid,
            "job_name": "tegpu-hpcc-88888888",
            "sbatch_script": "#!/bin/bash\n#SBATCH --job-name=tegpu-hpcc-88888888\ntrue\n",
            "state": "retrying_submit",
        }
        path = self.state_path / f"{rid}.json"
        hpcc._atomic_write_json(path, rec)
        seen = {"sbatch": 0}

        def runner(_c, cmd, **_kw):
            if str(cmd).startswith("sbatch"):
                seen["sbatch"] += 1
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if "squeue" in str(cmd):
                return subprocess.CompletedProcess(
                    cmd, 0, "88888|tegpu-hpcc-88888888|PENDING\n", "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        jid = hpcc._submit_until_accepted(
            cfg, rec, path, self.state_path / f"{rid}.stop", pause_s=0, runner=runner,
        )
        self.assertEqual(jid, "88888")
        self.assertEqual(seen["sbatch"], 1)
        self.assertEqual(json.loads(path.read_text())["state"], "submitted")

    def test_start_tunnel_retries_spawn_failure(self):
        # A transient Popen failure must not kill the supervisor while
        # the GPU job is still running.
        attempts = {"n": 0}

        class FakeProc:
            pid = 4242

        def flaky_popen(*_a, **_k):
            attempts["n"] += 1
            if attempts["n"] < 3:
                raise OSError("fork failed")
            return FakeProc()

        with unittest.mock.patch.object(subprocess, "Popen", flaky_popen), \
                unittest.mock.patch.object(hpcc.time, "sleep", lambda *a, **k: None):
            proc = hpcc._start_tunnel(["ssh", "tunnel"], lambda: False)
        self.assertIsNotNone(proc)
        self.assertEqual(attempts["n"], 3)

    def test_supervise_tolerates_partial_ready_file(self):
        # A truncated ready file must not kill the supervisor.
        rid = "tegpu-" + ("3" * 24)
        path = self._supervise_rec(rid)
        ready = '{"host": "node01", "port": 8080}'
        patches, calls = self._supervise_patches(
            ['STATE:RUNNING\nSQUEUE_RC:0\n{"host": "node01", "po', f"STATE:RUNNING\nSQUEUE_RC:0\n{ready}"],
            [True],
        )
        for p in patches:
            p.start()
        try:
            self.assertEqual(hpcc._supervise(rid), 0)
        finally:
            for p in patches:
                p.stop()
        self.assertIn("ready_utc", json.loads(path.read_text()))
        self.assertEqual(calls["sbatch"], 0)

    def test_supervise_retries_tunnel_and_registration(self):
        # Tunnel and registration failures retry until a stop, not
        # once-and-done.
        rid = "tegpu-" + ("4" * 24)
        path = self._supervise_rec(rid)
        ready = '{"host": "node01", "port": 8080}'

        class RegCtx:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        reg_calls = {"n": 0}

        def fake_register(_row):
            reg_calls["n"] += 1
            if reg_calls["n"] == 1:
                raise RuntimeError("registry down")
            return RegCtx()

        patches, calls = self._supervise_patches(
            [f"STATE:RUNNING\nSQUEUE_RC:0\n{ready}"], [False, False, True], register_fn=fake_register,
        )
        for p in patches:
            p.start()
        try:
            self.assertEqual(hpcc._supervise(rid), 0)
        finally:
            for p in patches:
                p.stop()
        self.assertEqual(reg_calls["n"], 2)
        self.assertIn("ready_utc", json.loads(path.read_text()))

    def test_sweep_never_cancels_pending_job_in_any_state(self):
        # Even a registration_failed record with an expired clock must
        # not cause a PENDING job to be cancelled.
        cfg = hpcc.load_config()
        rid = "tegpu-" + ("ab" * 12)
        hpcc._atomic_write_json(self.state_path / f"{rid}.json", {
            "id": rid,
            "provider": "hpcc",
            "slurm_job_id": "77702",
            "job_name": "tegpu-hpcc-abababab",
            "tier": "agent",
            "expires": time.time() - 3600,
            "state": "registration_failed",
            "registration_failed": True,
        })

        def fake_runner(_c, cmd, **_kw):
            if "TEGPU_SEC:SINFO" in cmd:
                user_sq = "77702|gpu_part|tegpu-hpcc-abababab|PENDING|0:00|4:00:00|gres/gpu:ada6000:1|16|140G|(Resources)|alice|119985000|15000"
                return subprocess.CompletedProcess(cmd, 0, _bundle(user_sq=user_sq), "")
            if cmd.startswith("scancel "):
                raise AssertionError("sweep must not scancel a PENDING job")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        actions = hpcc.sweep(cfg=cfg, now=time.time() + 7200, runner=fake_runner)
        self.assertEqual(actions, [])

    def test_reusable_launch_counts_submitted_and_drops_dead_supervisor(self):
        cfg = hpcc.load_config()
        self.assertEqual(cfg["max_gpus"], 2)
        # Two submitted launches fill the quota: a press reuses, no submit.
        for tag in ("a", "b"):
            hpcc._atomic_write_json(self.state_path / f"tegpu-{tag * 24}.json", {
                "id": f"tegpu-{tag * 24}",
                "provider": "hpcc",
                "state": "submitted",
                "slurm_job_id": "11111" if tag == "a" else "22222",
            })
        self.assertIsNotNone(hpcc._reusable_launch(cfg))
        # A running record whose supervisor process is dead is stale and
        # must not consume a quota slot.
        hpcc._atomic_write_json(self.state_path / f"tegpu-{'c' * 24}.json", {
            "id": f"tegpu-{'c' * 24}",
            "provider": "hpcc",
            "state": "running",
            "slurm_job_id": "33333",
            "supervisor_pid": 99999999,
        })
        for p in self.state_path.glob("tegpu-*.json"):
            if p.name.startswith("tegpu-b"):
                p.unlink()
        self.assertIsNone(hpcc._reusable_launch(cfg))

    def test_second_gpu_launches_when_quota_has_a_free_slot(self):
        # Quota is 2 (sample cfg). One running launch must not swallow a
        # second press: Launch on GPU2 has to submit a new job.
        cfg = hpcc.load_config()
        self.assertEqual(cfg["max_gpus"], 2)
        hpcc._atomic_write_json(self.state_path / ("tegpu-" + "a" * 24 + ".json"), {
            "id": "tegpu-" + "a" * 24,
            "provider": "hpcc",
            "state": "running",
            "slurm_job_id": "12345678",
            "queued_for_gpu": True,
            "model_id": "qwen4-35b-base",
        })
        calls = {"sbatch": 0}

        def runner(_c, cmd, **_kw):
            if "ARTIFACT_CHECK_DONE" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "ARTIFACT_CHECK_DONE\n", "")
            if str(cmd).startswith("sbatch"):
                calls["sbatch"] += 1
                return subprocess.CompletedProcess(cmd, 0, "33999999\n", "")
            return subprocess.CompletedProcess(cmd, 0, _bundle(), "")

        detached = []

        def fake_detach(rid, job_name):
            detached.append(job_name)
            return "detached"

        with unittest.mock.patch.object(hpcc, "_detach_supervisor", fake_detach):
            out = hpcc.start_instance(cfg, runner=runner)
        self.assertEqual(calls["sbatch"], 1)
        self.assertNotEqual(out["id"], "tegpu-" + "a" * 24)
        self.assertEqual(out["slurm_job_id"], "33999999")
        self.assertEqual(detached, [out["job_name"]])

        # With the quota full (two live launches), a press reuses instead of
        # submitting a third job.
        hpcc._atomic_write_json(self.state_path / f"{out['id']}.json", {
            **json.loads((self.state_path / f"{out['id']}.json").read_text()),
            "state": "running",
        })
        calls["sbatch"] = 0
        with unittest.mock.patch.object(hpcc, "_detach_supervisor", fake_detach):
            again = hpcc.start_instance(cfg, runner=runner)
        self.assertEqual(calls["sbatch"], 0)
        self.assertIn(again["id"], {"tegpu-" + "a" * 24, out["id"]})
        self.assertFalse(again["queued_for_gpu"])

    def test_running_record_never_reports_queued_for_gpu(self):
        pub = hpcc._public_record({
            "id": "tegpu-" + "d" * 24,
            "state": "running",
            "queued_for_gpu": True,
            "message": "Queued until a GPU frees.",
        })
        self.assertFalse(pub["queued_for_gpu"])
        waiting = hpcc._public_record({
            "id": "tegpu-" + "e" * 24,
            "state": "waiting_slurm",
            "queued_for_gpu": True,
        })
        self.assertTrue(waiting["queued_for_gpu"])

    def test_sweep_never_cancels_a_waiting_job(self):
        cfg = hpcc.load_config()
        rid = "tegpu-" + "f" * 24
        hpcc._atomic_write_json(self.state_path / f"{rid}.json", {
            "id": rid,
            "provider": "hpcc",
            "slurm_job_id": "77701",
            "job_name": "tegpu-hpcc-ffffffff",
            "tier": "agent",
            "expires": time.time() - 3600,
            "queue_deadline": time.time() - 3600,
            "state": "waiting_slurm",
        })

        def fake_runner(_c, cmd, **_kw):
            if "TEGPU_SEC:SINFO" in cmd:
                user_sq = "77701|gpu_part|tegpu-hpcc-ffffffff|PENDING|0:00|4:00:00|gres/gpu:ada6000:1|16|140G|(Resources)|alice|119985000|15000"
                return subprocess.CompletedProcess(cmd, 0, _bundle(user_sq=user_sq), "")
            if cmd.startswith("scancel "):
                raise AssertionError("sweep must not scancel a waiting job")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        actions = hpcc.sweep(cfg=cfg, now=time.time() + 7200, runner=fake_runner)
        self.assertEqual(actions, [])
        self.assertEqual(json.loads((self.state_path / f"{rid}.json").read_text())["state"], "waiting_slurm")

    def test_assocgrpgres_yield_confirmed_scancel_and_guard_sweep(self):
        cfg = hpcc.load_config()
        rid = "tegpu-cccccccccccccccccccccccc"
        hpcc._atomic_write_json(self.state_path / f"{rid}.json", {
            "id": rid,
            "provider": "hpcc",
            "slurm_job_id": "55501",
            "job_name": "tegpu-hpcc-cccccccc",
            "tier": "agent",
            "nice": 15000,
            "expires": time.time() + 3600,
            "state": "running",
        })
        cancelled_jobs: list[str] = []
        poll_counts: dict[str, int] = {}

        def fake_runner(_c, cmd, **_kw):
            if "TEGPU_SEC:SINFO" in cmd:
                user_sq = "\n".join([
                    "55501|gpu_part|tegpu-hpcc-cccccccc|RUNNING|0:10:00|4:00:00|gres/gpu:ada6000:1|16|140G|node01|alice|119985000|15000",
                    "55502|gpu_part|other-user-job|RUNNING|1:00:00|4:00:00|gres/gpu:ada6000:1|8|64G|node01|alice|119985000|15000",
                    "55599|gpu_part|p1-run|PENDING|0:00|6:00:00|gres/gpu:ada6000:1|8|96G|(AssocGrpGRES)|alice|120000000|100",
                    "55503|gpu_part|tegpu-hpcc-deadbeef|RUNNING|0:05:00|4:00:00|gres/gpu:ada6000:1|16|140G|node01|alice|119985000|15000",
                ])
                return subprocess.CompletedProcess(cmd, 0, _bundle(user_sq=user_sq), "")
            if cmd.startswith("scancel "):
                jid = cmd.split()[-1].strip("'\"")
                cancelled_jobs.append(jid)
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if cmd.startswith("squeue -h -j "):
                jid = cmd.split()[3].strip("'\"")
                poll_counts[jid] = poll_counts.get(jid, 0) + 1
                return subprocess.CompletedProcess(cmd, 0, "COMPLETING\n" if poll_counts[jid] == 1 else "", "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        actions = guard.sweep_hpcc(runner=fake_runner)
        by_id = {a["id"]: a for a in actions}
        self.assertIn("55501", by_id)
        self.assertEqual(by_id["55501"]["action"], "hpcc_yielded")
        self.assertIn("55503", by_id)
        self.assertEqual(by_id["55503"]["action"], "hpcc_cancelled")
        self.assertEqual(by_id["55503"]["why"], "orphan_no_lease")
        self.assertNotIn("55502", by_id)
        self.assertNotIn("55599", by_id)
        self.assertEqual(set(cancelled_jobs), {"55501", "55503"})
        self.assertGreaterEqual(poll_counts["55501"], 2)

        rec_after = hpcc._read_private_json(self.state_path / f"{rid}.json")
        self.assertEqual(rec_after["state"], "yielded")
        self.assertEqual(rec_after["stop_reason"], "priority_yield")
        self.assertTrue(rec_after["confirmed_off"])

    def test_d181_tier_hierarchy_and_dependency_not_false_yield(self):
        cfg = hpcc.load_config()
        # 1. Dependency pending does NOT trigger false yield
        probe_dep = hpcc.parse_probe_bundle(cfg, _bundle(user_sq="\n".join([
            "55501|gpu_part|tegpu-hpcc-11111111|RUNNING|0:10:00|4:00:00|gres/gpu:ada6000:1|16|140G|node01|alice|119985000|15000",
            "55588|gpu_part|p1-after|PENDING|0:00|6:00:00|gres/gpu:ada6000:1|8|96G|(Dependency)|alice|120000000|0",
        ])))
        self.assertFalse(hpcc.evaluate_yield(cfg, probe_dep)["should_yield"])

        # 2. Priority #1 (nice=100) NEVER yields to peer Priority #1 (nice=0) or Priority #2 (nice=500)
        probe_p1 = hpcc.parse_probe_bundle(cfg, _bundle(user_sq="\n".join([
            "55510|gpu_part|tegpu-hpcc-22222222|RUNNING|0:10:00|4:00:00|gres/gpu:ada6000:1|16|140G|node01|alice|119999900|100",
            "55511|gpu_part|p1-peer|PENDING|0:00|6:00:00|gres/gpu:ada6000:1|8|96G|(AssocGrpGRES)|alice|120000000|0",
            "55512|gpu_part|p2-wait|PENDING|0:00|6:00:00|gres/gpu:ada6000:1|8|96G|(AssocGrpGRES)|alice|119999500|500",
        ])))
        self.assertFalse(hpcc.evaluate_yield(cfg, probe_p1)["should_yield"])

        # 3. Priority #2 at boundary nice=500 yields to Priority #1 (nice=100) on AssocGrpGRES (proves nice=500 is NOT rank 1!)
        probe_p2_500 = hpcc.parse_probe_bundle(cfg, _bundle(user_sq="\n".join([
            "55520|gpu_part|tegpu-hpcc-33333333|RUNNING|0:10:00|4:00:00|gres/gpu:ada6000:1|16|140G|node01|alice|119999500|500",
            "55521|gpu_part|p1-job|PENDING|0:00|6:00:00|gres/gpu:ada6000:1|8|96G|(AssocGrpGRES)|alice|119999900|100",
        ])))
        yld_p2 = hpcc.evaluate_yield(cfg, probe_p2_500)
        self.assertTrue(yld_p2["should_yield"])
        self.assertEqual(yld_p2["victims"][0]["job_id"], "55520")

        # 4. Priority #2 (nice=1000) does NOT yield to peer Priority #2 (nice=500)
        probe_p2_peer = hpcc.parse_probe_bundle(cfg, _bundle(user_sq="\n".join([
            "55530|gpu_part|tegpu-hpcc-44444444|RUNNING|0:10:00|4:00:00|gres/gpu:ada6000:1|16|140G|node01|alice|119999000|1000",
            "55531|gpu_part|p2-peer|PENDING|0:00|6:00:00|gres/gpu:ada6000:1|8|96G|(AssocGrpGRES)|alice|119999500|500",
        ])))
        self.assertFalse(hpcc.evaluate_yield(cfg, probe_p2_peer)["should_yield"])


    def test_thin_client_controller_ssh_forwarding_and_sweep_noop(self):
        ctrl_cfg = self.tmp / "hpcc-client.json"
        ctrl_cfg.write_text(json.dumps({
            "version": 1,
            "cluster_name": "test-cluster",
            "controller_ssh": "controller-box",
            "controller_bin": "/opt/bin/instance-manager",
        }), encoding="utf-8")
        os.chmod(ctrl_cfg, 0o600)
        os.environ["TEGPU_HPCC_CONFIG"] = str(ctrl_cfg)

        cfg = hpcc.load_config()
        self.assertTrue(cfg["remote_controller"])
        self.assertEqual(cfg["controller_ssh"], "controller-box")
        self.assertEqual(hpcc.sweep(), [])
        self.assertEqual(managed._hpcc_snapshot_summary(), {"configured": True, "cluster": "test-cluster"})

        seen: list[list[str]] = []
        rc = hpcc._forward_to_controller(cfg, ["status", "--json"], runner=lambda cmd: (seen.append(cmd) or 0))
        self.assertEqual(rc, 0)
        self.assertEqual(len(seen), 1)
        self.assertIn("controller-box", seen[0])
        self.assertEqual(seen[0][-1], "/opt/bin/instance-manager hpcc status --json")

        # Invalid controller_ssh rejected
        ctrl_cfg.write_text(json.dumps({"controller_ssh": "bad host;rm -rf /"}), encoding="utf-8")
        os.chmod(ctrl_cfg, 0o600)
        with self.assertRaises(hpcc.HpccError):
            hpcc.load_config()

    def test_snapshot_includes_hpcc_configured_summary(self):
        snap = managed._hpcc_snapshot_summary()
        self.assertEqual(snap, {"configured": True, "cluster": "test-cluster"})
        os.environ["TEGPU_HPCC_CONFIG"] = str(self.tmp / "nonexistent.json")
        self.assertEqual(managed._hpcc_snapshot_summary(), {"configured": False, "cluster": None})
        self.assertEqual(guard.sweep_hpcc(force=True), [])

    def test_public_files_structural_privacy_and_generic_slurm_checks(self):
        # Structural privacy checks without embedding personal identifiers in public test source
        abs_home_rx = re.compile(r"(?:/home/[a-z0-9_-]+/|/Users/[A-Za-z0-9_-]+/)")
        cgnat_ip_rx = re.compile(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b")
        rfc1918_ip_rx = re.compile(r"\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b")
        targets = [
            ROOT / "cli" / "tegpu_hpcc.py",
            ROOT / "cli" / "tegpu_managed.py",
            ROOT / "cli" / "tegpu_guard.py",
            ROOT / "cli" / "tegpu_presets.py",
            ROOT / "cli" / "tegpu_rent.py",
            ROOT / "cli" / "tegpu_picker.py",
            ROOT / "cli" / 
            ROOT / "cli" / "te-instance-manager",
            presets.physics_catalog_path(),
            Path(__file__).resolve(),
        ]
        for path in targets:
            txt = path.read_text(encoding="utf-8")
            self.assertIsNone(abs_home_rx.search(txt), f"Hardcoded user home path in {path}")
            self.assertIsNone(cgnat_ip_rx.search(txt), f"Hardcoded CGNAT/overlay IP in {path}")
            self.assertIsNone(rfc1918_ip_rx.search(txt), f"Hardcoded RFC1918 IP in {path}")

        # Verify tegpu_hpcc.py never hardcodes SLURM account/partition/node literals or wildcard host binds
        hpcc_txt = (ROOT / "cli" / "tegpu_hpcc.py").read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"#SBATCH --(?:account|partition|gres)=[^{]", hpcc_txt))
        self.assertNotIn("0.0.0.0", hpcc_txt)



class TestRamKvCacheFinetuneControl(unittest.TestCase):
    def test_presets_ram_kv_cache_auto_off_explicit_and_host_ram_oom(self):
        # Auto default on 31 GiB card: 4.0 GiB (min(4.0, 20% of RAM))
        ev_auto = presets.evaluate_config("desktop", "qwen4-35b-base", {"slots": 2, "ctx": 131072, "kv_pool": 786432})
        self.assertEqual(ev_auto["settings"]["ram_kv_cache_gib"], "auto")
        self.assertAlmostEqual(ev_auto["memory"]["cache_ram_gib"], 4.0, places=2)
        self.assertEqual(ev_auto["memory"]["ram_kv_cache_mib"], 4096)

        # Auto honors smaller host RAM cap (e.g. 12 GiB host -> 20% = 2.4 GiB < 4.0)
        ev_small = presets.evaluate_config(None, "qwen4-35b-base", {"slots": 4, "ctx": 65536, "kv_pool": 262144}, vram_gb=24, ram_gb=12)
        self.assertLessEqual(ev_small["memory"]["cache_ram_gib"], 2.4)

        # Explicit 0 GiB (Off) disables host RAM KV cache and saves 4.0 GiB host RAM
        ev_off = presets.evaluate_config("desktop", "qwen4-35b-base", {"slots": 2, "ctx": 131072, "kv_pool": 786432, "ram_kv_cache_gib": 0})
        self.assertEqual(ev_off["settings"]["ram_kv_cache_gib"], 0)
        self.assertEqual(ev_off["memory"]["cache_ram_gib"], 0.0)
        self.assertEqual(ev_off["memory"]["ram_kv_cache_mib"], 0)
        self.assertAlmostEqual(ev_auto["memory"]["ram_gib"] - ev_off["memory"]["ram_gib"], 4.0, delta=0.11)

        # Explicit 12 GiB increases host RAM monotonically and sets exact MiB
        ev_12 = presets.evaluate_config("desktop", "qwen4-35b-base", {"slots": 2, "ctx": 131072, "kv_pool": 786432, "ram_kv_cache_gib": 12})
        self.assertEqual(ev_12["settings"]["ram_kv_cache_gib"], 12)
        self.assertAlmostEqual(ev_12["memory"]["cache_ram_gib"], 12.0, places=2)
        self.assertEqual(ev_12["memory"]["ram_kv_cache_mib"], 12288)
        self.assertGreater(ev_12["memory"]["ram_gib"], ev_auto["memory"]["ram_gib"])

        # Oversized explicit 32 GiB on 31 GiB host triggers honest HOST_RAM_OOM danger
        ev_oom = presets.evaluate_config("desktop", "qwen4-35b-base", {"slots": 2, "ctx": 131072, "kv_pool": 786432, "ram_kv_cache_gib": 32})
        self.assertEqual(ev_oom["fit_level"], "danger")
        self.assertIn("HOST_RAM_OOM", [w.get("code") for w in ev_oom.get("warnings", [])])

    def test_rent_picker_managed_hpcc_ram_kv_cache_wiring(self):
        import argparse
        import tegpu_picker as picker
        import tegpu_rent as rental

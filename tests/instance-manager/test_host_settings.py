"""Offline rental host tests. No model downloads, Docker, sockets or paid operations."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
from contextlib import redirect_stdout
import base64
import copy
import gzip
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from cli import tegpu_host as host, tegpu_rent as rental


def personal():
    digest = "a" * 64
    return dict(tag="personal-" + digest + ":latest", sha256=digest, bytes=24,
                image=rental.IMAGE, upload=True, personal=True)


def docker_vars(args):
    return dict(args[index + 1].split("=", 1) for index, arg in enumerate(args) if arg == "-e")


def option(args, key):
    return args[args.index(key) + 1]


class HostSettings(unittest.TestCase):
    def setUp(self):
        self.catalog = [rental.runtime_spec(tag) for tag in rental.MODELS]
        self.native = rental.runtime_spec(rental.NANBEIGE)
        self.glm_nvfp4 = rental.runtime_spec(rental.GLM53_NVFP4)
        self.llamacpp = [s for s in self.catalog if s.get("runner") == "llamacpp"]
        self.gguf = [s for s in self.catalog if "revision" not in s]
        self.gguf.extend([rental.runtime_spec(rental.MODELS[0], upload=True), personal()])
        self.request = dict(slots=41, instance_slots=3, context=19743, output_limit=867,
                            timeout=127, idle_timeout=9)

    def test_gguf_catalog_pinned_upload_and_personal_use_exact_request_settings(self):
        for original in self.gguf:
            with self.subTest(tag=original["tag"], upload=original["upload"]):
                spec = dict(original, settings=self.request)
                before = copy.deepcopy(spec)
                args = host.command(spec)
                env = docker_vars(args)
                self.assertEqual(env["OLLAMA_NUM_PARALLEL"], "41")
                self.assertEqual(env["OLLAMA_CONTEXT_LENGTH"], "19743")
                self.assertEqual(env["OLLAMA_HOST"], "127.0.0.1:11434")
                self.assertEqual(args[-1], spec["image"])
                self.assertEqual(env["OLLAMA_MODELS"], "/models" if original.get("personal") else "/weights")
                mounts = [arg for arg in args if arg.startswith("type=bind,")]
                self.assertTrue(all(arg.endswith(",readonly") for arg in mounts))
                self.assertEqual(len(mounts), 2 if original.get("personal") else 1)
                self.assertEqual(before, spec)

    def test_native_runner_sets_sequences_and_context_without_changing_parser(self):
        args = host.command(dict(self.native, settings=self.request))
        self.assertEqual(option(args, "--max-num-seqs"), "41")
        self.assertEqual(option(args, "--max-model-len"), "19743")
        self.assertEqual(option(args, "--host"), "127.0.0.1")
        self.assertEqual(option(args, "--load-format"), "safetensors")
        self.assertEqual(option(args, "--tool-call-parser"), "qwen3_coder")
        self.assertEqual(option(args, "--reasoning-parser"), "qwen3")
        self.assertNotIn("--override-generation-config", args)

        glm_args = host.command(dict(self.glm_nvfp4, settings=self.request))
        self.assertEqual(option(glm_args, "--max-num-seqs"), "41")
        self.assertEqual(option(glm_args, "--max-model-len"), "19743")
        self.assertEqual(option(glm_args, "--kv-cache-dtype"), "fp8")
        self.assertEqual(option(glm_args, "--tool-call-parser"), "glm47")
        self.assertEqual(option(glm_args, "--reasoning-parser"), "glm47")
        with self.assertRaises(ValueError):
            host.command(dict(self.native, parser="--trust-remote-code"))

    def test_llamacpp_runner_sets_parallel_context_and_lazy_engram_mode(self):
        self.assertEqual(len(self.llamacpp), 5)
        for spec in self.llamacpp:
            args = host.command(dict(spec, settings=self.request))
            self.assertEqual(option(args, "-np"), "41")
            self.assertEqual(option(args, "-c"), "19743")
            self.assertEqual(option(args, "--host"), "127.0.0.1")
            self.assertEqual(option(args, "--port"), "11434")
            self.assertEqual(option(args, "--alias"), spec["tag"])
            self.assertEqual(option(args, "-m"), "/weights/" + spec["entry"])
            self.assertEqual(option(args, "-ngl"), "all")
            self.assertEqual(option(args, "-fa"), "on")
            if spec.get("lazy_engram"):
                self.assertEqual(option(args, "--load-mode"), "mmap")
                self.assertEqual(option(args, "--lazy-mode"), "on")
                self.assertEqual(option(args, "-ot"), "per_layer_token_embd.weight=CPU")
            else:
                self.assertEqual(option(args, "--lazy-mode"), "auto")
            self.assertIn("--jinja", args)
            self.assertIn("--kv-unified", args)
            self.assertNotIn("--no-mmap", args)
            default_args = host.command(spec)
            self.assertEqual(option(default_args, "-np"), "1")
            self.assertEqual(option(default_args, "-c"), "65536")

    def test_llamacpp_server_ready_requires_http_200_health(self):
        spec = self.llamacpp[0]
        class Resp:
            def __init__(self, status):
                self.status = status
            def read(self, n):
                return b"{}"
        with patch.object(host.http.client, "HTTPConnection") as conn:
            conn.return_value.getresponse.return_value = Resp(503)
            self.assertFalse(host.server_ready(spec))
            conn.return_value.getresponse.return_value = Resp(200)
            self.assertTrue(host.server_ready(spec))

    def test_legacy_settings_omissions_and_independent_values(self):
        for spec in self.gguf + [self.native]:
            command = host.command(spec)
            self.assertEqual(command, host.command(dict(spec, settings={})))
            unrelated = dict(instance_slots=90, output_limit=734, timeout=0, idle_timeout=0)
            self.assertEqual(command, host.command(dict(spec, settings=unrelated)))
            slots = host.command(dict(spec, settings={"slots": 7}))
            context = host.command(dict(spec, settings={"context": 6000}))
            if "revision" in spec:
                self.assertEqual(option(command, "--max-model-len"), "65536")
                self.assertEqual(option(command, "--max-num-seqs"), "1")
                self.assertEqual(option(slots, "--max-model-len"), "65536")
                self.assertEqual(option(context, "--max-num-seqs"), "1")
            else:
                self.assertNotIn("OLLAMA_NUM_PARALLEL", docker_vars(command))
                self.assertNotIn("OLLAMA_CONTEXT_LENGTH", docker_vars(command))
                self.assertNotIn("OLLAMA_CONTEXT_LENGTH", docker_vars(slots))
                self.assertNotIn("OLLAMA_NUM_PARALLEL", docker_vars(context))

    def test_no_arbitrary_container_flags_or_outbound_network_changes(self):
        extra = {"environment": {"OLLAMA_NO_CLOUD": "1"}, "args": ["--publish", "80:80"],
                 "network": "none", "image": "unreviewed", "max_tokens": 1}
        for original in self.gguf + [self.native]:
            args = host.command(dict(original, settings={**self.request, **extra}))
            self.assertEqual(args, host.command(dict(original, settings={"slots": 41, "context": 19743})))
            self.assertEqual([a for a in args if a.startswith("--network")], ["--network=bridge"])
            self.assertIn("--cap-drop=ALL", args)
            self.assertIn("--security-opt=no-new-privileges", args)
            self.assertFalse(any(a in ("-p", "-P", "--trust-remote-code") or a.startswith("--publish") for a in args))
            self.assertTrue({"HF_HUB_OFFLINE", "OLLAMA_NO_CLOUD"}.isdisjoint(docker_vars(args)))

    def test_invalid_host_values_fail_before_preparation_or_runtime(self):
        for original in self.gguf + [self.native]:
            for field in ("slots", "context"):
                for invalid in (0, -1, True, False, 1.5, "3", " --publish ", 2**63, [], None):
                    with self.subTest(field=field, value=invalid), self.assertRaisesRegex(ValueError, field):
                        host.command(dict(original, settings={field: invalid}))
            for invalid in (None, [], "untrusted"):
                with self.assertRaises(ValueError):
                    host.command(dict(original, settings=invalid))
        with patch.object(host, "prepare_native") as prepare, patch.object(host, "prepare_ollama") as download, \
                patch.object(host.subprocess, "check_output") as run, redirect_stdout(io.StringIO()):
            for original in [self.native, self.gguf[0]]:
                state = {}
                host.start(dict(original, settings={"slots": False}), state)
                self.assertEqual(state["stage"], "failed")
            prepare.assert_not_called()
            download.assert_not_called()
            run.assert_not_called()

    def test_invalid_upload_settings_report_failure_before_receiving_a_blob(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(host, "ROOT", Path(folder)), \
                patch.object(host.http.server, "HTTPServer") as server, \
                patch.object(host.threading, "Thread") as worker, redirect_stdout(io.StringIO()):
            setup = server.return_value.__enter__.return_value
            setup.handle_request.side_effect = StopIteration()
            with self.assertRaises(StopIteration):
                host.main(dict(personal(), settings={"context": 0}))
            self.assertEqual(setup.state["stage"], "failed")
            worker.assert_not_called()
            self.assertEqual(list(Path(folder).iterdir()), [])

    def test_vm_payload_carries_the_host_and_exact_spec_to_the_same_runtime(self):
        for spec in self.catalog + [personal()]:
            release = dict(spec, settings=self.request)
            payload = json.loads(rental.vm_config("fixture", 9999999999, release).split("\n", 1)[1])
            files = {Path(item["path"]).name: gzip.decompress(base64.b64decode(item["content"]))
                     for item in payload["write_files"]}
            self.assertEqual(files["host.py"], Path(host.__file__).read_bytes())
            actual = json.loads(files["release.json"])
            self.assertEqual(actual["settings"], self.request)
            self.assertEqual(host.command(actual), host.command(release))

    def test_kv_type_and_engram_flags_across_llamacpp_vllm_and_ollama(self):
        # 1. llama.cpp symmetric & asymmetric KV precision + Engram placement + hybrid MoE offload.
        spec = self.llamacpp[0]
        q8_args = host.command(dict(spec, settings={"slots": 4, "context": 131072, "kv_type": "q8_0"}))
        self.assertEqual(option(q8_args, "-ctk"), "q8_0")
        self.assertEqual(option(q8_args, "-ctv"), "q8_0")
        self.assertEqual(option(q8_args, "--load-mode"), "mmap")
        self.assertEqual(option(q8_args, "--lazy-mode"), "on")
        self.assertEqual(option(q8_args, "-ot"), "per_layer_token_embd.weight=CPU")

        hybrid_args = host.command(dict(
            rental.runtime_spec(rental.DS41_IQ1_M),
            settings={"slots": 2, "context": 131072, "kv_type": "f8_e4m3", "n_cpu_moe": 19, "moe_cache_mib": 4096},
        ))
        self.assertEqual(option(hybrid_args, "-ncmoe"), "19")
        self.assertEqual(option(hybrid_args, "--moe-cache-mib"), "4096")
        self.assertEqual(option(hybrid_args, "--lazy-mode"), "on")

        # vm_config automatically emits -ncmoe + --moe-cache-mib on 80-96 GB GPUs and omits them on B200.
        raw_96 = rental.init_vm("fixture", 9999999999, rental.DS41_IQ1_M, settings=rental.preset_settings("standard"), vram=96)
        rel_96 = json.loads(gzip.decompress(base64.b64decode(json.loads(raw_96.split("\n", 1)[1])["write_files"][1]["content"])))
        self.assertGreater(rel_96["settings"]["n_cpu_moe"], 0)
        self.assertGreater(rel_96["settings"]["moe_cache_mib"], 0)
        cmd_96 = host.command(rel_96)
        self.assertIn("-ncmoe", cmd_96)
        self.assertIn("--moe-cache-mib", cmd_96)

        raw_180 = rental.init_vm("fixture", 9999999999, rental.DS41_IQ2, settings=rental.preset_settings("standard"), vram=180)
        rel_180 = json.loads(gzip.decompress(base64.b64decode(json.loads(raw_180.split("\n", 1)[1])["write_files"][1]["content"])))
        self.assertNotIn("n_cpu_moe", rel_180["settings"])

        asym_args = host.command(dict(spec, settings={"slots": 2, "context": 524288, "kv_type": "q8_0/q4_0", "engram": "gpu"}))
        self.assertEqual(option(asym_args, "-ctk"), "q8_0")
        self.assertEqual(option(asym_args, "-ctv"), "q4_0")
        self.assertIn("--no-mmap", asym_args)
        self.assertNotIn("--lazy-mode", asym_args)

        # 2. vLLM KV cache dtype override without duplicating --kv-cache-dtype.
        nb_fp8 = host.command(dict(self.native, settings={"slots": 4, "context": 65536, "kv_type": "f8_e4m3"}))
        self.assertEqual(nb_fp8.count("--kv-cache-dtype"), 1)
        self.assertEqual(option(nb_fp8, "--kv-cache-dtype"), "fp8")

        glm_f16 = host.command(dict(self.glm_nvfp4, settings={"slots": 2, "context": 65536, "kv_type": "f16"}))
        self.assertEqual(glm_f16.count("--kv-cache-dtype"), 1)
        self.assertEqual(option(glm_f16, "--kv-cache-dtype"), "auto")

        # 3. Ollama KV cache quantization env vars.
        ol_spec = self.gguf[0]
        ol_q4 = host.command(dict(ol_spec, settings={"slots": 4, "context": 131072, "kv_type": "q4_0"}))
        ol_env = docker_vars(ol_q4)
        self.assertEqual(ol_env["OLLAMA_FLASH_ATTENTION"], "1")
        self.assertEqual(ol_env["OLLAMA_KV_CACHE_TYPE"], "q4_0")
        ol_auto = docker_vars(host.command(dict(ol_spec, settings={"slots": 4, "context": 131072, "kv_type": "auto"})))
        self.assertNotIn("OLLAMA_KV_CACHE_TYPE", ol_auto)

        # 4. Invalid kv_type / engram fail closed before preparation.
        for bad_kv in ("int2", "--privileged", 123, True, None, []):
            with self.assertRaisesRegex(ValueError, "kv_type"):
                host.command(dict(spec, settings={"slots": 1, "context": 32768, "kv_type": bad_kv}))
        for bad_eng in ("disk", "--network=host", 1, False, None):
            with self.assertRaisesRegex(ValueError, "engram"):
                host.command(dict(spec, settings={"slots": 1, "context": 32768, "engram": bad_eng}))
        for bad_ncmoe in (-1, 65, True, "12", 1.5, None):
            with self.assertRaisesRegex(ValueError, "n_cpu_moe"):
                host.command(dict(spec, settings={"slots": 1, "context": 32768, "n_cpu_moe": bad_ncmoe}))
        for bad_cache in (-1, 65537, False, "4096", 2.5, None):
            with self.assertRaisesRegex(ValueError, "moe_cache_mib"):
                host.command(dict(spec, settings={"slots": 1, "context": 32768, "moe_cache_mib": bad_cache}))


if __name__ == "__main__":
    unittest.main()

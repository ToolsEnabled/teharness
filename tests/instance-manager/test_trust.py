"""Offline tests for the model approval boundary. Never load real model weights."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import base64
import gzip
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str((Path(__file__).resolve().parents[2] / "instance-manager")))
from cli import tegpu_host as host, tegpu_rent as rental, tegpu_nebius as cloud


class Response(io.BytesIO):
    status = 200
    url = "https://registry.ollama.ai/fixture"


class ModelChecks(unittest.TestCase):
    def test_order_and_coverage(self):
        self.assertEqual(rental.MODELS, (
            "qwen4:35b-a3b",
            "qwen3.8-flash-next:125b-a6b-q4_K_M",
            "qwen3.8:27b",
            "Nanbeige/Nanbeige4.3-33B",
            "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ3_XXS",
            "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ2_XXS",
            "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_M",
            "unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_S",
            "nvidia/GLM-5.3-Flash-NVFP4",
            "unsloth/GLM-5.3-Flash-GGUF:UD-IQ4_XS",
        ))
        self.assertEqual(
            set(rental.PINS),
            set(rental.MODELS) - set(rental.NATIVE_RELEASES) - set(rental.GGUF_RELEASES),
        )
        for bad in ["qwen4:latest", "hf.co/other/variant:Q4_K_M", *cloud.TRIAL_MODELS]:
            with self.assertRaises(ValueError):
                rental.runtime_spec(bad)
        for no_upload in (*rental.NATIVE_RELEASES, *rental.GGUF_RELEASES):
            with self.assertRaises(ValueError):
                rental.runtime_spec(no_upload, True)

    def test_outbound_network_with_private_inference_api(self):
        for tag in rental.MODELS:
            config = json.loads(rental.init_vm("public", 9999999999, tag).split("\n", 1)[1])
            source, data = [gzip.decompress(base64.b64decode(item["content"]))
                            for item in config["write_files"]]
            self.assertEqual(source.decode(), rental.HOST_SOURCE)
            spec = json.loads(data)
            self.assertEqual(spec["tag"], tag)
            self.assertRegex(spec["image"], "@sha256:[a-f0-9]{64}$")
            args = host.command(spec)
            for key in ("--network=bridge", "--cap-drop=ALL", "--security-opt=no-new-privileges"):
                self.assertIn(key, args)
            self.assertIn("dst=/weights,readonly", " ".join(args))
            self.assertNotIn("--trust-remote-code", args)
            self.assertFalse(any(arg in ("-p", "-P") or arg.startswith("--publish") for arg in args))
            self.assertEqual([arg for arg in args if arg.startswith("--network")], ["--network=bridge"])
            self.assertFalse(any(arg.startswith(("HF_HUB_OFFLINE=", "OLLAMA_NO_CLOUD=")) for arg in args))
            if tag == rental.NANBEIGE:
                self.assertEqual(args[args.index("--host") + 1], "127.0.0.1")
                self.assertIn("qwen3_coder", args)
                self.assertIn("safetensors", args)
            elif tag == rental.GLM53_NVFP4:
                self.assertEqual(args[args.index("--host") + 1], "127.0.0.1")
                self.assertEqual(args[args.index("--tool-call-parser") + 1], "glm47")
                self.assertEqual(args[args.index("--reasoning-parser") + 1], "glm47")
                self.assertEqual(args[args.index("--kv-cache-dtype") + 1], "fp8")
                self.assertIn("safetensors", args)
            elif tag in rental.GGUF_RELEASES:
                self.assertEqual(args[args.index("--host") + 1], "127.0.0.1")
                self.assertEqual(args[args.index("--port") + 1], "11434")
                self.assertEqual(args[args.index("--alias") + 1], tag)
                if spec.get("lazy_engram"):
                    self.assertEqual(args[args.index("--load-mode") + 1], "mmap")
                    self.assertEqual(args[args.index("--lazy-mode") + 1], "on")
                    self.assertEqual(args[args.index("-ot") + 1], "per_layer_token_embd.weight=CPU")
                else:
                    self.assertEqual(args[args.index("--lazy-mode") + 1], "auto")
                self.assertIn("--jinja", args)
                self.assertIn("--kv-unified", args)
                self.assertNotIn("--no-mmap", args)
            else:
                self.assertIn("OLLAMA_HOST=127.0.0.1:11434", args)

    def test_safetensor_index_is_included_and_no_executable_files(self):
        for tag in rental.NATIVE_RELEASES:
            spec = rental.runtime_spec(tag)
            with patch.object(host, "download") as fetch:
                host.prepare_native(spec)
                names = {call.args[1].name for call in fetch.call_args_list}
                self.assertEqual(names, set(spec["files"]))
                self.assertIn("model.safetensors.index.json", names)
                self.assertTrue(all(c.args[0].startswith(host.HUB + tag + "/resolve/" +
                                                         spec["revision"] + "/")
                                    for c in fetch.call_args_list))
                for bad in ["../tokenizer.json", "weights.bin", "loader.py", "subdir/model.json"]:
                    with self.assertRaises(ValueError):
                        host.prepare_native(dict(spec, files={bad: ("0" * 64, 4)}))

    def test_gguf_hf_releases_verify_paths_and_reject_traversal(self):
        for tag in rental.GGUF_RELEASES:
            spec = rental.runtime_spec(tag)
            with patch.object(host, "download") as fetch:
                host.prepare_gguf(spec)
                names = {call.args[1].name for call in fetch.call_args_list}
                self.assertEqual(names, set(spec["files"]))
                self.assertIn(spec["entry"], names)
                prefix = host.HUB + spec["repo"] + "/resolve/" + spec["revision"] + "/" + spec["subdir"] + "/"
                self.assertTrue(all(c.args[0].startswith(prefix) for c in fetch.call_args_list))
            for bad in ["../evil.gguf", "sub/a.gguf", "loader.py", "model..gguf"]:
                with self.assertRaises(ValueError):
                    host.prepare_gguf(dict(spec, files={bad: ("0" * 64, 4)}))
            with self.assertRaises(ValueError):
                host.prepare_gguf(dict(spec, subdir="../bad"))
            with self.assertRaises(ValueError):
                host.command(dict(spec, entry="../evil.gguf"))

    def test_vram_and_disk_requirements_for_b200_and_b300_models(self):
        self.assertEqual(rental.disk_size(rental.GLM53_IQ4), 224)
        self.assertEqual(rental.disk_size(rental.DS41_IQ1_S), 288)
        self.assertEqual(rental.disk_size(rental.DS41_IQ1_M), 288)
        self.assertEqual(rental.disk_size(rental.GLM53_NVFP4), 288)
        self.assertEqual(rental.disk_size(rental.DS41_IQ2), 352)
        self.assertEqual(rental.disk_size(rental.DS41_IQ3), 448)
        for ds in (rental.DS41_IQ1_S, rental.DS41_IQ1_M, rental.DS41_IQ2):
            self.assertTrue(rental.model_issue(ds, 48))
            self.assertEqual(rental.model_issue(ds, 80), "")
            self.assertEqual(rental.model_issue(ds, 96), "")
            self.assertEqual(rental.model_issue(ds, 141), "")
            self.assertEqual(rental.model_issue(ds, 180), "")
        self.assertTrue(rental.model_issue(rental.GLM53_IQ4, 141))
        self.assertEqual(rental.model_issue(rental.GLM53_IQ4, 180), "")
        self.assertTrue(rental.model_issue(rental.GLM53_NVFP4, 180))
        self.assertEqual(rental.model_issue(rental.GLM53_NVFP4, 270), "")
        self.assertTrue(rental.model_issue(rental.DS41_IQ3, 180))
        self.assertEqual(rental.model_issue(rental.DS41_IQ3, 270), "")

    def test_manifest_changed_before_any_weight_load(self):
        spec = rental.runtime_spec(rental.MODELS[0])
        state = {}
        with patch.object(host.urllib.request, "urlopen", return_value=Response(b"{}")), \
                patch.object(host.subprocess, "check_output") as run:
            host.start(spec, state)
            self.assertEqual(state["stage"], "failed")
            run.assert_not_called()

    def test_same_length_mutation_cannot_replace_verified_file(self):
        good = b"approved-blob"
        digest = hashlib.sha256(good).hexdigest()
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "part.safetensors"
            for content in [good, b"!" + good[1:]]:
                with patch.object(host.urllib.request, "urlopen", return_value=Response(content)):
                    if content == good:
                        host.download(Response.url, target, len(good), digest)
                    else:
                        with self.assertRaises(ValueError):
                            host.download(Response.url, target, len(good), digest)
                self.assertEqual(target.read_bytes(), good)

    def test_trickling_download_reconnects_and_checks_range(self):
        for header in ("bytes 2-3/4", "bytes 1-2/4"):
            first = Response(b"ab")
            # A second read on this socket would keep the rental waiting.
            first.read1 = unittest.mock.Mock(side_effect=[b"ab", AssertionError("slow stream reused")])
            last = Response(b"cd")
            last.status = 206
            last.headers = {"Content-Range": header}
            with tempfile.TemporaryDirectory() as temp, patch.object(host.time, "sleep"), \
                    patch.object(host.time, "monotonic", side_effect=[0, 11, 12, 13]), \
                    patch.object(host.urllib.request, "urlopen", side_effect=[first, last]) as fetch:
                target = Path(temp) / "data"
                args = (Response.url, target, 4, hashlib.sha256(b"abcd").hexdigest())
                if header.startswith("bytes 2"):
                    host.download(*args)
                    self.assertEqual(target.read_bytes(), b"abcd")
                else:
                    with self.assertRaises(ValueError):
                        host.download(*args)
                    self.assertFalse(target.exists())
                self.assertEqual(fetch.call_args.args[0].get_header("Range"), "bytes=2-")

    def test_partial_transfer_verifies_combined_digest(self):
        first = Response(b"ab")
        last = Response(b"cd")
        last.status = 206
        last.headers = {"Content-Range": "bytes 2-3/4"}
        with tempfile.TemporaryDirectory() as temp, patch.object(host.time, "sleep"), \
                patch.object(host.urllib.request, "urlopen", side_effect=[first, last]) as fetch:
            target = Path(temp) / "data"
            host.download(Response.url, target, 4, hashlib.sha256(b"abcd").hexdigest())
            self.assertEqual(fetch.call_args.args[0].get_header("Range"), "bytes=2-")
            self.assertEqual(target.read_bytes(), b"abcd")

    def test_probe_rejects_unexpected_arguments_and_extra_tools(self):
        good = dict(type="function", function=dict(name="read_project", arguments='{"folder":"demo"}'))
        bad = dict(type="function", function=dict(name="read_project", arguments='{"folder":"other"}'))
        for calls in [[], [good, bad], [bad], [{}]]:
            reply = dict(choices=[dict(message=dict(tool_calls=calls))])
            with patch.object(rental, "call", return_value=reply) as send:
                with self.assertRaisesRegex(ValueError, "tool-call"):
                    rental.check_tools(1, rental.NANBEIGE)
                send.assert_called_once()

    def test_solo_does_not_inherit_provider_secrets(self):
        private = {"NEBIUS_IAM_TOKEN", "AWS_SECRET_ACCESS_KEY", "SSH_AUTH_SOCK",
                   "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
                   "GITHUB_TOKEN", "EXAMPLE_PASSWORD", "CUSTOM_BASE_URL",
                   "TESOLO_WINDOW_PID", "HERMES_WINDOW_TOKEN", "TESOLO_ALLOCATION_ID"}
        network = {"HTTPS_PROXY": "http://proxy.example:8080", "NO_PROXY": "127.0.0.1,localhost",
                   "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt"}
        with tempfile.TemporaryDirectory() as temp, patch.object(cloud, "STATE", Path(temp)), \
                patch.dict(cloud.os.environ, {**dict.fromkeys(private, "placeholder"), **network}, clear=True), \
                patch.object(cloud, "solo_binary", return_value="tesolo-native"), \
                patch.object(cloud.subprocess, "Popen") as run:
            cloud.solo("http://127.0.0.1:5555/v1", rental.MODELS[0])
            env = run.call_args.kwargs["env"]
            self.assertNotIn("placeholder", env.values())
            self.assertNotIn("CUSTOM_BASE_URL", env)
            self.assertEqual({k: env.get(k) for k in network}, network)
            self.assertEqual(run.call_args.args[0],["tesolo-native","--endpoint",
                             "http://127.0.0.1:5555/v1","--model",rental.MODELS[0]])


if __name__ == "__main__":
    unittest.main()

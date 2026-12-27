"""Comprehensive mocked test suite for native cross-platform local GPU runner (`tegpu_local_runner.py`),
`im_picker.py` native local wiring, `tegpu_managed.py local` CLI, and `te-instance-manager local` dispatch.

100% hermetic: no real external GPU binaries, SSH, systemd, or internet calls run.
"""
from __future__ import annotations

import ast
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

_TESTS_DIR = Path(__file__).resolve().parent
_REPO_ROOT = _TESTS_DIR.parents[1]
_IM_ROOT = _REPO_ROOT / "instance-manager"
_CLI_DIR = _IM_ROOT / "cli"
for _p in (str(_IM_ROOT), str(_CLI_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import im_picker  # noqa: E402
import tegpu_local_runner as runner  # noqa: E402
import tegpu_managed as managed  # noqa: E402

POSIX_ONLY_MODULES = frozenset({"fcntl", "termios", "tty", "pwd", "grp", "pty", "resource", "syslog"})


def _unguarded_posix_findings(path: Path) -> list[str]:
    source = path.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(path))
    findings: list[str] = []

    def walk(node: ast.AST, in_try_import: bool = False, in_platform_guard: bool = False) -> None:
        if isinstance(node, ast.Try):
            catches_import = any(
                h.type is None
                or (isinstance(h.type, ast.Name) and h.type.id in ("ImportError", "ModuleNotFoundError", "Exception"))
                or (
                    isinstance(h.type, ast.Tuple)
                    and any(
                        isinstance(e, ast.Name) and e.id in ("ImportError", "ModuleNotFoundError", "Exception")
                        for e in h.type.elts
                    )
                )
                for h in node.handlers
            )
            for child in node.body:
                walk(child, in_try_import=in_try_import or catches_import, in_platform_guard=in_platform_guard)
            for child in (*node.handlers, *node.orelse, *node.finalbody):
                walk(child, in_try_import=in_try_import, in_platform_guard=in_platform_guard)
            return
        if isinstance(node, ast.If):
            test_src = ast.unparse(node.test)
            guarded = in_platform_guard or any(
                tok in test_src for tok in ("sys.platform", "os.name", "win32", "nt", "hasattr", "O_DIRECTORY", "execve", "_is_windows")
            )
            for child in node.body:
                walk(child, in_try_import=in_try_import, in_platform_guard=guarded)
            for child in node.orelse:
                walk(child, in_try_import=in_try_import, in_platform_guard=guarded)
            return
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root in POSIX_ONLY_MODULES and not (in_try_import or in_platform_guard):
                    findings.append(f"{path.name}:{node.lineno}: unguarded import {alias.name}")
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if root in POSIX_ONLY_MODULES and not (in_try_import or in_platform_guard):
                findings.append(f"{path.name}:{node.lineno}: unguarded from {node.module} import ...")
        elif isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "os":
            if node.attr in ("O_DIRECTORY", "execv", "execve", "execvp", "execvpe", "killpg") and not (
                in_try_import or in_platform_guard
            ):
                findings.append(f"{path.name}:{node.lineno}: unguarded os.{node.attr}")
        for child in ast.iter_child_nodes(node):
            walk(child, in_try_import=in_try_import, in_platform_guard=in_platform_guard)

    walk(tree)
    return findings


def _start_mock_openai_server(routes: dict[str, tuple[int, dict]]):
    """Spin up an ephemeral loopback-only HTTP server for realistic `/v1/models` & `/health` probes."""
    state = {"routes": dict(routes), "hits": []}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            state["hits"].append(self.path)
            status, body = state["routes"].get(self.path, (404, {"error": "not found"}))
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, _fmt, *_args):
            pass

    httpd = HTTPServer(("127.0.0.1", 0), Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd, port, state


class FakeProc:
    def __init__(self, pid: int = 43210, rc: int | None = None, stdout_text: str = ""):
        self.pid = pid
        self._rc = rc
        self.returncode = rc
        self.terminated = False
        self.stdout = io.StringIO(stdout_text)

    def poll(self):
        return self._rc

    def terminate(self):
        self.terminated = True
        self._rc = -15
        self.returncode = -15


class LocalGpuRunnerUnitTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.state_path = self.tmp / "state" / "local-runner.json"
        self.overlay_path = self.tmp / "local-gpus.json"
        env = patch.dict(
            os.environ,
            {
                "TEGPU_LOCAL_RUNNER_STATE": str(self.state_path),
                "TEGPU_LOCAL_GPUS_CONFIG": str(self.overlay_path),
                "TEGPU_LLAMA_SERVER_BIN": "",
                "TEGPU_OLLAMA_BIN": "",
            },
        )
        env.start()
        self.addCleanup(env.stop)

    # 1. AST Win32 cleanliness & privacy / token hygiene ----------------------

    def test_win32_ast_clean_and_zero_forbidden_tokens(self):
        for fname in ("tegpu_local_runner.py", "tegpu_managed.py", "im_picker.py"):
            fpath = _CLI_DIR / fname
            self.assertEqual(_unguarded_posix_findings(fpath), [], f"Win32 AST findings in {fname}")

        src = (_CLI_DIR / "tegpu_local_runner.py").read_text(encoding="utf-8")
        # Construct forbidden private tokens dynamically so the test file itself never carries them verbatim.
        forbidden = (
            "tesolo" + "-v3",
            "TEQwen" + "Quant",
            "h_" + "q4_0",
            "system" + "ctl",
        )
        for tok in forbidden:
            self.assertNotIn(tok, src, f"Forbidden token found in tegpu_local_runner.py")
        self.assertIsNone(re.search(r"(?<![A-Za-z0-9._-])/(?:home|Users)/[A-Za-z0-9._-]+/", src))
        self.assertIsNone(re.search(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b", src))

    def test_state_file_rejects_symlinks_and_probe_enforces_loopback(self):
        outside = self.tmp / "outside.json"
        outside.write_text('{"port": 19100}', encoding="utf-8")
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path.symlink_to(outside)
        self.assertIsNone(runner.load_state(self.state_path))
        with self.assertRaises(ValueError):
            runner.save_state({"port": 19100}, self.state_path)
        with self.assertRaises(ValueError):
            runner.probe_endpoint(19100, host="198.51.100.50")

    # 2. VRAM tier preset selection -------------------------------------------

    def test_vram_tier_presets_across_nvidia_amd_and_apple_unified(self):
        cases = [
            ({"vram_gib": 6.0, "vendor": "nvidia", "backend": "cuda", "unified_memory": False}, "local-4gb", "qwen2.5-coder:3b"),
            ({"vram_gib": 8.0, "vendor": "nvidia", "backend": "cuda", "unified_memory": False}, "local-8gb", "qwen2.5-coder:7b"),
            ({"vram_gib": 12.0, "vendor": "nvidia", "backend": "cuda", "unified_memory": False}, "local-12gb", "qwen3:8b"),
            ({"vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda", "unified_memory": False}, "local-16gb", "qwen3:14b"),
            ({"vram_gib": 16.0, "vendor": "amd", "backend": "rocm", "unified_memory": False}, "local-16gb", "qwen3:14b"),
            ({"vram_gib": 24.0, "vendor": "amd", "backend": "vulkan", "unified_memory": False}, "local-24gb", "qwen3:30b-a3b"),
            ({"vram_gib": 48.0, "vendor": "nvidia", "backend": "cuda", "unified_memory": False}, "local-48gb", "qwen3:30b-a3b"),
            # Apple Silicon unified memory (75% usable reported by detect_local_gpus, plus 0.85 headroom)
            ({"vram_gib": 12.0, "vendor": "apple", "backend": "metal", "unified_memory": True}, "local-8gb", "qwen2.5-coder:7b"),
            ({"vram_gib": 18.0, "vendor": "apple", "backend": "metal", "unified_memory": True}, "local-16gb", "qwen3:14b"),
            ({"vram_gib": 27.0, "vendor": "apple", "backend": "metal", "unified_memory": True}, "local-24gb", "qwen3:30b-a3b"),
            ({"vram_gib": 48.0, "vendor": "apple", "backend": "metal", "unified_memory": True}, "local-48gb", "qwen3:30b-a3b"),
            # Unknown VRAM falls back safely to 8 GB tier
            ({"vram_gib": 0.0, "vendor": "apple", "backend": "metal", "unified_memory": True}, "local-8gb", "qwen2.5-coder:7b"),
        ]
        for gpu, expected_id, expected_ollama in cases:
            with self.subTest(gpu=gpu):
                preset = runner.select_local_preset(gpu)
                self.assertEqual(preset["id"], expected_id)
                self.assertEqual(preset["ollama_model"], expected_ollama)
                self.assertTrue(preset["hf_repo"].endswith(":Q4_K_M"))

    # 3. Real loopback HTTP /v1/models + /health probing ----------------------

    def test_probe_endpoint_handles_loading_503_and_ready_v1_models(self):
        httpd, port, state = _start_mock_openai_server({
            "/v1/models": (503, {"error": {"message": "Loading model"}}),
            "/health": (503, {"status": "loading model"}),
        })
        self.addCleanup(httpd.shutdown)
        self.addCleanup(httpd.server_close)

        pr_loading = runner.probe_endpoint(port, timeout=2.0)
        self.assertFalse(pr_loading["ok"])
        self.assertTrue(pr_loading["loading"])

        state["routes"]["/v1/models"] = (200, {"object": "list", "data": [{"id": "qwen3:14b"}]})
        state["routes"]["/health"] = (200, {"status": "ok"})
        pr_ready = runner.probe_endpoint(port, timeout=2.0)
        self.assertTrue(pr_ready["ok"])
        self.assertFalse(pr_ready["loading"])
        self.assertEqual(pr_ready["models"], ["qwen3:14b"])
        self.assertEqual(pr_ready["endpoint_url"], f"http://127.0.0.1:{port}/v1")

    def test_detect_running_servers_identifies_ollama_and_llama_server(self):
        h1, p1, _ = _start_mock_openai_server({
            "/v1/models": (200, {"data": [{"id": "qwen3:14b"}]}),
            "/api/version": (200, {"version": "0.6.5"}),
        })
        h2, p2, _ = _start_mock_openai_server({
            "/v1/models": (200, {"data": [{"id": "Qwen3-14B-Q4_K_M.gguf"}]}),
            "/health": (200, {"status": "ok"}),
        })
        for h in (h1, h2):
            self.addCleanup(h.shutdown)
            self.addCleanup(h.server_close)

        found = runner.detect_running_servers(ports=[p1, p2], timeout=2.0, state_path=self.state_path)
        by_port = {row["port"]: row for row in found}
        self.assertEqual(by_port[p1]["engine"], "ollama")
        self.assertEqual(by_port[p1]["models"], ["qwen3:14b"])
        self.assertEqual(by_port[p2]["engine"], "llama-server")
        self.assertEqual(by_port[p2]["models"], ["Qwen3-14B-Q4_K_M.gguf"])

    # 4. OS & GPU vendor tailored install guidance ----------------------------

    def test_install_guidance_tailored_per_os_and_vendor(self):
        win_nv = runner.install_guidance(
            {"id": "local-0", "gpu_name": "NVIDIA GeForce RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"},
            platform_name="win32",
        )
        self.assertEqual((win_nv["os"], win_nv["vendor"], win_nv["backend"]), ("windows", "nvidia", "cuda"))
        self.assertIn("winget install ggml.llamacpp", win_nv["summary"])
        self.assertIn("winget install Ollama.Ollama", win_nv["summary"])
        self.assertIn("CUDA", win_nv["summary"])

        mac_ap = runner.install_guidance(
            {"id": "local-apple-0", "gpu_name": "Apple M3 Max", "vram_gib": 27.0, "vendor": "apple", "backend": "metal", "unified_memory": True},
            platform_name="darwin",
        )
        self.assertEqual((mac_ap["os"], mac_ap["vendor"], mac_ap["backend"]), ("macos", "apple", "metal"))
        self.assertIn("brew install llama.cpp", mac_ap["summary"])
        self.assertIn("brew install --cask ollama", mac_ap["summary"])
        self.assertIn("Metal", mac_ap["summary"])

        lin_amd = runner.install_guidance(
            {"id": "local-amd-0", "gpu_name": "AMD Radeon RX 7800 XT", "vram_gib": 16.0, "vendor": "amd", "backend": "rocm"},
            platform_name="linux",
        )
        self.assertEqual((lin_amd["os"], lin_amd["vendor"], lin_amd["backend"]), ("linux", "amd", "rocm"))
        self.assertIn("https://ollama.com/install.sh", lin_amd["summary"])
        self.assertIn("ROCM", lin_amd["summary"].upper())

    def test_start_with_no_engines_returns_actionable_install_guidance(self):
        gpu = {"id": "local-0", "gpu_name": "NVIDIA GeForce RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", return_value=None), \
                patch.object(runner, "detect_running_servers", return_value=[]):
            res = runner.start_local_server(state_path=self.state_path, platform_name="win32")
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "NO_LOCAL_ENGINE")
        self.assertEqual(res["preset"]["id"], "local-16gb")
        self.assertIn("winget install ggml.llamacpp", res["install_guidance"]["summary"])
        self.assertIn("winget install ggml.llamacpp", res["error"])

    # 5. Full lifecycle: llama-server (POSIX & Win32), Ollama, attach, stop ---

    def test_llama_server_posix_start_status_reuse_and_stop(self):
        gpu = {"id": "local-0", "gpu_name": "NVIDIA GeForce RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}
        fake_proc = FakeProc(pid=54321)
        spawn_calls = []
        probe_seq = [
            {"ok": False, "loading": True, "port": 19100, "endpoint_url": "http://127.0.0.1:19100/v1", "models": []},
            {"ok": True, "loading": False, "port": 19100, "endpoint_url": "http://127.0.0.1:19100/v1", "models": ["qwen3-14b"]},
        ]
        probe_idx = {"n": 0}

        def fake_probe(port, **kwargs):
            i = min(probe_idx["n"], len(probe_seq) - 1)
            probe_idx["n"] += 1
            return dict(probe_seq[i], port=port, endpoint_url=f"http://127.0.0.1:{port}/v1")

        def fake_popen(argv, **kwargs):
            spawn_calls.append((list(argv), dict(kwargs)))
            return fake_proc

        progress_events = []
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", side_effect=lambda e, **k: "/usr/local/bin/llama-server" if e == "llama-server" else None), \
                patch.object(runner, "detect_running_servers", return_value=[]), \
                patch.object(runner, "probe_endpoint", side_effect=fake_probe), \
                patch.object(runner.subprocess, "Popen", side_effect=fake_popen), \
                patch.object(runner.time, "sleep"):
            res = runner.start_local_server(
                state_path=self.state_path,
                platform_name="linux",
                on_progress=lambda s, p, m, _i=None: progress_events.append((s, p, m)),
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["engine"], "llama-server")
        self.assertEqual(res["pid"], 54321)
        self.assertEqual(res["port"], 19100)
        self.assertEqual(res["endpoint_url"], "http://127.0.0.1:19100/v1")
        self.assertEqual(res["preset_id"], "local-16gb")
        self.assertTrue(res["managed"])
        self.assertFalse(res["reused"])
        self.assertTrue(any(s == "done" and p == 100 for s, p, _ in progress_events))

        # Check spawn arguments: loopback-only, stock HF repo, POSIX start_new_session
        argv, kw = spawn_calls[0]
        self.assertIn("--host", argv)
        self.assertEqual(argv[argv.index("--host") + 1], "127.0.0.1")
        self.assertIn("-hf", argv)
        self.assertEqual(argv[argv.index("-hf") + 1], "Qwen/Qwen3-14B-GGUF:Q4_K_M")
        self.assertTrue(kw.get("start_new_session"))
        self.assertNotIn("creationflags", kw)

        # Verify persisted state file
        saved = runner.load_state(self.state_path)
        self.assertEqual(saved["pid"], 54321)
        self.assertEqual(saved["pgid"], 54321)
        self.assertEqual(saved["port"], 19100)

        # Reuse when already running and healthy
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "pid_alive", return_value=True), \
                patch.object(runner, "probe_endpoint", return_value={"ok": True, "loading": False, "port": 19100, "endpoint_url": "http://127.0.0.1:19100/v1", "models": ["qwen3-14b"]}), \
                patch.object(runner.subprocess, "Popen", side_effect=AssertionError("must reuse without spawning")):
            reused = runner.start_local_server(state_path=self.state_path, platform_name="linux")
        self.assertTrue(reused["ok"])
        self.assertTrue(reused["reused"])
        self.assertEqual(reused["pid"], 54321)

        # Status reports live managed server
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "pid_alive", return_value=True), \
                patch.object(runner, "probe_endpoint", return_value={"ok": True, "models": ["qwen3-14b"], "endpoint_url": "http://127.0.0.1:19100/v1"}), \
                patch.object(runner, "detect_local_engines", return_value={"llama_server": {"available": True, "path": "/usr/local/bin/llama-server"}, "ollama": {"available": False, "path": None}, "running_servers": [], "preferred_engine": "llama-server"}):
            st = runner.local_runner_status(state_path=self.state_path, platform_name="linux")
        self.assertTrue(st["running"])
        self.assertTrue(st["healthy"])
        self.assertTrue(st["managed"])
        self.assertEqual(st["pid"], 54321)

        # Stop kills process group cleanly and removes state file
        alive_state = {"alive": True}
        killed = []

        def fake_killpg(pgid, sig):
            killed.append((pgid, sig))
            alive_state["alive"] = False

        with patch.object(runner, "pid_alive", side_effect=lambda p, **k: alive_state["alive"]), \
                patch.object(runner.os, "killpg", side_effect=fake_killpg), \
                patch.object(runner.time, "sleep"):
            stop_res = runner.stop_local_server(state_path=self.state_path, platform_name="linux")
        self.assertTrue(stop_res["ok"])
        self.assertTrue(stop_res["stopped"])
        self.assertEqual(killed[0], (54321, signal.SIGTERM))
        self.assertIsNone(runner.load_state(self.state_path))

    def test_win32_spawn_uses_create_no_window_and_stop_uses_taskkill(self):
        gpu = {"id": "local-0", "gpu_name": "NVIDIA GeForce RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}
        gguf = self.tmp / "custom-model.gguf"
        gguf.write_bytes(b"GGUF")
        fake_proc = FakeProc(pid=8844)
        spawn_calls = []

        def fake_popen(argv, **kwargs):
            spawn_calls.append((list(argv), dict(kwargs)))
            return fake_proc

        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", side_effect=lambda e, **k: r"C:\llama\llama-server.exe" if e == "llama-server" else None), \
                patch.object(runner, "detect_running_servers", return_value=[]), \
                patch.object(runner, "probe_endpoint", return_value={"ok": True, "loading": False, "port": 19100, "endpoint_url": "http://127.0.0.1:19100/v1", "models": ["custom-model.gguf"]}), \
                patch.object(runner.subprocess, "Popen", side_effect=fake_popen):
            res = runner.start_local_server(
                model=str(gguf),
                state_path=self.state_path,
                platform_name="win32",
            )
        self.assertTrue(res["ok"])
        argv, kw = spawn_calls[0]
        self.assertIn("-m", argv)
        self.assertEqual(argv[argv.index("-m") + 1], str(gguf))
        self.assertNotIn("start_new_session", kw)
        expected_flags = 0x08000000 | 0x00000200
        self.assertEqual(kw["creationflags"], expected_flags)

        # Win32 stop calls taskkill /PID 8844 /T with CREATE_NO_WINDOW
        alive_state = {"alive": True}
        tk_calls = []

        def fake_run(cmd, **kwargs):
            tk_calls.append((list(cmd), dict(kwargs)))
            alive_state["alive"] = False
            return SimpleNamespace(returncode=0, stdout="", stderr="")

        with patch.object(runner, "pid_alive", side_effect=lambda p, **k: alive_state["alive"]), \
                patch.object(runner.subprocess, "run", side_effect=fake_run), \
                patch.object(runner.time, "sleep"):
            stop_res = runner.stop_local_server(state_path=self.state_path, platform_name="win32")
        self.assertTrue(stop_res["ok"])
        self.assertTrue(stop_res["stopped"])
        self.assertEqual(tk_calls[0][0], ["taskkill", "/PID", "8844", "/T"])
        self.assertEqual(tk_calls[0][1]["creationflags"], 0x08000000)

    def test_ollama_launch_and_pull_when_llama_server_missing(self):
        gpu = {"id": "local-0", "gpu_name": "NVIDIA GeForce RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}
        serve_proc = FakeProc(pid=7711)
        pull_proc = FakeProc(pid=7712, rc=0, stdout_text="pulling manifest\nsuccess\n")
        popen_calls = []

        def fake_popen(argv, **kwargs):
            popen_calls.append((list(argv), dict(kwargs)))
            if len(argv) >= 2 and argv[1] == "serve":
                return serve_proc
            return pull_proc

        probe_calls = {"n": 0}

        def fake_probe(port, **kwargs):
            probe_calls["n"] += 1
            if probe_calls["n"] == 1:
                return {"ok": False, "loading": False, "port": port, "endpoint_url": f"http://127.0.0.1:{port}/v1", "models": []}
            if probe_calls["n"] == 2:
                return {"ok": True, "loading": False, "port": port, "endpoint_url": f"http://127.0.0.1:{port}/v1", "models": []}
            return {"ok": True, "loading": False, "port": port, "endpoint_url": f"http://127.0.0.1:{port}/v1", "models": ["qwen3:14b"]}

        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", side_effect=lambda e, **k: "/usr/local/bin/ollama" if e == "ollama" else None), \
                patch.object(runner, "detect_running_servers", return_value=[]), \
                patch.object(runner, "probe_endpoint", side_effect=fake_probe), \
                patch.object(runner.subprocess, "Popen", side_effect=fake_popen), \
                patch.object(runner.time, "sleep"):
            res = runner.start_local_server(state_path=self.state_path, platform_name="darwin")

        self.assertTrue(res["ok"])
        self.assertEqual(res["engine"], "ollama")
        self.assertEqual(res["port"], 11434)
        self.assertEqual(res["served_model"], "qwen3:14b")
        self.assertTrue(res["managed"])
        self.assertEqual(popen_calls[0][0], ["/usr/local/bin/ollama", "serve"])
        self.assertEqual(popen_calls[0][1]["env"]["OLLAMA_HOST"], "127.0.0.1:11434")
        self.assertEqual(popen_calls[1][0], ["/usr/local/bin/ollama", "pull", "qwen3:14b"])

    def test_attach_to_existing_external_server_and_detach_without_killing(self):
        gpu = {"id": "local-apple-0", "gpu_name": "Apple M3 Max", "vram_gib": 27.0, "vendor": "apple", "backend": "metal", "unified_memory": True}
        running = [{"port": 11434, "endpoint_url": "http://127.0.0.1:11434/v1", "engine": "ollama", "models": ["qwen3:30b-a3b"], "healthy": True}]
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", return_value=None), \
                patch.object(runner, "detect_running_servers", return_value=running):
            res = runner.start_local_server(state_path=self.state_path)
        self.assertTrue(res["ok"])
        self.assertFalse(res["managed"])
        self.assertTrue(res["reused"])
        self.assertEqual(res["port"], 11434)
        self.assertEqual(res["served_model"], "qwen3:30b-a3b")

        with patch.object(runner, "_terminate_process", side_effect=AssertionError("must never kill external server")):
            stop_res = runner.stop_local_server(state_path=self.state_path)
        self.assertTrue(stop_res["ok"])
        self.assertTrue(stop_res["detached"])
        self.assertFalse(stop_res["stopped"])
        self.assertIsNone(runner.load_state(self.state_path))

    def test_early_exit_missing_gguf_cancel_and_no_gpu_errors(self):
        gpu = {"id": "local-0", "gpu_name": "NVIDIA RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}

        # Missing GGUF file
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", side_effect=lambda e, **k: "/bin/llama-server" if e == "llama-server" else None), \
                patch.object(runner, "detect_running_servers", return_value=[]):
            res_missing = runner.start_local_server(model=str(self.tmp / "nope.gguf"), state_path=self.state_path)
        self.assertFalse(res_missing["ok"])
        self.assertEqual(res_missing["code"], "MODEL_FILE_NOT_FOUND")

        # Process exits early with error
        dead_proc = FakeProc(pid=9001, rc=2)
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", side_effect=lambda e, **k: "/bin/llama-server" if e == "llama-server" else None), \
                patch.object(runner, "detect_running_servers", return_value=[]), \
                patch.object(runner.subprocess, "Popen", return_value=dead_proc):
            res_dead = runner.start_local_server(state_path=self.state_path, platform_name="linux")
        self.assertFalse(res_dead["ok"])
        self.assertEqual(res_dead["code"], "LOCAL_SERVER_EXITED")
        self.assertEqual(res_dead["exit_code"], 2)

        # Cancel event cleanly terminates child
        cancel_ev = threading.Event()
        cancel_ev.set()
        live_proc = FakeProc(pid=9002)
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", side_effect=lambda e, **k: "/bin/llama-server" if e == "llama-server" else None), \
                patch.object(runner, "detect_running_servers", return_value=[]), \
                patch.object(runner.subprocess, "Popen", return_value=live_proc), \
                patch.object(runner, "_terminate_process", return_value=True) as term_mock:
            res_cancel = runner.start_local_server(state_path=self.state_path, cancel_event=cancel_ev, platform_name="linux")
        self.assertFalse(res_cancel["ok"])
        self.assertTrue(res_cancel["cancelled"])
        term_mock.assert_called_once()

        # No local GPU and no running server
        with patch.object(runner, "detect_local_gpus", return_value=[]), \
                patch.object(runner, "find_engine_binary", return_value="/bin/llama-server"), \
                patch.object(runner, "detect_running_servers", return_value=[]):
            res_nogpu = runner.start_local_server(state_path=self.state_path)
        self.assertFalse(res_nogpu["ok"])
        self.assertEqual(res_nogpu["code"], "NO_LOCAL_GPU")

    # 6. im_picker.py seamless integration + SSH overlay preservation ---------

    def test_im_picker_native_local_paths_never_call_ssh_or_systemctl(self):
        gpu = {"id": "local-0", "gpu_name": "NVIDIA GeForce RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}
        fake_start = {
            "ok": True,
            "reused": False,
            "managed": True,
            "engine": "llama-server",
            "pid": 12345,
            "port": 19100,
            "endpoint_url": "http://127.0.0.1:19100/v1",
            "model": "Qwen/Qwen3-14B-GGUF:Q4_K_M",
            "served_model": "qwen3-14b",
            "models": ["qwen3-14b"],
            "preset": runner.LOCAL_PRESET_BY_ID["local-16gb"],
            "preset_id": "local-16gb",
            "ctx": 32768,
            "slots": 2,
            "kv_type": "f16",
            "gpu": gpu,
            "message": "Started local llama-server.",
        }
        state_home = self.tmp / "im-state"
        state_home.mkdir()

        with patch.object(im_picker, "DESKTOP_SSH_TARGET", ""), \
                patch.object(im_picker, "is_simulate_mode", return_value=False), \
                patch.object(im_picker, "_desktop_ssh_base", side_effect=AssertionError("SSH must NOT be called")), \
                patch.object(im_picker.subprocess, "run", side_effect=AssertionError("systemctl/subprocess must NOT be called")), \
                patch.object(runner, "start_local_server", return_value=fake_start), \
                patch.object(runner, "stop_local_server", return_value={"ok": True, "stopped": True, "managed": True, "engine": "llama-server", "port": 19100, "message": "Stopped"}):
            self.assertTrue(im_picker._use_native_local_runner())
            self.assertEqual(im_picker.desktop_relay_model(), "")

            ap_res = im_picker.apply_desktop_backend_preset({"model_family": im_picker.DEFAULT_MODEL_FAMILY})
            self.assertTrue(ap_res["ok"])
            self.assertTrue(ap_res["native_local"])
            self.assertEqual(ap_res["endpoint_url"], "http://127.0.0.1:19100/v1")
            self.assertEqual(ap_res["served_model"], "qwen3-14b")

            wk_res = im_picker.wait_for_desktop_server()
            self.assertTrue(wk_res["ok"])
            self.assertTrue(wk_res["native_local"])
            self.assertTrue(wk_res["started"])

            st_res = im_picker.stop_desktop_backend(state_home)
            self.assertTrue(st_res["ok"])
            self.assertTrue(im_picker.stop_confirmed(st_res))

            # tunnel stop is clean no-op
            im_picker.stop_surface_desktop_tunnel()

    def test_im_picker_attach_and_tunnel_work_against_real_loopback_server(self):
        httpd, port, _ = _start_mock_openai_server({
            "/v1/models": (200, {"data": [{"id": "qwen3:14b"}]}),
            "/api/version": (200, {"version": "0.6.5"}),
        })
        self.addCleanup(httpd.shutdown)
        self.addCleanup(httpd.server_close)

        gpu = {"id": "local-0", "gpu_name": "NVIDIA GeForce RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}
        runner.save_state(
            {
                "schema": 1,
                "managed": False,
                "engine": "ollama",
                "pid": None,
                "port": port,
                "endpoint_url": f"http://127.0.0.1:{port}/v1",
                "model": "qwen3:14b",
                "served_model": "qwen3:14b",
                "preset_id": "local-16gb",
                "ctx": 32768,
                "slots": 2,
                "kv_type": "f16",
                "gpu": gpu,
            },
            self.state_path,
        )
        state_home = self.tmp / "attach-state"
        state_home.mkdir()

        with patch.object(im_picker, "DESKTOP_SSH_TARGET", ""), \
                patch.object(im_picker, "is_simulate_mode", return_value=False), \
                patch.object(im_picker, "colab_state_root", return_value=self.tmp / "colab-root"), \
                patch.object(im_picker.subprocess, "run", side_effect=AssertionError("zero systemctl/ssh")), \
                patch.object(runner, "detect_local_gpus", return_value=[gpu]):
            ok, tun_port, err = im_picker.ensure_surface_tunnel("desktop")
            self.assertTrue(ok, err)
            self.assertEqual(tun_port, port)

            slot_st = im_picker.get_desktop_slot_status(state_home)
            self.assertTrue(slot_st["active"])
            self.assertTrue(slot_st["healthy"])
            self.assertTrue(slot_st["native_local"])
            self.assertEqual(slot_st["port"], port)
            self.assertEqual(slot_st["model"], "qwen3:14b")

            att = im_picker.execute_attach_flow(state_home, slot="0", session_id="win-test-local")
            self.assertTrue(att["ok"], att)
            self.assertEqual(att["instance"]["port"], port)
            self.assertEqual(att["instance"]["base_url"], f"http://127.0.0.1:{port}/v1")
            self.assertEqual(att["instance"]["model"], "qwen3:14b")
            self.assertIn("RTX 4080", att["instance"]["gpu_live"])

    def test_im_picker_preserves_ssh_overlay_when_configured(self):
        with patch.object(im_picker, "DESKTOP_SSH_TARGET", "operator@workstation"), \
                patch.object(im_picker, "is_simulate_mode", return_value=False), \
                patch.object(runner, "start_local_server", side_effect=AssertionError("native runner must NOT preempt SSH overlay")), \
                patch.object(runner, "stop_local_server", side_effect=AssertionError("native runner must NOT preempt SSH overlay")), \
                patch.object(im_picker, "_run_manager_cmd", return_value={"ok": True, "stopped": True}) as mgr_mock, \
                patch.object(im_picker, "stop_surface_desktop_tunnel"):
            self.assertFalse(im_picker._use_native_local_runner())
            res = im_picker.stop_desktop_backend(self.tmp)
            self.assertTrue(res["ok"])
            mgr_mock.assert_called_once()

    # 7. tegpu_managed & te-instance-manager CLI integration ------------------

    def test_managed_and_cli_local_subcommands_and_privacy_safe_snapshot(self):
        gpu = {"id": "local-0", "gpu_name": "NVIDIA GeForce RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}
        buf = io.StringIO()
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]), \
                patch.object(runner, "find_engine_binary", return_value=None), \
                patch.object(runner, "detect_running_servers", return_value=[]), \
                patch("sys.stdout", buf):
            rc = managed.main(["local", "status", "--json"])
        self.assertEqual(rc, 0)
        payload = json.loads(buf.getvalue())
        self.assertTrue(payload["ok"])
        self.assertFalse(payload["running"])
        self.assertEqual(payload["recommended_preset"]["id"], "local-16gb")
        self.assertIsNotNone(payload["install_guidance"])

        # Subprocess smoke test of `te-instance-manager local status --json` with empty clean HOME
        clean_home = self.tmp / "clean-home"
        clean_home.mkdir()
        env = {
            "HOME": str(clean_home),
            "XDG_CONFIG_HOME": str(clean_home / ".config"),
            "XDG_DATA_HOME": str(clean_home / ".local" / "share"),
            "XDG_STATE_HOME": str(clean_home / ".local" / "state"),
            "PATH": "/usr/bin:/bin",
            "PYTHONDONTWRITEBYTECODE": "1",
            "TEGPU_LOCAL_RUNNER_STATE": str(clean_home / ".local" / "state" / "tegpu" / "local-runner.json"),
        }
        proc = subprocess.run(
            [sys.executable, str(_CLI_DIR / "te-instance-manager"), "local", "status", "--json"],
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
            check=True,
        )
        cli_data = json.loads(proc.stdout)
        self.assertTrue(cli_data["ok"])
        self.assertIn("recommended_preset", cli_data)
        self.assertIn("gpus", cli_data)

        # Privacy-safe snapshot summary never leaks host home directory paths
        snap_proc = subprocess.run(
            [sys.executable, str(_CLI_DIR / "te-instance-manager"), "snapshot", "--json"],
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
            check=True,
        )
        snap_data = json.loads(snap_proc.stdout)
        self.assertIn("local_runner", snap_data)
        self.assertNotRegex(snap_proc.stdout, r"(?<![A-Za-z0-9._-])/(?:home|Users)/[A-Za-z0-9._-]+/")


    def test_stale_state_reported_and_cleaned_and_port_conflict_restarted(self):
        gpu = {"id": "local-0", "gpu_name": "NVIDIA RTX 4080", "vram_gib": 16.0, "vendor": "nvidia", "backend": "cuda"}
        runner.save_state(
            {
                "schema": 1,
                "managed": True,
                "engine": "llama-server",
                "pid": 999991,
                "pgid": 999991,
                "port": 19100,
                "endpoint_url": "http://127.0.0.1:19100/v1",
                "model": "Qwen/Qwen3-14B-GGUF:Q4_K_M",
                "served_model": "qwen3-14b",
            },
            self.state_path,
        )
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]),                 patch.object(runner, "pid_alive", return_value=False),                 patch.object(runner, "detect_local_engines", return_value={"llama_server": {"available": True, "path": "/bin/llama-server"}, "ollama": {"available": False, "path": None}, "running_servers": [], "preferred_engine": "llama-server"}):
            st = runner.local_runner_status(state_path=self.state_path, platform_name="linux")
        self.assertFalse(st["running"])
        self.assertTrue(st["stale_state"])

        with patch.object(runner, "pid_alive", return_value=False):
            cl = runner.stop_local_server(state_path=self.state_path, platform_name="linux")
        self.assertTrue(cl["ok"])
        self.assertTrue(cl["already_stopped"])
        self.assertIsNone(runner.load_state(self.state_path))

        # Switching model on same port stops previous managed server before spawning replacement
        runner.save_state(
            {
                "schema": 1,
                "managed": True,
                "engine": "llama-server",
                "pid": 11111,
                "pgid": 11111,
                "port": 19100,
                "endpoint_url": "http://127.0.0.1:19100/v1",
                "model": "old-model",
                "served_model": "old-model",
            },
            self.state_path,
        )
        new_proc = FakeProc(pid=22222)
        with patch.object(runner, "detect_local_gpus", return_value=[gpu]),                 patch.object(runner, "pid_alive", return_value=True),                 patch.object(runner, "find_engine_binary", side_effect=lambda e, **k: "/bin/llama-server" if e == "llama-server" else None),                 patch.object(runner, "detect_running_servers", return_value=[]),                 patch.object(runner, "stop_local_server", return_value={"ok": True, "stopped": True}) as stop_mock,                 patch.object(runner, "probe_endpoint", return_value={"ok": True, "loading": False, "port": 19100, "endpoint_url": "http://127.0.0.1:19100/v1", "models": ["new-model"]}),                 patch.object(runner.subprocess, "Popen", return_value=new_proc):
            sw = runner.start_local_server(model="Qwen/Qwen3-8B-GGUF:Q4_K_M", port=19100, state_path=self.state_path, platform_name="linux")
        self.assertTrue(sw["ok"])
        self.assertEqual(sw["pid"], 22222)
        stop_mock.assert_called_once()

    def test_im_picker_execute_launch_and_unheld_stop_native_local(self):
        httpd, port, _ = _start_mock_openai_server({
            "/v1/models": (200, {"data": [{"id": "qwen3-14b"}]}),
            "/health": (200, {"status": "ok"}),
        })
        self.addCleanup(httpd.shutdown)
        self.addCleanup(httpd.server_close)

        gpu = {"id": "local-0", "gpu_name": "AMD Radeon RX 7800 XT", "vram_gib": 16.0, "vendor": "amd", "backend": "rocm"}
        fake_proc = FakeProc(pid=33445)
        state_home = self.tmp / "launch-state"
        state_home.mkdir()
        preset = im_picker.resolve_preset(im_picker.TARGET_BY_ID["desktop"]["default_preset"])
        params = im_picker.preset_params_dict(preset)
        params["local_port"] = port

        with patch.object(im_picker, "DESKTOP_SSH_TARGET", ""),                 patch.object(im_picker, "is_simulate_mode", return_value=False),                 patch.object(im_picker, "colab_state_root", return_value=self.tmp / "colab-root2"),                 patch.object(im_picker.subprocess, "run", side_effect=AssertionError("zero ssh/systemctl")),                 patch.object(runner, "detect_local_gpus", return_value=[gpu]),                 patch.object(runner, "find_engine_binary", side_effect=lambda e, **k: "/usr/local/bin/llama-server" if e == "llama-server" else None),                 patch.object(runner, "detect_running_servers", return_value=[]),                 patch.object(runner, "pid_alive", return_value=True),                 patch.object(runner.subprocess, "Popen", return_value=fake_proc):
            launched = im_picker.execute_launch_flow(state_home, params, session_id="win-amd-1")

        self.assertTrue(launched["ok"], launched)
        inst = launched["instance"]
        self.assertEqual(inst["port"], port)
        self.assertEqual(inst["base_url"], f"http://127.0.0.1:{port}/v1")
        self.assertEqual(inst["model"], "qwen3-14b")
        self.assertIn("RX 7800 XT", inst["gpu_live"])

        # When no live window holds slot 0, maybe_stop_desktop_if_unheld stops native local server without /internal/leases
        with patch.object(im_picker, "DESKTOP_SSH_TARGET", ""),                 patch.object(im_picker, "is_simulate_mode", return_value=False),                 patch.object(im_picker, "colab_state_root", return_value=self.tmp / "colab-root2"),                 patch.object(im_picker, "scan_live_desktop_windows", return_value=[]),                 patch.object(runner, "stop_local_server", return_value={"ok": True, "stopped": True, "managed": True, "engine": "llama-server", "port": port, "message": "Stopped"}) as stop_mock:
            rel = im_picker.maybe_stop_desktop_if_unheld(state_home, verify_stop=True)
        self.assertTrue(rel["desktop_stopped"])
        self.assertFalse(rel["desktop_kept_shared"])
        stop_mock.assert_called_once()


if __name__ == "__main__":
    unittest.main()

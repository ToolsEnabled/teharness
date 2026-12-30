#!/usr/bin/env python3
"""Regression tests for remote Desktop controller scripts & local-gpus.json port/unit wiring."""
import ast
import base64
import importlib.util
import io
import json
import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

CLI_DIR = next(par / "instance-manager" / "cli" for par in pathlib.Path(__file__).resolve().parents if (par / "instance-manager" / "cli" / "im_picker.py").exists())
IM_PICKER_PATH = CLI_DIR / "im_picker.py"


def _load_im_picker_with_env(extra_env: dict[str, str]):
    spec = importlib.util.spec_from_file_location("im_picker_test_isolated", IM_PICKER_PATH)
    mod = importlib.util.module_from_spec(spec)
    old_env = {k: os.environ.get(k) for k in extra_env}
    try:
        os.environ.update(extra_env)
        spec.loader.exec_module(mod)
        return mod
    finally:
        for k, v in old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


class TestDesktopRemoteScripts(unittest.TestCase):
    def test_01_local_gpus_overlay_sets_port_and_units(self):
        with tempfile.TemporaryDirectory() as td:
            cfg = pathlib.Path(td) / "local-gpus.json"
            cfg.write_text(json.dumps({
                "version": 1,
                "local_gpus": [{
                    "id": "desktop",
                    "label": "Test Rig",
                    "port": 18250,
                    "controller": {
                        "mode": "ssh-manager",
                        "ssh_target": "user@192.0.2.10",
                        "remote_root": "/opt/test-local",
                        "backend_unit": "custom-backend.service",
                        "proxy_unit": "custom-proxy.service",
                        "tunnel_unit": "custom-tunnel.service",
                    },
                }],
            }), encoding="utf-8")
            os.chmod(cfg, 0o600)
            mod = _load_im_picker_with_env({
                "TEGPU_LOCAL_GPUS_CONFIG": str(cfg),
                "TEGPU_LOCAL_PORT": "",
                "TEGPU_LOCAL_BACKEND_PORT": "",
            })
            self.assertEqual(mod.DESKTOP_PORT, 18250)
            self.assertEqual(mod.DESKTOP_BACKEND_PORT, 18249)
            self.assertEqual(mod.DESKTOP_REMOTE_ROOT, "/opt/test-local")
            self.assertEqual(mod.DESKTOP_BACKEND_UNIT, "custom-backend.service")
            self.assertEqual(mod.DESKTOP_PROXY_UNIT, "custom-proxy.service")
            self.assertEqual(mod.DESKTOP_TUNNEL_UNIT, "custom-tunnel.service")
            defaults = mod._desktop_remote_defaults()
            self.assertEqual(defaults["port"], 18250)
            self.assertEqual(defaults["backend_port"], 18249)
            self.assertEqual(defaults["backend_unit"], "custom-backend.service")
            self.assertEqual(defaults["proxy_unit"], "custom-proxy.service")
            self.assertEqual(defaults["remote_root"], "/opt/test-local")

    def test_02_all_remote_scripts_compile_and_have_no_raw_desktop_port_literals(self):
        mod = _load_im_picker_with_env({"TEGPU_LOCAL_GPUS_CONFIG": "/nonexistent/overlay.json"})
        for name in ("_DESKTOP_RELAY_PY", "_DESKTOP_SWITCH_REMOTE_PY", "_DESKTOP_STOP_REMOTE_PY", "_DESKTOP_WAKE_REMOTE_PY"):
            code = getattr(mod, name)
            ast.parse(code)
            self.assertNotIn(":(DESKTOP_PORT - 1)", code, f"Unformatted literal in {name}")
            self.assertNotIn("\"{DESKTOP_PORT}\"", code, f"Unformatted URL in {name}")
            self.assertNotIn("http://127.0.0.1:{DESKTOP_PORT}", code.replace("f\"http://127.0.0.1:{DESKTOP_PORT}", ""), f"Missing f-string prefix in {name}")

    def test_03_wake_remote_script_executes_isolated_with_custom_port_and_units(self):
        mod = _load_im_picker_with_env({"TEGPU_LOCAL_GPUS_CONFIG": "/nonexistent/overlay.json"})
        seen_urls = []

        class _FakeResp:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self, n=-1): return b"{\"ok\": true}"

        def fake_urlopen(url, timeout=10):
            seen_urls.append(str(url))
            return _FakeResp()

        req_json = json.dumps({
            "wait_s": 5,
            "port": 18250,
            "backend_port": 18249,
            "remote_root": "/opt/test-local",
            "backend_unit": "custom-backend.service",
            "proxy_unit": "custom-proxy.service",
        })
        out = io.StringIO()
        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen), \
             mock.patch.object(sys, "stdin", io.StringIO(req_json)), \
             mock.patch.object(sys, "stdout", out):
            with self.assertRaises(SystemExit) as cm:
                exec(compile(mod._DESKTOP_WAKE_REMOTE_PY, "<wake>", "exec"), {"__name__": "__main__"})
            self.assertEqual(cm.exception.code, 0)
        payload = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertTrue(payload["ok"])
        self.assertIn("http://127.0.0.1:18250/health", seen_urls)
        self.assertIn("http://127.0.0.1:18249/health", seen_urls)

    def test_04_stop_remote_script_executes_isolated_with_custom_port_and_units(self):
        mod = _load_im_picker_with_env({"TEGPU_LOCAL_GPUS_CONFIG": "/nonexistent/overlay.json"})
        seen_urls = []
        seen_cmds = []

        def fake_urlopen(url, timeout=2.0):
            seen_urls.append(str(url))
            raise OSError("down")

        def fake_run(cmd, **kw):
            seen_cmds.append(list(cmd))
            r = mock.Mock()
            r.returncode = 0
            r.stdout = "inactive\n"
            return r

        cfg_b64 = base64.b64encode(json.dumps({
            "respect_leases": False,
            "exclude_owner": "",
            "port": 18250,
            "backend_port": 18249,
            "backend_unit": "custom-backend.service",
            "proxy_unit": "custom-proxy.service",
        }).encode("utf-8")).decode("ascii")
        out = io.StringIO()
        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen), \
             mock.patch("socket.create_connection", side_effect=OSError("closed")), \
             mock.patch("subprocess.run", side_effect=fake_run), \
             mock.patch.object(sys, "stdout", out):
            exec(
                compile(mod._DESKTOP_STOP_REMOTE_PY, "<stop>", "exec"),
                {"__name__": "__main__", "_STOP_CFG_B64": cfg_b64},
            )
        payload = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["backend_stopped"])
        self.assertTrue(payload["proxy_stopped"])
        self.assertTrue(any("18250" in u for u in seen_urls))
        self.assertTrue(any("18249" in u for u in seen_urls))
        self.assertTrue(any("custom-backend.service" in c for c in seen_cmds))
        self.assertTrue(any("custom-proxy.service" in c for c in seen_cmds))



    def test_05_stop_remote_script_fallback_without_backend_port_and_custom_remote_root(self):
        mod = _load_im_picker_with_env({"TEGPU_LOCAL_GPUS_CONFIG": "/nonexistent/overlay.json"})
        with tempfile.TemporaryDirectory() as td:
            seen_urls = []
            def fake_urlopen(url, timeout=2.0):
                seen_urls.append(str(url))
                raise OSError("down")
            def fake_run(cmd, **kw):
                r = mock.Mock()
                r.returncode = 0
                r.stdout = "inactive\n"
                return r
            cfg_b64 = base64.b64encode(json.dumps({
                "port": 18250,
                "remote_root": td,
            }).encode("utf-8")).decode("ascii")
            out = io.StringIO()
            old_bp = os.environ.pop("TEGPU_LOCAL_BACKEND_PORT", None)
            try:
                with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen), \
                     mock.patch("socket.create_connection", side_effect=OSError("closed")), \
                     mock.patch("subprocess.run", side_effect=fake_run), \
                     mock.patch.object(sys, "stdout", out):
                    exec(
                        compile(mod._DESKTOP_STOP_REMOTE_PY, "<stop-fallback>", "exec"),
                        {"__name__": "__main__", "_STOP_CFG_B64": cfg_b64},
                    )
            finally:
                if old_bp is not None:
                    os.environ["TEGPU_LOCAL_BACKEND_PORT"] = old_bp
            payload = json.loads(out.getvalue().strip().splitlines()[-1])
            self.assertTrue(payload["ok"])
            self.assertTrue(any("18249" in u for u in seen_urls))
            self.assertIn("_cfg.get(\"remote_root\")", mod._DESKTOP_STOP_REMOTE_PY)


if __name__ == "__main__":
    unittest.main()

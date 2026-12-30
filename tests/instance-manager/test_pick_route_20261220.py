import json
import os
import sys as _im_sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_IM_ROOT = Path(__file__).resolve().parents[2] / "instance-manager"
for _p in (str(_IM_ROOT), str(_IM_ROOT / "cli")):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import tegpu_launcher as app


class PickRoute(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.calls = []
        self.picker_calls = []
        self.patches = [
            patch.object(Path, "home", return_value=self.root),
            patch.object(app, "_exec_or_run", side_effect=lambda argv, env: self.calls.append((argv[0], list(argv), dict(env)))),
            patch.dict(os.environ, {
                "TESOLO_WINDOW_PID": "4242",
                "TESOLO_WINDOW_TOKEN": "leaked",
                "TE_IM_WARM_ONLY": "1",
                "TEGPU_PICKER_BIN": "",
            }, clear=False),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def script(self, rel, body="#!/bin/sh\n# TEGPU-NATIVE-COLAB-BACKEND\n"):
        target = self.root / (".local/bin/" + rel if "/" not in rel else rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body, encoding="utf-8")
        target.chmod(0o755)
        return target

    def picker(self, results):
        def fake(exe, tail, env, result_file=None):
            self.picker_calls.append((exe, list(tail), dict(env)))
            return results.pop(0) if results else {"ok": False, "cancelled": True}
        return patch.object(app, "_run_picker", side_effect=fake)

    def test_bundled_im_picker_resolved_first(self):
        mgr = app.native_manager()
        self.assertIsNotNone(mgr)
        self.assertEqual(Path(mgr).name, "im_picker.py")
        out = self.root / "r.json"
        app.main(["pick", "--for", "teharness", "--result-file", str(out)])
        exe, argv, env = self.calls[-1]
        self.assertEqual(Path(exe).name, "im_picker.py")
        self.assertEqual(argv[1:], ["--action", "popup", "--result-file", str(out)])
        self.assertEqual(env["TE_IM_FOR_TEHARNESS"], "1")
        self.assertEqual(env["TE_STANDALONE_IM"], "1")
        self.assertNotIn("TESOLO_WINDOW_PID", env)
        self.assertNotIn("TE_IM_WARM_ONLY", env)

    def test_default_and_embedded_use_same_native_manager(self):
        companion = self.script("te-colab-manager")
        with patch.object(app, "native_manager", return_value=str(companion)):
            for args in ([], ["launch"]):
                app.main(args)
                self.assertEqual(self.calls[-1][1], [str(companion), "colab"])
                self.assertEqual(self.calls[-1][2]["TE_IM_FOR_TEHARNESS"], "1")
            app.main(["pick", "--for", "teharness", "--result-file", str(self.root / "r.json")])
            self.assertEqual(self.calls[-1][0], str(companion))
            with patch.object(app, "choose", return_value=None) as choose:
                app.main(["launch", "--apps"])
                choose.assert_called_once()

    def test_default_picker_loop_cancelled(self):
        for args in ([], ["launch"]):
            with self.picker([{"ok": False, "cancelled": True}]):
                self.assertEqual(app.main(args), 0)
            exe, tail, env = self.picker_calls[-1]
            self.assertEqual(Path(exe).name, "im_picker.py")
            self.assertEqual(tail, [])
            self.assertEqual(env["TE_STANDALONE_IM"], "1")
            self.assertEqual(env["TE_IM_APPS"], "1")
            self.assertEqual(env["TEGPU_NATIVE_DISPATCH"], "1")
            self.assertEqual(env["TE_IM_FOR_TEHARNESS"], "1")
            self.assertNotIn("TESOLO_WINDOW_PID", env)
            self.assertNotIn("TE_IM_WARM_ONLY", env)
        self.assertEqual(self.calls, [])

    def test_solo_colab_picker_loop_no_shared_menu(self):
        with self.picker([{"ok": False, "cancelled": True}]):
            self.assertEqual(app.main(["solo", "colab"]), 0)
        exe, tail, env = self.picker_calls[-1]
        self.assertEqual(Path(exe).name, "im_picker.py")
        self.assertEqual(env["TE_STANDALONE_IM"], "1")
        self.assertEqual(env["TE_IM_APPS"], "1")
        self.assertNotIn("TE_IM_FOR_TEHARNESS", env)

    def test_picker_loop_open_app_solo(self):
        tesolo = self.script("tesolo")
        with self.picker([{"ok": True, "open_app": "solo"}]):
            app.main([])
        exe, argv, env = self.calls[-1]
        self.assertEqual(argv, [str(tesolo)])
        self.assertNotIn("TE_STANDALONE_IM", env)
        self.assertNotIn("TE_IM_APPS", env)

    def test_picker_loop_open_app_harness(self):
        teharness = self.script("teharness")
        with self.picker([{"ok": True, "open_app": "harness"}]):
            app.main([])
        exe, argv, env = self.calls[-1]
        self.assertEqual(argv, [str(teharness), "tui"])

    def test_picker_loop_open_provider_loops_back(self):
        with patch.object(app.subprocess, "call", return_value=0) as call:
            with self.picker([{"ok": True, "open_provider": "rentals"},
                              {"ok": False, "cancelled": True}]):
                self.assertEqual(app.main([]), 0)
        self.assertEqual(call.call_args[0][0],
                         [str(app.PROGRAM), "rentals", "--open", "solo"])
        self.assertEqual(len(self.picker_calls), 2)

    def test_picker_loop_open_provider_vast(self):
        with patch.object(app.subprocess, "call", return_value=0) as call:
            with self.picker([{"ok": True, "open_provider": "vast"},
                              {"ok": False, "cancelled": True}]):
                self.assertEqual(app.main([]), 0)
        self.assertEqual(call.call_args[0][0],
                         [str(app.PROGRAM), "rentals", "--open", "solo", "--vendor", "vast"])
        self.assertEqual(len(self.picker_calls), 2)

    def test_picker_loop_instance_managed(self):
        with self.picker([{"ok": True, "instance": {"target": "managed",
                                                    "managed_id": "rental-abc123"}}]):
            app.main([])
        exe, argv, env = self.calls[-1]
        self.assertEqual(argv, [str(app.PROGRAM), "managed", "join",
                                "rental-abc123", "--open", "solo"])

    def test_picker_loop_instance_local(self):
        tesolo = self.script("tesolo")
        instance = {"slot": 1, "base_url": "http://127.0.0.1:18110/v1",
                    "target": "g4", "preset_id": "preset-1",
                    "allocation_id": "alloc-1", "model": "qwen4",
                    "model_family": "qwen4-base", "instance_slots": 2,
                    "ctx": 32768, "slots": 4, "idle_timeout": 15,
                    "output_limit": 4096}
        with self.picker([{"ok": True, "instance": instance}]):
            app.main([])
        exe, argv, env = self.calls[-1]
        self.assertEqual(argv, [str(tesolo)])
        self.assertEqual(env["HERMES_INSTANCE_ENDPOINT"], "http://127.0.0.1:18110/v1")
        self.assertEqual(env["HERMES_INSTANCE_SLOT"], "1")
        self.assertEqual(env["HERMES_INSTANCE_TARGET"], "g4")
        self.assertEqual(env["HERMES_INSTANCE_PRESET"], "preset-1")
        self.assertEqual(env["HERMES_INSTANCE_MODEL"], "qwen4")
        self.assertEqual(env["HERMES_INSTANCE_MODEL_FAMILY"], "qwen4-base")
        self.assertEqual(env["HERMES_INSTANCE_WINDOWS"], "2")
        self.assertEqual(env["HERMES_INSTANCE_CTX"], "32768")
        self.assertEqual(env["HERMES_INSTANCE_SLOTS"], "4")
        self.assertEqual(env["HERMES_INSTANCE_IDLE_TIMEOUT"], "15")
        self.assertEqual(env["HERMES_INSTANCE_OUTPUT_LIMIT"], "4096")
        self.assertEqual(env["TESOLO_ALLOCATION_ID"], "alloc-1")
        self.assertIn("TESOLO_WINDOW_PID", env)
        self.assertNotIn("TE_STANDALONE_IM", env)

    def test_picker_loop_error_returns_1(self):
        with self.picker([{"ok": False, "error": "boom"}]):
            self.assertEqual(app.main([]), 1)

    def test_run_picker_reads_result_file(self):
        seen = {}

        def fake_call(cmd, env=None):
            seen["cmd"] = list(cmd)
            rf = cmd[cmd.index("--result-file") + 1]
            Path(rf).write_text(json.dumps({"ok": True, "cancelled": True}) + "\n",
                                encoding="utf-8")
            return 0

        with patch.object(app.subprocess, "call", side_effect=fake_call):
            res = app._run_picker("im_picker.py", [], {})
        self.assertEqual(res, {"ok": True, "cancelled": True})
        self.assertEqual(seen["cmd"][1:3], ["-EsB", "im_picker.py"])
        self.assertIn("--action", seen["cmd"])
        self.assertIn("popup", seen["cmd"])
        self.assertFalse(Path(seen["cmd"][seen["cmd"].index("--result-file") + 1]).exists())

    def test_pick_rejects_bad_arguments_and_missing_manager(self):
        with self.assertRaises(ValueError):
            app.main(["pick", "--for", "invalid", "--result-file", str(self.root / "r.json")])
        with self.assertRaises(ValueError):
            app.main(["pick", "--result-file", "relative.json"])
        with patch.object(app, "native_manager", return_value=None):
            with self.assertRaises(ValueError):
                app.main(["pick", "--for", "teharness", "--result-file", str(self.root / "r.json")])


if __name__ == "__main__":
    unittest.main()

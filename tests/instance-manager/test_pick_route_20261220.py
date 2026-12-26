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

    def test_default_direct_picker(self):
        for args in ([], ["launch"]):
            app.main(args)
            self.assertEqual(Path(self.calls[-1][0]).name, "im_picker.py")
            self.assertEqual(self.calls[-1][1][1:], ["--action", "popup"])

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

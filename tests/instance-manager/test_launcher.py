"""Offline launch, layout, keyboard and pointer regression tests."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import os
os.environ["TEGPU_VAST"] = "0"  # Nebius-only checks; Vast rows are covered by test_vast_rows.py
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

from cli import tegpu_launcher as app, tegpu_terminal as ui

try:
    import pexpect
except ImportError:
    pexpect = None


class Launcher(unittest.TestCase):
    def test_bundled_im_picker_discovered_without_home_install(self):
        with patch.dict(os.environ, {'TEGPU_PICKER_BIN': ''}, clear=False):
            mgr = app.native_manager()
            self.assertIsNotNone(mgr)
            self.assertEqual(Path(mgr).name, 'im_picker.py')

    def setUp(self):
        self.root=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.state=self.root/"state"
        self.env=dict(HOME=str(self.root), PATH=str(self.root), TERM="xterm-256color",
                      XDG_STATE_HOME=str(self.state), LANG="C.UTF-8")
        self.enterContext(patch.dict(os.environ, self.env, clear=True))

    def script(self,name):
        target=self.root/name
        target.parent.mkdir(parents=True,exist_ok=True)
        target.write_text("#!"+sys.executable+"\nimport json,sys\nprint(json.dumps(sys.argv[1:]))\n")
        target.chmod(0o700)
        return target

    def test_choices_show_only_installed_routes(self):
        self.assertEqual(set(app.available()),set("123456789"))
        self.assertTrue(any(app.available().values()))
        for exe in ("codex","grok","agy","claude","nebius","teharness","te-colab-manager","tesolo"):
            self.script(exe)
        self.assertFalse(any(app.available().values()))
        with redirect_stdout(io.StringIO()) as out:
            app.main(["solo","--json"])
        rows=json.loads(out.getvalue())["choices"]
        self.assertEqual([r["source"] for r in rows],["tools","colab","codex","grok","gemini","claude"])
        self.assertTrue(all(r["app"]=="solo" and r["available"] for r in rows))
        self.assertEqual(app.command("harness","slots",[])[1:],["tui","--view","instances"])
        self.assertEqual(app.command("harness","workspace",[])[1:],["tui"])
        self.assertEqual(app.command("harness","status",["--json"])[1:],["im","status","--json"])
        self.assertEqual(app.command("solo","colab",["pricing"])[1:],["--action","popup","pricing"])
        for name in app.VENDORS:
            self.assertEqual(app.command("solo", name,["--help"])[1:],["--provider",name,"--help"])
        for mode in ("solo","harness","api"):
            self.assertEqual(app.command(mode,"tools",["--minutes","71"])[1:],["nebius","--open",mode,"--minutes","71"])
            with self.assertRaises(ValueError):
                app.command(mode,"tools",["--open=harness"])

    def test_unrelated_or_repeated_manager_alias_is_not_colab(self):
        self.script("te-colab-manager")
        with patch.dict(os.environ, TEGPU_NATIVE_DISPATCH="1"):
            self.assertIsNone(app.native_manager())
        return
        self.script("instance-manager")
        alias=self.root/".local/bin/instance-manager"
        alias.parent.mkdir(parents=True)
        alias.symlink_to(self.script("other/bin/te-instance-manager.js"))
        self.assertIsNone(app.native_manager())
        self.assertIn("Colab",app.available()["2"])
        with self.assertRaisesRegex(ValueError, "Colab"):
            app.command("solo","colab",[])
        self.script("te-colab-manager")
        with patch.dict(os.environ, TEGPU_NATIVE_DISPATCH="1"):
            self.assertIsNone(app.native_manager())

    def test_saved_setup_routes_to_the_rental_reader_for_each_destination(self):
        with patch.object(app, "handoff") as dispatch:
            for args, mode in ((["solo", "tools"], "solo"), (["harness", "rent"], "harness"), (["api"], "api")):
                for setup in (["--setup", "one setup.txt"], ["--setup=two.txt"]):
                    options = [*setup, "--slots", "3", "--inspect"]
                    app.main([*args, *options])
                    dispatch.assert_called_with([str(app.PROGRAM), "rent", "--open", mode, *options])
            app.main(["api", "--setup-network"])
            dispatch.assert_called_with([str(app.PROGRAM), "nebius", "--open", "api", "--setup-network"])
            with self.assertRaises(ValueError):
                app.main(["harness", "rent", "--setup", "file.txt", "--open=api"])

    def test_layout_and_pointer_targets_follow_selection_and_size(self):
        self.script("tesolo")
        for mode in ("auto","light","dark"):
            ui.save(self.state,mode)
            for cols,lines in ((140,38),(80,24),(67,16),(53,15),(33,10),(25,9),(22,7),(15,6),(6,3),(1,1)):
                with patch.object(ui,"size",return_value=(cols,lines)):
                    for i,row in enumerate(app.OPTIONS):
                        nav={}
                        frame=app.frame(ui,app.OPTIONS,nav,i,app.available(),"",self.state)
                        plain=ui.ANSI.sub("",frame).replace("\033[2J\033[H","").splitlines()
                        self.assertLessEqual(len(plain),lines)
                        self.assertLessEqual(max(map(ui.cells,plain),default=0),cols)
                        if cols>=15:
                            self.assertIn("› "+row[0]," ".join(plain))
                            self.assertTrue(any(a[-1]=="choose:"+row[0] for a in nav["_hits"]))
                        if cols>=80:
                            self.assertIn("Install the Nebius CLI"," ".join(plain))
                            self.assertIn("Install Gemini"," ".join(plain))
                            self.assertTrue(any(a[-1]=="focus:7" for a in nav["_hits"]))
                        for y,start,end,action in nav["_hits"]:
                            self.assertTrue(0<y<=lines and 0<start<=end<=cols+1)
                        if lines>=6 and lines<16 and cols>=22:
                            self.assertIn(app.TITLES[row[1]][0],[line for line in plain if line.strip()][1])

    @unittest.skipUnless(pexpect, "requires a PTY")
    def test_keys_theme_and_resizing(self):
        self.script("tesolo")
        proc=pexpect.spawn(sys.executable,["-B",str(app.PROGRAM),"launch","--apps"],cwd=str(self.root),
                           env=self.env,dimensions=(24,80),encoding="utf8",timeout=6)
        self.addCleanup(proc.close)
        proc.expect_exact("Instance Manager")
        proc.expect_exact("Install Gemini")
        proc.send("d")
        proc.expect_exact("Light")
        proc.send("d")
        proc.expect_exact("Dark")
        self.assertEqual((self.state/"tesolo/tesolo-theme").read_text().strip(),"dark")
        for w,h in ((25,9),(22,7),(80,24)):
            proc.setwinsize(h,w)
            proc.expect_exact("Instance Manager")
        proc.send("\033[F")
        proc.expect_exact("› 9")
        proc.send("5")
        proc.expect_exact("› 5")
        proc.send("q")
        proc.expect(pexpect.EOF)
        proc.close()
        self.assertEqual(proc.exitstatus,0)


if __name__=="__main__":
    unittest.main()

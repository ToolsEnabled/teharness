"""Portable command tests in an isolated home without editors or model calls."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import tesolo_commands as native


class Commands(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home=Path(temp.name)
        env=patch.dict(os.environ,{"HOME":str(self.home),"USERPROFILE":str(self.home)},clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.root=self.home/"agents"
        self.original=self.home/"original"
        self.original.mkdir()
        self.root.mkdir()
        for name in ("Beta","a project",".hidden"):
            path=self.root/name
            path.mkdir()
            (path/"AGENTS.md").write_text("Instructions for "+name,encoding="utf8")
        (self.root/"empty").mkdir()
        self.state={}

    def build(self,**kwargs):
        return native.Commands("chat",workspace=self.state.get("workspace",self.original),state=self.state,**kwargs)

    def submit(self,text,**args):
        result=self.build().command(text,**args)
        self.assertIsInstance(result,native.CommandResult)
        self.state.update(result.changes)
        json.dumps(self.state)
        return result.message

    def test_portable_surface_has_no_private_load(self):
        with patch.object(native,"_private_services",side_effect=AssertionError("optional service import")):
            cmds=native.available_commands(False,True)
            self.assertIn("/depth",cmds)
            self.assertNotIn("/depth",native.available_commands(False,False))
            self.assertIsInstance(native.available_help(False,True),tuple)
            self.assertIn("/project-list",cmds)
            for raw in ("message","/what","/unknown-something","/project-list/folder"):
                self.assertIsNone(self.build().command(raw))

    def test_switch_by_name_number_and_back(self):
        listing=self.submit("/project-list")
        self.assertIn("1. a project",listing)
        self.assertIn("2. Beta",listing)
        self.assertNotIn(".hidden",listing)
        self.assertNotIn("empty",listing)
        self.submit("/proj 1")
        self.assertEqual(self.build().instructions(),"Instructions for a project")
        self.assertIn("current",self.submit("/project list"))
        self.submit("/project Beta")
        self.assertEqual(self.build().instructions(),"Instructions for Beta")
        self.submit('/project "a project"')
        self.submit("/project off")
        self.assertFalse(self.build().instructions())
        self.assertEqual(Path(self.state["workspace"]),self.original)

    def test_absolute_project_and_workspace_guard(self):
        self.submit("/project "+str(self.root/"Beta"))
        self.assertFalse(native.Commands("id",workspace=self.original,state=self.state).instructions())
        with self.assertRaises(ValueError):
            self.submit("/project ../outside")
        with self.assertRaises(ValueError):
            self.submit("/project 100")
        with self.assertRaises(ValueError):
            self.submit("/project off",busy=True)
        self.assertIn("Beta",self.submit("/project",busy=True))

    def test_edit_status_view_and_terminal_safety(self):
        path=self.original/"AGENTS.md"
        path.write_bytes(b"Read this\n\x1b[31mStay safe")
        self.assertIn("SHA-256",self.submit("/amend status"))
        self.assertNotIn("\x1b",self.submit("/agentsmd view"))
        with patch.object(native,"_editor",return_value=["editor","--wait"]),patch.object(native,"CommandJob") as job:
            self.build().command("/agents.md edit")
            self.assertEqual(job.call_args.args[0],["editor","--wait",str(path)])
            self.assertTrue(job.call_args.kwargs["interactive"])
        with self.assertRaises(ValueError):
            self.submit("/agents.md",busy=True)
        self.assertTrue(self.build(simulation=True).command("/agents.md").message.startswith("Simulation"))

    def test_links_never_read_as_instructions(self):
        try:
            (self.root/"shortcut").symlink_to(self.original,target_is_directory=True)
            (self.original/"AGENTS.md").symlink_to(self.root/"Beta"/"AGENTS.md")
        except OSError:
            self.skipTest("Symbolic links unavailable")
        self.assertNotIn("shortcut",self.submit("/project-list"))
        for cmd in ("/agents.md view","/agents.md edit","/project shortcut"):
            with self.assertRaises(ValueError):
                self.submit(cmd)

    def test_profile_auto_and_custom_depth(self):
        window=SimpleNamespace(record=lambda:{"depth":3})
        self.assertEqual(self.build().depth(),1)
        self.assertEqual(self.build(window=window).depth(),3)
        self.submit("/depth 16")
        self.assertEqual(self.build(window=window).depth(),16)
        self.submit("/depth auto")
        self.assertIsNone(self.build(window=window).depth())
        self.submit("/depth preset")
        self.assertEqual(self.build(window=window).depth(),3)
        self.assertIsNone(self.build(local=False).depth())
        for arg in ("0","17","-1","1.5","abc"):
            with self.assertRaises(ValueError):
                self.submit("/depth "+arg)
        with self.assertRaises(ValueError):
            self.build(local=False).command("/depth 2")

    def test_editor_command_never_invokes_shell(self):
        with patch.dict(os.environ,{"EDITOR":'editor --wait "a b"'}),patch("shutil.which",return_value="/fake"):
            self.assertEqual(native._editor(),["editor","--wait","a b"])


class Job(unittest.TestCase):
    def test_receives_one_checked_result(self):
        with patch.object(subprocess,"Popen") as spawn:
            child=spawn.return_value
            child.poll.side_effect=[None,0]
            job=native.CommandJob(["fake"],lambda code,raw:native.CommandResult(raw))
            self.assertFalse(spawn.call_args.kwargs["shell"])
            spawn.call_args.kwargs["stdout"].write(b"complete")
            self.assertIsNone(job.poll())
            self.assertEqual(job.poll().message,"complete")
            self.assertEqual(job.poll().message,"complete")
            job.close()

    def test_cancel_ignores_late_success(self):
        with patch.object(subprocess,"Popen") as spawn:
            child=spawn.return_value
            child.poll.side_effect=[None,0]
            job=native.CommandJob(["fake"],lambda *_:self.fail("Late callback"))
            job.cancel()
            self.assertIn("cancelled",job.poll().message)
            self.assertFalse(job.poll().changes)
            child.terminate.assert_called_once()

    def test_cleanup_on_failed_launch_and_timeout(self):
        with patch.object(subprocess,"Popen",side_effect=OSError("missing")) as spawn:
            with self.assertRaises(OSError):
                native.CommandJob(["fake"],lambda *_:None)
            self.assertTrue(spawn.call_args.kwargs["stdout"].closed)
        with patch.object(subprocess,"Popen") as spawn:
            child=spawn.return_value
            child.poll.return_value=None
            child.wait.side_effect=[subprocess.TimeoutExpired("fake",1),0]
            job=native.CommandJob(["fake"],lambda *_:None)
            job.close()
            child.kill.assert_called_once()


if __name__=="__main__":
    unittest.main()

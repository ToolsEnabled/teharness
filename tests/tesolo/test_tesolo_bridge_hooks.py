"""Test CLI session hooks through a real, isolated TESolo stdio tool server."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import tesolo_hooks as hooks
from tesolo_providers import Provider, ProviderTurn, tools_bridge
from test_tesolo_providers import FIXTURE


class BridgeHooksTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.root = self.home / "project"
        self.root.mkdir()
        (self.root / "fixture.txt").write_text("Test file data")
        env = dict(HOME=str(self.home), PATH=str(self.home), FAKE_DIR=str(self.home),
                   FAKE_CASE="real-bridge", LANG="C.UTF-8")
        settings = patch.dict(os.environ, env, clear=True)
        settings.start()
        self.addCleanup(settings.stop)
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.bridge = tools_bridge("minimal", self.root)

    def rules(self, *commands):
        for command in commands:
            hooks.command(self.db, "scope", command)
        return hooks.snapshot(self.db, "scope")

    def request(self, bridge, method="workspace_read_file", args=None):
        data = dict(id=1,jsonrpc="2.0",method="tools/call",
                    params=dict(name=method,arguments={"path":"fixture.txt"} if args is None else args))
        return subprocess.run([bridge["command"],*bridge["args"]],text=True,input=json.dumps(data)+"\n",
                              cwd=self.root,timeout=6,capture_output=True)

    def result(self, bridge, *args):
        proc = self.request(bridge,*args)
        self.assertEqual(proc.returncode,0,proc.stderr)
        return json.loads(proc.stdout)["result"]

    def test_snapshot_bound_to_workspace_and_cleaned_even_on_failure(self):
        active = self.rules("add before workspace_write_file block changes disabled",
                            "add prompt prompt-only", "add turn turn-only",
                            "add after workspace_* note checked {tool} {status}")
        with self.assertRaisesRegex(RuntimeError,"test failure"):
            with hooks.tool_bridge(self.bridge,active,self.root) as server:
                self.assertNotIn("changes disabled",str(server))
                path = Path(server["args"][1].split(":",1)[1])
                self.assertEqual(path.stat().st_mode & 0o777,0o600)
                self.assertEqual(path.parent.stat().st_mode & 0o777,0o700)
                for private in ("prompt-only","turn-only","Test file data"):
                    self.assertNotIn(private,path.read_text())
                self.rules("remove 1")
                for _ in range(2):
                    result = self.result(server,"workspace_write_file",dict(path="new.txt",content="denied"))
                    self.assertTrue(result["isError"])
                    self.assertIn("changes disabled",str(result))
                    self.assertFalse((self.root/"new.txt").exists())
                self.assertIn("checked workspace_read_file success",str(self.result(server)))
                self.assertIn("checked workspace_read_file error",str(self.result(server,"workspace_read_file",dict(path="missing"))))
                other = dict(server,args=[*server["args"][:-1],str(self.home)])
                self.assertNotEqual(self.request(other).returncode,0)
                path.write_text("[]")
                self.assertNotEqual(self.request(server).returncode,0)
                raise RuntimeError("test failure")
        self.assertFalse(path.parent.exists())
        self.assertNotEqual(self.request(server).returncode,0)

    def test_no_registration_without_active_tool_rules(self):
        quiet=self.rules("add prompt local", "add turn done", "add before * block inactive", "disable 3")
        active=self.rules("enable 3")
        with patch.object(tempfile,"TemporaryDirectory",side_effect=AssertionError("unnecessary snapshot")):
            for bridge, rules in ((None,active),(self.bridge,None),(self.bridge,quiet),(self.bridge,hooks.Hooks())):
                with hooks.tool_bridge(bridge,rules,self.root) as server:
                    self.assertIs(server,bridge)

    def test_execution_checks_preserve_minimal_scope(self):
        rules=self.rules("add before workspace_read_file exec true")
        with hooks.tool_bridge(self.bridge,rules,self.root) as server:
            reply=self.result(server)
            self.assertTrue(reply["isError"])
            self.assertIn("workspace_exec sandbox",str(reply))
            self.assertNotIn("Test file data",str(reply))

    def test_snapshot_on_all_provider_paths(self):
        rules=self.rules("add before workspace_read_file block fixture-only",
                         "add after workspace_read_file note updated {status}", "add turn native-only")
        for cli in ("codex","grok","gemini","agy","claude"):
            with self.subTest(cli=cli):
                exe=self.home/cli
                exe.write_text(FIXTURE)
                exe.chmod(0o700)
                provider=Provider("gemini" if cli=="agy" else cli,cli,cli,str(exe),self.root,timeout=6)
                events=[]
                turn=ProviderTurn(provider,None,"fixture turn",lambda *e: events.append(e),"minimal")
                turn.hooks=rules
                turn.run()
                self.assertEqual(events[-1][0],"done",events)
                row=json.loads((self.home/"log").read_text().splitlines()[-1])
                self.assertNotIn("fixture-only",str(row["servers"]))
                self.assertNotIn("native-only",str(row))
                self.assertTrue(row["probe"]["read"]["isError"])
                self.assertIn("fixture-only",str(row["probe"]["read"]))
                self.assertNotIn("Test file data",str(row))
                self.assertFalse(Path(row["servers"][0]["args"][1].split(":",1)[1]).exists())

    def test_resume_uses_current_rules(self):
        exe=self.home/"claude"
        exe.write_text(FIXTURE)
        exe.chmod(0o700)
        provider=Provider("claude","Claude","claude",str(exe),self.root,timeout=6)
        saved=None
        for change in ("add after workspace_read_file note first", "edit 1 after workspace_read_file note second", "disable 1"):
            events=[]
            turn=ProviderTurn(provider,saved,"fixture turn",lambda *e: events.append(e),"on")
            turn.hooks=self.rules(change)
            turn.run()
            self.assertEqual(events[-1][0],"done",events)
            saved=events[-1][1]["provider"]
        replies=[json.loads(line)["probe"]["read"] for line in (self.home/"log").read_text().splitlines()]
        self.assertEqual(replies[0]["content"][-1]["text"],"first")
        self.assertEqual(replies[1]["content"][-1]["text"],"second")
        self.assertEqual(len(replies[2]["content"]),1)
        self.assertIn("Test file data",str(replies[2]))


if __name__=="__main__":
    unittest.main()

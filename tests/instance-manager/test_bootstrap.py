"""Offline tests for local installs and npm bin links in isolated, temporary homes."""
from __future__ import annotations
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest


ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
SCRIPT = ROOT/"bootstrap/install.sh"
MANAGERS = ("instance-manager", "te-instance-manager")
CLIENTS = ()
ALL = MANAGERS + CLIENTS


def signature(path):
    return (path.lstat().st_ino, path.read_bytes(), os.readlink(path) if path.is_symlink() else None)


def script(path, command):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text("#!/bin/sh\n"+command+"\n")
    path.chmod(0o700)


class BootstrapTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.home = self.work/"fresh home"
        self.home.mkdir()
        self.bindir = self.home/".local/bin"
        self.dest = self.home/".local/share/tegpu"
        self.homeconfig = self.home/".config/tegpu/config.json"
        tools = self.work/"tools"
        tools.mkdir()
        (tools/"python3").symlink_to(sys.executable)
        self.env = {
            "HOME":str(self.home), "PATH":str(tools)+os.pathsep+os.defpath,
            "LANG":"C.UTF-8", "PYTHONDONTWRITEBYTECODE":"1",
            "npm_config_offline":"true", "npm_config_audit":"false", "npm_config_fund":"false",
            "npm_config_update_notifier":"false", "npm_config_cache":str(self.work/"cache"),
        }

    def command(self, *args, env=None, fail=False, stdin=None, cwd=None):
        result = subprocess.run(args,cwd=cwd or self.work,env={**self.env,**(env or {})},
                                text=True,input=stdin,capture_output=True,timeout=120)
        self.assertEqual(result.returncode==0, not fail,
                         f"{args!r} returned {result.returncode} {result.stderr[-800:]}")
        return result.stderr if fail else result.stdout

    def call(self, *args, **options):
        return self.command("bash",SCRIPT,*args,**options)

    def links(self, folder):
        env = {"PATH":str(folder)+os.pathsep+self.env["PATH"]}
        for name in ALL:
            self.assertTrue(os.access(folder/name,os.X_OK))
            help_text = self.command(name,"--help",env=env)
            if name in MANAGERS:
                self.assertIn("launch",help_text)
                modes = json.loads(self.command(name,"launch","--json",env=env))["choices"]
                self.assertTrue({"solo","harness","api"} <= {row["app"] for row in modes})
        self.assertIn("--open",self.command("te-instance-manager","api","--help",env=env))
        self.assertIn("--model",self.command("te-instance-manager","rent","--help",env=env))
        script(folder/"teharness",'printf "workspace %s\\n" "$*"')
        self.assertIn("workspace tui",self.command("instance-manager","harness",env=env))

    def profile_requests(self, expected=None):
        # Select a profile as the client would. Replace the request and the CLI
        # process locally so the test only examines the final argument vector.
        probe = """
import sys
from unittest.mock import patch
from subprocess import CompletedProcess
sys.path.insert(0,sys.argv[1])
import tegpu_nebius as provider
def record(*args):
    with patch.object(provider.subprocess, "run", return_value=CompletedProcess([],0,"{}","")) as request:
        provider.cloud("compute","instance","list","--all")
        cmd = request.call_args.args[0]
        print(cmd[cmd.index("--profile")+1] if "--profile" in cmd else "<active>")
provider.run = record
if sys.argv[2]:
    provider.main(["--live","--json"])
provider.main(["--profile","explicit-choice","--live","--json"])
if sys.argv[2]:
    provider.main(["--live","--json"])
"""
        actual = self.command(sys.executable, "-ISB", "-c", probe, self.dest/"current/cli", expected or "")
        self.assertEqual(actual.splitlines(), [expected,"explicit-choice",expected] if expected else ["explicit-choice"])

    def test_unrelated_provider_survives_bad_nebius_setting(self):
        self.call()
        profile = self.homeconfig.parent/"nebius-profile"
        profile.parent.mkdir(parents=True,exist_ok=True)
        profile.write_text("invalid profile\n")
        profile.chmod(0o600)
        before = signature(profile)
        self.assertIn("--model",self.command(self.bindir/"te-instance-manager","rent","--help"))
        self.assertIn("choices",json.loads(self.command(self.bindir/"instance-manager","launch","--json")))
        self.profile_requests()
        self.assertEqual(signature(profile),before)

    def test_fresh_install_shell_discovery_and_rollback(self):
        self.command(SCRIPT,"--verify-source")
        self.assertFalse(self.dest.exists())
        self.call()
        self.call("--check")
        self.links(self.bindir)
        self.assertFalse((self.homeconfig.parent/"nebius-profile").exists())
        self.profile_requests("<active>")
        for name in ALL:
            self.assertIn(str(self.bindir/name),self.command("bash","--noprofile","--norc","-c",
                'eval "$("$1" --env)" && command -v "$2"', "clean-shell",SCRIPT,name))
        for dotfile in (".profile",".bashrc",".zshrc"):
            self.assertFalse((self.home/dotfile).exists())
        previous = {name:signature(self.bindir/name) for name in ALL}
        self.call()
        self.assertEqual(previous,{name:signature(self.bindir/name) for name in ALL})
        self.assertTrue((self.dest/"cli/te-instance-manager").samefile(self.bindir/"instance-manager"))
        self.command(self.dest/"current/bootstrap/install.sh","--rollback")
        self.assertFalse((self.dest/"current").is_symlink())
        self.assertFalse(any((self.bindir/name).is_symlink() for name in ALL))
        self.assertTrue((self.bindir/"teharness").exists())
        self.call("--rollback",fail=True)

    def test_existing_wrappers_and_settings_unchanged(self):
        script(self.bindir/"instance-manager", "echo dedicated-manager")
        script(self.work/"external", "echo external")
        self.homeconfig.parent.mkdir(parents=True)
        self.homeconfig.write_text('{"api_token":"test-only"}\n')
        profile = self.homeconfig.parent/"nebius-profile"
        profile.write_text("selected-local\n")
        profile.chmod(0o600)
        protected = [self.bindir/name for name in ("instance-manager",)]+[self.homeconfig,profile]
        old = {path:signature(path) for path in protected}
        self.call()
        self.assertIn("dedicated-manager",self.command(self.bindir/"instance-manager"))
        self.profile_requests("selected-local")
        self.assertIn("launch",self.command(self.bindir/"te-instance-manager","--help"))
        self.call("--check")
        self.assertEqual(old,{path:signature(path) for path in protected})
        self.call("--rollback")
        self.assertEqual(old,{path:signature(path) for path in protected})
        self.assertFalse((self.bindir/"te-instance-manager").is_symlink())

    def test_old_installer_alias_and_dedicated_launcher(self):
        self.bindir.mkdir(parents=True)
        (self.dest/"cli").mkdir(parents=True)
        (self.dest/"server").mkdir()
        for name in ("cli/te-instance-manager","cli/tegpu_nebius.py","server/tegpu_server.py"):
            shutil.copyfile(ROOT/name,self.dest/name)
        old = self.dest/"cli/te-instance-manager"
        primary = self.bindir/"te-instance-manager"
        primary.symlink_to(old)
        custom = self.bindir/"instance-manager"
        script(custom,'echo "dedicated $*"')
        marker = signature(custom)
        self.call()
        self.assertNotEqual(primary.resolve(),old)
        self.assertIn("dedicated colab",self.command(custom,"colab"))
        self.call("--rollback")
        self.assertEqual(primary.resolve(),old)
        self.assertEqual(signature(custom),marker)

    def test_release_change_failure_and_prior_state(self):
        self.call()
        current = self.dest/"current"
        first = current.resolve()
        marker = self.dest/"state"/"existing-session"
        marker.write_text("preserve")
        source = self.work/"local release"
        shutil.copytree(ROOT,source,ignore=shutil.ignore_patterns("__pycache__",".git","node_modules","state"))
        env = {"TEGPU_SOURCE":str(source)}
        host = source/"cli/tegpu_host.py"
        broken = source/"cli/offline-fixture.py"
        host.rename(broken)
        self.assertIn("tegpu_host.py",self.call(env=env,fail=True))
        self.assertEqual(current.resolve(),first)
        broken.rename(host)
        launcher = source/"cli/tegpu_launcher.py"
        original = launcher.read_text()
        launcher.write_text('raise RuntimeError("invalid entry point")\n')
        self.call(env=env,fail=True)
        self.assertEqual(current.resolve(),first)
        launcher.write_text(original+"\n# fixture revision\n")
        self.call(env=env)
        self.assertNotEqual(current.resolve(),first)
        self.assertTrue((current/"state/existing-session").samefile(marker))
        self.call("--rollback")
        self.assertEqual(current.resolve(),first)
        self.assertEqual(marker.read_text(),"preserve")
        self.call("--check")
        self.call("--rollback")
        self.assertEqual(marker.read_text(),"preserve")

    def test_shell_input_and_custom_directories(self):
        dest = self.work/"custom install"
        bindir = self.work/"user's commands"
        env = {"TEGPU_SOURCE":str(ROOT),"TEGPU_DEST":str(dest),"TEGPU_BINDIR":str(bindir)}
        self.command("bash","-s",env=env,stdin=SCRIPT.read_text())
        self.call("--check",env=env)
        self.assertIn(str(bindir/"instance-manager"),self.command("bash","-c",
            'eval "$("$1" --env)" && command -v instance-manager',"new-shell",SCRIPT,env=env))
        (bindir/"instance-manager").rename(bindir/"installer-link")
        script(bindir/"instance-manager","echo replaced")
        self.call("--rollback",env=env)
        self.assertIn("replaced",self.command(bindir/"instance-manager"))
        self.assertFalse(self.bindir.exists())

    def test_interrupted_activation_recovers(self):
        self.call()
        receipt = self.dest/".installer.json"
        state = json.loads(receipt.read_text())
        alias = self.bindir/"instance-manager"
        target = os.readlink(alias)
        alias.rename(self.work/"before")
        state["pending"]=[["instance-manager",target,None]]
        receipt.write_text(json.dumps(state))
        self.call("--check")
        self.assertEqual(os.readlink(alias),target)
        self.assertNotIn("pending",json.loads(receipt.read_text()))

    def test_concurrent_installs_share_one_receipt(self):
        processes = [subprocess.Popen(["bash",SCRIPT],cwd=self.work,env=self.env,
                                      stdout=subprocess.DEVNULL,stderr=subprocess.PIPE) for _ in range(2)]
        for proc in processes:
            _, errors = proc.communicate(timeout=30)
            self.assertEqual(proc.returncode,0,errors)
        receipt = json.loads((self.dest/".installer.json").read_text())
        self.assertEqual(len(receipt["history"]),1)
        self.call("--rollback")

    def test_offline_npm_archive_and_entrypoints(self):
        npm = shutil.which("npm")
        if not npm:
            self.skipTest("npm is unavailable")
        source = self.work/"npm source"
        shutil.copytree(ROOT,source,ignore=shutil.ignore_patterns("__pycache__",".git","node_modules","state"))
        (source/"cli/private-test.txt").write_text("must stay local")
        node = Path(shutil.which("node")).resolve()
        env = {"PATH":str(node.parent)+os.pathsep+self.env["PATH"]}
        for action in ("install:local", "check:local", "rollback:local"):
            self.command(npm,"--offline","run",action,cwd=source,env=env)
        self.assertFalse((self.dest/"current").is_symlink())
        self.command(npm,"--offline","pack","--pack-destination",self.work,cwd=source,env=env)
        archive, = self.work.glob("*.tgz")
        with tarfile.open(archive) as packed:
            names = {entry.name.removeprefix("package/") for entry in packed if entry.isfile()}
        self.assertTrue({"cli/im_picker.py","cli/tegpu_terminal.py","cli/tegpu_host.py",
                         "bootstrap/install.py"} <= names)
        self.assertFalse(any("private-test" in name or "__pycache__" in name or "preview" in name.lower()
                             or name.startswith(("build/","test/")) for name in names))
        install = [npm,"--offline","install","--global","--ignore-scripts","--no-audit","--no-fund",
                   str(archive),"--prefix"]
        prefix = self.work/"local-prefix"
        self.command(*install,prefix,env=env)
        self.env.update(env)
        self.links(prefix/"bin")
        self.assertTrue((prefix/"bin/instance-manager").exists())
        self.assertTrue((prefix/"bin/te-instance-manager").exists())
        existing = self.work/"protected-prefix"
        for name in ("instance-manager",):
            script(existing/"bin"/name,'echo "dedicated"')
        before = {name:signature(existing/"bin"/name) for name in ("instance-manager",)}
        self.command(*install,existing,env=env,fail=True)
        self.assertEqual(before,{name:signature(existing/"bin"/name) for name in before})


if __name__ == "__main__":
    unittest.main(verbosity=2)

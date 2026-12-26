"""Offline archive, user install and rollback checks in disposable homes."""
from __future__ import annotations
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import ast
import base64
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
import zlib


ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
BUILDER = ROOT/"build/build_installer.py"
PYTHON = (sys.executable, "-ISB")
COMMANDS = ("instance-manager", "te-instance-manager")


def constants(script):
    return {node.targets[0].id: ast.literal_eval(node.value) for node in ast.parse(script).body
            if isinstance(node, ast.Assign)}


def signature(path):
    return path.lstat().st_ino, path.read_bytes(), os.readlink(path) if path.is_symlink() else None


class InstallerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.build = runpy.run_path(str(BUILDER))
        cls.script = cls.build["render"]().encode("ascii")
        cls.files = cls.build["FILES"]

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.home = self.base/"user's home"
        self.download = self.base/"download folder"
        self.temp = self.base/"temp"
        self.tools = self.base/"tools"
        for path in (self.home,self.download,self.temp,self.tools):
            path.mkdir()
        self.path = self.download/"instance-manager.txt"
        self.path.write_bytes(self.script)
        self.dest = self.home/".local/share/tegpu"
        self.bin = self.home/".local/bin"
        self.called = self.base/"unexpected"
        (self.tools/"python3").symlink_to(sys.executable)
        for cmd in ("nebius","ssh","ssh-keygen","curl","wget","git","node","npm","pip","pip3",
                    "docker","codex","claude","grok","gemini","agy","teharness","te-colab-manager"):
            trap = self.tools/cmd
            trap.write_text('#!/bin/sh\nprintf "%s\\n" "$0" >>"$UNEXPECTED"\nexit 42\n')
            trap.chmod(0o700)
        self.env = dict(HOME=str(self.home), PATH=str(self.tools), LANG="C.UTF-8", TERM="dumb",
                        TMPDIR=str(self.temp), UNEXPECTED=str(self.called), PYTHONDONTWRITEBYTECODE="1")

    def tearDown(self):
        self.assertFalse(self.called.exists(), "An external command was executed.")
        self.assertEqual(list(self.temp.iterdir()),[])

    def run_command(self, *args, data=b"", fail=False, env=None):
        proc = subprocess.run(args, cwd=self.download, env={**self.env,**(env or {})},
                              input=data, capture_output=True, timeout=35)
        self.assertEqual(proc.returncode == 0, not fail, proc.stderr[-600:])
        if fail:
            self.assertNotIn(b"Traceback",proc.stderr)
            return proc.stderr
        return proc.stdout

    def run_installer(self, *args, **kwargs):
        return self.run_command(*PYTHON, self.path, *args, **kwargs)

    def source_copy(self):
        folder = self.base/"release"
        for name in (*self.files,"build/build_installer.py"):
            (folder/name).parent.mkdir(exist_ok=True,parents=True)
            shutil.copyfile(ROOT/name,folder/name)
        return folder

    def test_reproducible_and_only_public_runtime(self):
        source = self.source_copy()
        for name in ("cli/operator_models.json","server/private.py","credentials","state/user.db",
                     ".env","node_modules/package.json","cli/__pycache__/cached.pyc"):
            (source/name).parent.mkdir(parents=True,exist_ok=True)
            (source/name).write_bytes(b"private test bytes")
        output = self.run_command(*PYTHON,source/"build/build_installer.py",
                                  env={"PYTHONHASHSEED":"3","TZ":"Pacific/Auckland"})
        self.assertEqual(self.script,output)
        self.assertTrue(output.isascii())
        self.assertNotIn(str(ROOT).encode(),output)
        values = constants(output)
        compressed = base64.b64decode(values["DATA"],validate=True)
        self.assertEqual(hashlib.sha256(compressed).hexdigest(),values["SHA256"])
        header, body = zlib.decompress(compressed).split(b"\n",1)
        self.assertNotIn(b"private test bytes",body)
        entries = json.loads(header)
        self.assertEqual([entry[0] for entry in entries],list(self.files))
        for name, size, digest in entries:
            current, body = body[:size], body[size:]
            self.assertEqual(current,(ROOT/name).read_bytes())
            self.assertEqual(hashlib.sha256(current).hexdigest(),digest)
        self.assertFalse(body)

    def test_builder_rejects_private_or_indirect_files(self):
        source = self.source_copy()
        render = self.build["render"]
        config = source/"config/business.json"
        config.write_text(json.dumps(dict(json.loads(config.read_bytes()),api_token="synthetic")))
        with self.assertRaises(ValueError):
            render(source)
        shutil.copyfile(ROOT/"config/business.json",config)
        installer = source/"bootstrap/install.py"
        original = installer.read_text()
        installer.write_text(original.replace("RUNTIME = (",'RUNTIME = ("cli/operator_models.json",'))
        with self.assertRaises(ValueError):
            render(source)
        installer.write_text(original)
        app = source/"cli/im_picker.py"
        with zipfile.ZipFile(app,"a") as archive:
            archive.writestr("private.py",b"")
        with self.assertRaises(ValueError):
            render(source)
        shutil.copyfile(ROOT/"cli/im_picker.py",app)
        launcher = source/"cli/tegpu_launcher.py"
        launcher.write_bytes(launcher.read_bytes()+b"\n# synthetic" + b"@example.invalid\n")
        with self.assertRaises(ValueError):
            render(source)
        launcher.rename(source/"elsewhere.py")
        launcher.symlink_to(ROOT/"cli/tegpu_launcher.py")
        with self.assertRaises(ValueError):
            render(source)

    def test_bad_hash_path_duplicate_truncation_and_oversized_data(self):
        values = constants(self.script)
        header, body = zlib.decompress(base64.b64decode(values["DATA"])).split(b"\n",1)
        entries = json.loads(header)
        def encode(records, content):
            raw = json.dumps(records).encode()+b"\n"+content
            compressed = zlib.compress(raw)
            code = self.script.split(b"SHA256 = ",1)[0]
            return (code+b'SHA256 = "'+hashlib.sha256(compressed).hexdigest().encode()+b'"\nDATA = "'
                    +base64.b64encode(compressed)+b'"\n'+self.script.split(b"\n)\n",1)[1])
        cases = [
            self.script.replace(values["SHA256"].encode(),b"0"*64),
            encode(entries,body+b"x"), encode(entries,body[:-1]), encode(entries,b"x"+body[1:]),
            encode(entries,bytes(values["LIMIT"]+1)), encode(entries+entries[:1],body),
        ]
        for name in ("../../escaped",str(self.base/"escaped"),"cli/../escaped","cli\\..\\escaped",
                     "cli/operator_models.json",entries[1][0]):
            altered = [[name,*entries[0][1:]], *entries[1:]]
            cases.append(encode(altered,body))
        for i,script in enumerate(cases):
            with self.subTest(case=i):
                error = self.run_command(*PYTHON,"-",data=script,fail=True)
                self.assertIn(b"integrity check failed",error)
                self.assertFalse((self.base/"escaped").exists())
                self.assertFalse(self.dest.exists())
                self.assertFalse(self.bin.exists())

    def test_verify_stdio_and_current_folder_isolation(self):
        for name in ("hashlib", "base64", "tempfile", "subprocess", "tegpu_nebius", "install"):
            (self.download/(name+".py")).write_text('raise RuntimeError("unexpected import")')
        external = self.base/"elsewhere"
        (external/"bootstrap").mkdir(parents=True)
        (external/"bootstrap/install.py").write_text('raise RuntimeError("wrong source")')
        self.env.update(TEGPU_SOURCE=str(external),PYTHONPATH=str(self.download))
        self.assertIn(b"Verified source", self.run_command(sys.executable,self.path,"--verify-source"))
        self.assertIn(b"Verified source", self.run_command(*PYTHON,"-","--verify-source",data=self.script))
        self.assertFalse(self.dest.exists())
        self.assertFalse(self.bin.exists())
        self.run_command(*PYTHON,"-",data=self.script)
        self.run_installer("--check")
        self.assertFalse((self.download/"__pycache__").exists())
        self.assertFalse((self.home/".config").exists())

    def test_clean_shell_all_aliases_and_fresh_rollback(self):
        self.assertIn(b"instance-manager",self.run_installer())
        self.run_installer("--check")
        before = {name:signature(self.bin/name) for name in COMMANDS}
        self.run_installer()
        self.assertEqual(before,{name:signature(self.bin/name) for name in COMMANDS})
        for name in COMMANDS:
            shell = self.run_command("/bin/sh","-c",'eval "$("$1" -ISB "$2" --env)" && command -v "$3"',
                                     "new-shell",sys.executable,self.path,name)
            self.assertEqual(shell.decode().strip(),str(self.bin/name))
            if name.startswith("tesolo"):
                self.assertIn(b"--chat-only",self.run_command(self.bin/name,"--help"))
                providers = json.loads(self.run_command(self.bin/name,"--list-providers","--json"))
                self.assertEqual(set(providers),{"codex","grok","gemini","claude"})
            else:
                apps = json.loads(self.run_command(self.bin/name,"launch","--json"))["choices"]
                self.assertEqual({row["app"] for row in apps},{"solo","harness","api"})
                self.assertIn(b"usage",self.run_command(self.bin/name,"--help"))
                self.assertIn(b"--personal-gguf",self.run_command(self.bin/name,"rent","--help"))
                self.assertNotIn(b"--trial",self.run_command(self.bin/name,"nebius","--help"))
                self.run_command(self.bin/name,"nebius","--trial",fail=True)
        for name in self.files:
            self.assertEqual((ROOT/name).read_bytes(),(self.dest/"current"/name).read_bytes())
        for dotfile in (".bashrc",".profile",".zshrc"):
            self.assertFalse((self.home/dotfile).exists())
        self.run_installer("--rollback")
        self.assertFalse(os.path.lexists(self.dest/"current"))
        self.assertFalse(any(os.path.lexists(self.bin/name) for name in COMMANDS))
        self.run_installer("--rollback",fail=True)

    def test_standalone_im_install_and_rollback_without_node(self):
        only = self.base/"python only"
        only.mkdir()
        (only/"python3").symlink_to(sys.executable)
        self.env["PATH"] = str(only)
        self.run_command(*PYTHON, "-", data=self.script)
        self.run_installer("--check")
        apps = json.loads(self.run_command(self.bin/"instance-manager","launch","--json"))["choices"]
        self.assertEqual({row["app"] for row in apps},{"solo","harness","api"})
        self.assertIn(b"--model",self.run_command(self.bin/"te-instance-manager","rent","--help"))
        self.assertIn(b"--action",self.run_command(sys.executable,"-B",self.dest/"current/cli/im_picker.py","--help"))
        self.assertFalse((self.home/".config").exists())
        self.run_installer("--rollback")
        self.assertFalse(any(os.path.lexists(self.bin/name) for name in COMMANDS))

    def test_existing_wrappers_profile_and_state(self):
        self.bin.mkdir(parents=True)
        for name in COMMANDS:
            path = self.bin/name
            if name=="te-instance-manager":
                path.symlink_to(self.tools/"codex")
            else:
                path.write_text('#!/bin/sh\nexit 7\n')
                path.chmod(0o700)
        keep = [self.bin/name for name in COMMANDS]
        for path in (self.home/".config/tegpu/config.json",self.home/".config/tegpu/nebius-profile",
                     self.dest/"state/saved-work",self.home/".local/state/tesolo/chats/notes"):
            path.parent.mkdir(exist_ok=True,parents=True)
            path.write_text("existing user data")
            keep.append(path)
        before = {p:signature(p) for p in keep}
        self.assertIn(b"Keeping existing command",self.run_installer())
        self.run_installer("--check")
        self.assertEqual(before,{p:signature(p) for p in keep})
        self.run_installer("--rollback")
        self.assertEqual(before,{p:signature(p) for p in keep})

    def test_upgrade_custom_paths_and_edited_link(self):
        self.env.update(TEGPU_BINDIR="command folder",TEGPU_DEST="client folder")
        self.run_installer()
        dest = self.download/"client folder"
        old = (dest/"current").resolve()
        marker = dest/"state/data"
        marker.write_text("keep")
        source = self.source_copy()
        with (source/"cli/tegpu_launcher.py").open("a") as script:
            script.write("\n# synthetic alternate release\n")
        self.path.write_text(self.build["render"](source),encoding="ascii")
        self.run_installer()
        self.assertNotEqual(old,(dest/"current").resolve())
        self.assertTrue(marker.samefile(dest/"current/state/data"))
        self.run_installer("--rollback")
        self.assertEqual(old,(dest/"current").resolve())
        self.run_installer("--check")
        alias = self.download/"command folder/instance-manager"
        alias.rename(self.base/"prior-link")
        alias.write_text("customer launcher")
        self.run_installer("--rollback")
        self.assertEqual(alias.read_text(),"customer launcher")
        self.assertEqual(marker.read_text(),"keep")
        self.assertFalse(self.dest.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)

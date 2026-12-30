"""Disposable file tests and read-only Git checks. No remotes, services or credentials."""
from pathlib import Path
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import tesolo_workspace_tools as ws


class Fixture(unittest.TestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base=Path(folder.name).resolve()
        self.root=self.base/"workspace with spaces"
        self.root.mkdir()
        self.closed=threading.Event()
        self.tools=ws.WorkspaceTools(self.root,self.closed)

    def query(self,tool,**args):
        result=self.tools.call(tool,args)
        self.assertFalse(result.get("isError"),result)
        text=result["content"][0]["text"]
        self.assertLess(len(text),24000)
        return json.loads(text)

    def reject(self,tool,**args):
        result=self.tools.call(tool,args)
        self.assertTrue(result.get("isError"),str(result)[:120])
        self.assertNotIn(str(self.base),str(result))
        return result["content"][0]["text"]


class FileTools(Fixture):
    def test_standard_base_tools(self):
        txt="One two\nThree café\nlast"
        (self.root/"example.txt").write_text(txt)
        (self.root/"lib").mkdir()
        (self.root/"lib/nested.txt").write_text("more\n")
        self.assertEqual(self.query("workspace_glob",pattern="*.txt")["matches"],["example.txt","lib/nested.txt"])
        info=self.query("workspace_file_info",path="example.txt")
        self.assertEqual(info["bytes"],len(txt.encode()))
        for dropped in ("ls","cat","head","tail","wc","find","grep"):
            self.reject(dropped,path="example.txt")

    def test_basic_tool_pagination_and_scope(self):
        txt='a"b\tcafé'*6000+"\nlast\n"
        (self.root/"long.txt").write_text(txt)
        (self.root/"empty").touch()
        (self.root/"link").symlink_to(self.root/"long.txt")
        (self.root/".hidden").write_text("private")
        self.assertEqual(self.query("workspace_glob",pattern="*")["matches"],["empty","long.txt"])
        for path in ("link",".hidden","../outside","/absolute","credentials"):
            self.reject("workspace_file_info",path=path)

    def test_default_and_full_offer_base_tools_for_a_read_then_patch(self):
        import tesolo_tools as tools
        for mode in ("on","full"):
            box=tools.ToolBox(self.root,mode,connectors={})
            self.addCleanup(box.close)
            names={f["function"]["name"] for f in box.model_functions()}
            self.assertFalse({"grep","find","ls","cat","head","tail","wc"}&names)
            self.assertTrue({"workspace_read_file","workspace_patch_file","workspace_write_file","workspace_list","workspace_search"}<=names)
            (self.root/"demo").write_text("before\n")
            self.assertEqual(json.loads(box.run("workspace_read_file",dict(path="demo")))["content"],"before\n")
            result=box.run("workspace_patch_file",dict(path="demo",oldText="before",newText="after"))
            self.assertFalse(getattr(result,"failed",False))
            self.assertEqual((self.root/"demo").read_text(),"after\n")

    def test_discovery_and_validation(self):
        names={row["name"] for row in self.tools.tools}
        self.assertEqual(names,{
            "workspace_glob","workspace_mkdir","workspace_copy_file",
            "workspace_move_file","workspace_file_info","git_status","git_diff","git_log","git_show","view_image"})
        writes={row["name"] for row in self.tools.tools if not row["annotations"]["readOnlyHint"]}
        self.assertEqual(writes,{"workspace_copy_file","workspace_move_file","workspace_mkdir"})
        self.reject("__init__",root="other")
        self.reject("workspace_glob",pattern="*.py",limit=True)
        self.reject("workspace_mkdir",path="application",extra=True)
        self.reject("workspace_move_file",source="x",destination="y")
        self.reject("workspace_move_file",source="x",destination="y",expectedSha256="G"*64)
        self.closed.set()
        self.reject("workspace_mkdir",path="application")
        self.assertFalse(list(self.root.iterdir()))

    def test_explicit_metadata_roots_and_unavailable_exclusive_move(self):
        folder=self.root/".git/refs"
        folder.mkdir(parents=True)
        for root in (folder,folder.parent):
            result=ws.WorkspaceTools(root).call("workspace_mkdir",dict(path="unintended"))
            self.assertTrue(result.get("isError"))
            self.assertFalse((root/"unintended").exists())
        src=self.root/"source"
        src.write_bytes(b"fixture")
        with patch.dict(sys.modules,ctypes=None):
            sha=self.query("workspace_file_info",path=src.name)["sha256"]
            self.reject("workspace_move_file",source=src.name,destination="other",expectedSha256=sha)
        self.assertTrue(src.exists())
        self.assertFalse((self.root/"other").exists())

    def test_view_image_reads_png_and_rejects_invalid_or_links(self):
        import base64, struct, zlib
        def make_png(w, h):
            def chunk(tag, body):
                return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(body, zlib.crc32(tag)))
            rows = b"".join(b"\x00" + b"\xff\x00\x00" * w for _ in range(h))
            return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                    + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))
        img = self.root / "shot.png"
        img.write_bytes(make_png(4, 3))
        res = self.tools.call("view_image", {"path": "shot.png"})
        self.assertFalse(res.get("isError"), res)
        meta = json.loads(res["content"][0]["text"])
        self.assertEqual(meta["mimeType"], "image/png")
        self.assertEqual((meta["width"], meta["height"]), (4, 3))
        self.assertEqual(res["content"][1]["type"], "image")
        self.assertEqual(base64.b64decode(res["content"][1]["data"]), img.read_bytes())
        (self.root / "not_img.png").write_text("plain text")
        self.reject("view_image", path="not_img.png")
        (self.root / "link.png").symlink_to(img)
        self.reject("view_image", path="link.png")
        self.reject("view_image", path="../outside.png")

    def test_recursive_globs_exclusions_depth_and_limit(self):
        for name in ("a.py","tests/a.py","src/one.py","src/bar.md","src/lib/nested.py",
                     "src/lib/a.tmp","src/generated/a.py",".hidden/a.py","src/.private.py"):
            path=self.root/name
            path.parent.mkdir(exist_ok=True,parents=True)
            path.write_text("test")
        (self.root/"proxy").symlink_to(self.root/"src",target_is_directory=True)
        matches=self.query("workspace_glob",pattern="**/*.py",exclude="tests, **/generated/**")
        self.assertEqual(matches["matches"],["a.py","src/lib/nested.py","src/one.py"])
        self.assertEqual(self.query("workspace_glob",pattern="*.py",path="src",maxDepth=0)["matches"],["src/one.py"])
        self.assertEqual(self.query("workspace_glob",pattern="src/**/*.py",exclude="**/a.py")["matches"],
                         ["src/lib/nested.py","src/one.py"])
        self.assertTrue(self.query("workspace_glob",pattern="*",limit=2)["truncated"])
        for pattern in ("../outside","/absolute","a//b","a\\file","bad\nline"):
            self.reject("workspace_glob",pattern=pattern)
        self.reject("workspace_glob",path="proxy",pattern="*.py")

    def test_mkdir_and_binary_file_transfer(self):
        self.reject("workspace_mkdir",path="missing/child")
        created=self.query("workspace_mkdir",path="private/data",parents=True)
        self.assertEqual(created["created"],2)
        self.assertFalse((self.root/"private/data").stat().st_mode&0o077)
        self.assertEqual(self.query("workspace_mkdir",path="private/data",parents=True)["created"],0)
        source=self.root/"sample.bin"
        raw=bytes(range(256))*16
        source.write_bytes(raw)
        source.chmod(0o740)
        info=self.query("workspace_file_info",path="sample.bin")
        self.assertEqual(info,dict(bytes=len(raw),path="sample.bin",sha256=hashlib.sha256(raw).hexdigest(),mode="0740"))
        args=dict(source=source.name,destination="private/data/copy.bin")
        self.reject("workspace_copy_file",**args,expectedSha256="0"*64)
        copied=self.query("workspace_copy_file",**args,expectedSha256=info["sha256"])
        self.assertEqual(copied["sha256"],info["sha256"])
        copy=self.root/args["destination"]
        self.assertEqual(copy.read_bytes(),raw)
        self.assertEqual(copy.stat().st_mode&0o777,0o700)
        self.assertEqual(source.read_bytes(),raw)
        for command in ("workspace_copy_file","workspace_move_file"):
            self.reject(command,**args,expectedSha256=info["sha256"])
            self.assertEqual(source.read_bytes(),raw)
            self.assertEqual(copy.read_bytes(),raw)
        args["destination"]="private/renamed.bin"
        self.reject("workspace_move_file",**args,expectedSha256="0"*64)
        self.assertTrue(source.exists())
        self.query("workspace_move_file",**args,expectedSha256=info["sha256"])
        self.assertFalse(source.exists())
        self.assertEqual((self.root/args["destination"]).read_bytes(),raw)
        self.assertEqual((self.root/args["destination"]).stat().st_mode&0o777,0o740)

    def test_no_hidden_or_special_paths_and_no_link_following(self):
        outside=self.base/"outside"
        outside.write_bytes(b"outside")
        (self.root/"link").symlink_to(outside)
        (self.root/"linked-folder").symlink_to(self.base,target_is_directory=True)
        (self.root/"hard").hardlink_to(outside)
        os.mkfifo(self.root/"special")
        (self.root/"regular").write_bytes(b"ordinary")
        for path in (".git/config",".hidden","private.pem","linked-folder/other","link","hard",
                     "special","../outside","/outside","dir/../other","folder//sample","folder/CON"):
            self.reject("workspace_file_info",path=path)
            self.reject("workspace_mkdir",path=path,parents=True)
            self.reject("workspace_copy_file",source="regular",destination=path)
            self.reject("workspace_copy_file",source=path,destination="other")
        self.assertEqual(outside.read_bytes(),b"outside")
        self.assertFalse((self.root/".git").exists())
        self.assertFalse((self.base/"other").exists())
        self.assertFalse((self.root/"other").exists())
        self.assertEqual(self.query("workspace_glob",pattern="*")["matches"],["regular"])

    def test_races_and_cancellation_preserve_both_files(self):
        src=self.root/"source"
        dst=self.root/"destination"
        src.write_text("source")
        args=dict(source=src.name,destination=dst.name)
        with patch.object(ws.os,"fsync",side_effect=lambda _:dst.write_text("other")):
            self.reject("workspace_copy_file",**args)
        self.assertEqual(dst.read_text(),"other")
        with patch.object(ws.os,"fsync",side_effect=lambda _:src.write_text("new")):
            self.reject("workspace_copy_file",source=src.name,destination="replacement")
        with patch.object(ws.os,"fsync",side_effect=lambda _:self.closed.set()):
            self.reject("workspace_copy_file",source=src.name,destination="cancelled")
        self.assertEqual(set(self.root.iterdir()),{src,dst})
        self.assertEqual(src.read_text(),"new")

    def test_move_no_clobber_when_a_destination_appears(self):
        src=self.root/"src"
        src.write_bytes(b"original")
        info=self.query("workspace_file_info",path="src")
        move=ws._move
        def compete(*args):
            (self.root/"dst").write_bytes(b"new writer")
            return move(*args)
        with patch.object(ws,"_move",side_effect=compete):
            self.reject("workspace_move_file",source="src",destination="dst",expectedSha256=info["sha256"])
        self.assertEqual(src.read_bytes(),b"original")
        self.assertEqual((self.root/"dst").read_bytes(),b"new writer")


@unittest.skipUnless(Path("/usr/bin/git").is_file(),"system Git required for disposable repository checks")
class GitTools(Fixture):
    def git(self,*args):
        env=dict(HOME=str(self.base),PATH="/usr/bin:/bin",GIT_CONFIG_NOSYSTEM="1",
                 GIT_CONFIG_GLOBAL=os.devnull,GIT_TERMINAL_PROMPT="0",GIT_ALLOW_PROTOCOL="")
        return subprocess.run(["/usr/bin/git","-c","user.name=Fixture","-c","user.email=local.invalid",
                               "-c","core.hooksPath=/dev/null",*args],cwd=self.root,env=env,
                               capture_output=True,timeout=10,check=True).stdout.decode().strip()

    def init(self):
        self.git("init","--initial-branch=feature/local")
        self.file=self.root/"file [one].txt"
        self.file.write_text("first\n")
        (self.root/".private").write_text("private data")
        (self.root/"private.pem").write_text("private key fixture")
        (self.root/"raw.bin").write_bytes(b"\x00\xff")
        (self.root/"link").symlink_to(self.file)
        self.git("add",".")
        self.git("commit","-m","First change")
        self.first=self.git("rev-parse","HEAD")

    def test_staged_unstaged_and_untracked_with_literal_names(self):
        self.init()
        self.file.write_text("staged\n")
        self.git("add","--",self.file.name)
        self.file.write_text("unstaged\n")
        (self.root/"new file.txt").write_text("new file")
        (self.root/".private").write_text("do not disclose")
        (self.root/"private.pem").write_text("also private")
        (self.root/"outside").symlink_to(self.base)
        status=self.query("git_status")
        self.assertEqual(status["head"],self.first)
        self.assertEqual(status["branch"],"feature/local")
        self.assertEqual(status["changes"],[dict(status="MM",path=self.file.name),
                                              dict(status="??",path="new file.txt")])
        staged=self.query("git_diff",staged=True,path=self.file.name)
        self.assertIn("+staged",staged["diff"])
        self.assertNotIn("unstaged",staged["diff"])
        current=self.query("git_diff")["diff"]
        self.assertIn("+unstaged",current)
        self.assertNotIn("private",current)
        self.assertNotIn("do not disclose",current)
        self.assertTrue(self.query("git_status",limit=1)["truncated"])

    def test_history_and_packed_repository(self):
        self.init()
        self.file.write_text("second\n")
        self.git("add","--",self.file.name)
        self.git("commit","-m","Next change")
        self.git("gc","--quiet")
        commits=self.query("git_log",path=self.file.name)["commits"]
        self.assertEqual([row["subject"] for row in commits],["Next change","First change"])
        self.assertEqual(commits[-1]["commit"],self.first)
        for commit in ("HEAD~1",self.first[:12],self.first):
            old=self.query("git_show",commit=commit,path=self.file.name)
            self.assertEqual(old["content"],"first\n")
            self.assertEqual(old["sha256"],hashlib.sha256(b"first\n").hexdigest())
        files=self.query("git_show",commit=self.first)["files"]
        self.assertEqual(set(files),{"raw.bin",self.file.name})
        self.assertEqual(self.query("git_status")["changes"],[])
        self.assertEqual(self.query("git_show",path=self.file.name)["content"],"second\n")
        self.reject("git_show",path="raw.bin")
        self.reject("git_show",path="link")
        (self.root/"outside").symlink_to(self.base,target_is_directory=True)
        for command in ("git_log","git_diff","git_show"):
            for path in (".git/config",".private","private.pem","../other",":(glob)*","outside/link"):
                self.reject(command,path=path)
        for revision in ("--help","HEAD:path","bad/branch","HEAD~100000","HEAD..HEAD"):
            self.reject("git_show",commit=revision)

    def test_project_config_and_untrusted_environment_are_ignored(self):
        self.init()
        marker=self.base/"unexpected"
        helper=self.base/"helper"
        helper.write_text("#!/bin/sh\nexit 13\n")
        helper.chmod(0o700)
        forbidden=self.base/"forbidden"
        forbidden.mkdir()
        (forbidden/"git").symlink_to(helper)
        (self.root/".gitattributes").write_text("*.txt filter=fixture diff=fixture\n")
        malicious_path=self.base/"blocked"
        malicious_path.write_text("#!/bin/sh\nprintf invoked > '"+str(marker)+"'\nexit 13\n")
        malicious_path.chmod(0o700)
        config=self.root/".git/config"
        with config.open("a") as output:
            output.write(f"""
[core]
    fsmonitor = {malicious_path}
    hooksPath = {self.base}
[diff]
    external = {malicious_path}
[diff "fixture"]
    textconv = {malicious_path}
    command = {malicious_path}
[filter "fixture"]
    clean = {malicious_path}
    required = true
[alias]
    fixture = !{malicious_path}
[include]
    path = {helper}
""")
        self.file.write_text("changed\n")
        index=self.root/".git/index"
        before=(index.read_bytes(),index.stat().st_mtime_ns,config.read_bytes())
        with patch.dict(os.environ,PATH=str(forbidden),GIT_EXTERNAL_DIFF=str(malicious_path),
                        GIT_CONFIG_GLOBAL=str(helper),GIT_INDEX_FILE=str(marker),
                        GIT_DIR=str(forbidden),GIT_CONFIG_NOSYSTEM="0",GIT_TRACE=str(marker)):
            self.assertTrue(self.query("git_status")["changes"])
            self.assertIn("+changed",self.query("git_diff")["diff"])
            self.assertEqual(self.query("git_log")["commits"][0]["commit"],self.first)
            self.assertEqual(self.query("git_show",path=self.file.name)["content"],"first\n")
        self.assertFalse(marker.exists())
        self.assertEqual(before,(index.read_bytes(),index.stat().st_mtime_ns,config.read_bytes()))
        self.assertFalse((self.root/".git/index.lock").exists())

    def test_empty_repo_exclusions_and_output_bounds(self):
        self.reject("git_status")
        self.git("init","--initial-branch=fixture")
        self.assertFalse(self.query("git_log")["commits"])
        self.assertIsNone(self.query("git_status")["head"])
        (self.root/"large.txt").write_text("normal\n"*8000)
        self.git("add",".")
        self.assertTrue(self.query("git_diff",staged=True)["truncated"])
        self.git("commit","-m","large")
        self.assertTrue(self.query("git_show",path="large.txt")["truncated"])
        (self.root/".git/info/exclude").write_text("unused.txt\n")
        (self.root/"unused.txt").write_text("unchanged")
        self.assertEqual(self.query("git_status")["changes"],[])

    def test_no_external_metadata_and_no_commands_on_cancellation(self):
        self.init()
        repo=self.root/".git"
        with patch.dict(os.environ,TMPDIR=str(repo)):
            self.reject("git_status")
        alternate=repo/"objects/info/alternates"
        alternate.write_text(str(self.base)+"\n")
        with patch.object(ws.subprocess,"Popen",side_effect=AssertionError("external objects")):
            self.reject("git_status")
        alternate.rename(self.base/"old")
        (repo/"index").rename(self.base/"previous")
        (repo/"index").symlink_to(self.base/"previous")
        self.reject("git_status")
        self.closed.set()
        with patch.object(ws.subprocess,"Popen",side_effect=AssertionError("after cancellation")):
            self.reject("git_log")


if __name__=="__main__":
    unittest.main()

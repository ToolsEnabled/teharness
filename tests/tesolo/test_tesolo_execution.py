import json
import os
from pathlib import Path
import shlex
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from tesolo_execution import Execution, available


class Runner(unittest.TestCase):
    def setUp(self):
        d=self.enterContext(tempfile.TemporaryDirectory())
        self.root=Path(d)/"project"
        self.root.mkdir()
        self.closed=threading.Event()
        self.service=Execution(self.root,self.closed)

    def command(self,command,*,error=False,**opts):
        result=self.service.call("workspace_exec",dict(command=command,**opts))
        self.assertEqual(result["isError"],error,str(result)[:120])
        text=result["content"][0]["text"]
        self.assertLessEqual(len(text),23000)
        return json.loads(text)

    def test_unavailable_never_uses_the_host_shell(self):
        with patch("tesolo_execution.available",return_value=False):
            self.service=Execution(self.root,self.closed)
            self.assertFalse(self.service.tools)
            self.assertIn("unavailable",self.command("true",error=True)["error"])

    @unittest.skipUnless(available(),"requires local namespace support")
    def test_standard_shell_pipeline(self):
        (self.root/"words.txt").write_text("tag one\ntag two\nignore this\ntag one\n")
        result=self.command("grep '^tag ' words.txt | awk '{print $2}' | sort | uniq -c | sed 's/^ *//'")
        self.assertEqual(result["output"],"2 one\n1 two\n")
        self.assertEqual(self.command("find . -name '*.txt' | xargs cat | head -3 | tail -2 | wc -l")["output"],"2\n")

    @unittest.skipUnless(available(),"requires local namespace support")
    def test_failing_then_passing_test_with_disposable_edits(self):
        test=self.root/"test_code.py"
        test.write_text("from app import total\nassert total==3, 'wrong total'\n")
        module=self.root/"app.py"
        module.write_text("total=2\n")
        # A failing test is a result with its exit code, not a tool error.
        first=self.command("python3 test_code.py")
        self.assertEqual(first["exitCode"],1)
        self.assertIn("wrong total",first["output"])
        second=self.command("echo total=3 > app.py && python3 test_code.py && echo ok")
        self.assertTrue(second["disposable"])
        self.assertEqual(second["output"].strip(),"ok")
        self.assertEqual(module.read_text(),"total=2\n")
        self.assertFalse((self.root/"__pycache__").exists())

    @unittest.skipUnless(available(),"requires local namespace support")
    def test_project_only_and_annotation(self):
        d=self.root/"child"
        d.mkdir()
        (d/"file").write_text("visible\n")
        (self.root/"sibling").write_text("outside")
        (d/"cert.pem").write_text("omitted")
        (d/".env").write_text("omitted")
        (d/"link").symlink_to(self.root/"sibling")
        os.link(self.root/"sibling",d/"alias")
        os.mkfifo(d/"fifo")
        with patch.dict(os.environ,TEST_TOKEN="omitted",DISPLAY="omitted"):
            data=self.command("env; cat file; ls -a; test ! -e /etc/passwd && test ! -e ../sibling",cwd="child")
        self.assertEqual(data["omittedEntries"],5)
        self.assertIn("visible",data["output"])
        for phrase in ("TEST_TOKEN","DISPLAY","omitted","sibling",".env","cert.pem","link","alias","fifo",str(d)):
            self.assertNotIn(phrase,data["output"])
        self.assertFalse(self.service.tools[0]["annotations"]["readOnlyHint"])

    @unittest.skipUnless(available(),"requires local namespace support")
    def test_timeouts_output_limits_bad_inputs(self):
        result=self.command("python3 -c 'print(\"a\"*400000);print(\"end\")'",timeoutMs=0)
        self.assertTrue(result["truncated"])
        self.assertTrue(result["output"].endswith("end\n"))
        self.command("python3 -c 'print(chr(1)*17000)'")
        for options in (dict(cwd=".."), dict(cwd="/"),dict(cwd="absent"),dict(unknown=1),
                        dict(timeoutMs=-1),dict(timeoutMs=False)):
            self.command("true",error=True,**options)
        self.command("",error=True)
        start=time.monotonic()
        self.assertIn("timed out",self.command("sleep 12",timeoutMs=160,error=True)["error"])
        self.assertLess(time.monotonic()-start,3)

    @unittest.skipUnless(available(),"requires local namespace support")
    def test_cancel_is_prompt_and_serial(self):
        rows=[]
        task=threading.Thread(target=lambda:rows.append(self.command("sleep 20",error=True)))
        task.start()
        try:
            stop=time.monotonic()+2
            while time.monotonic()<stop and not self.service.lock.locked():
                time.sleep(.01)
            self.assertTrue(self.service.lock.locked())
            self.assertIn("still running",self.command("true",error=True)["error"])
            time.sleep(.15)
        finally:
            self.closed.set()
            task.join(3)
        self.assertFalse(task.is_alive())
        self.assertIn("stopped",rows[0]["error"])

class DirectTest(unittest.TestCase):
    def test_build(self):
        from tesolo_execution import ComputerExecution
        with tempfile.TemporaryDirectory() as root:
            closed=threading.Event()
            service=ComputerExecution(Path(root),closed)
            def run(*argv,**args):
                return service.call("computer_exec",dict(argv=list(argv),**args))
            self.assertFalse(run("/usr/bin/python3","-c","open('artifact','w').write('built')")["isError"])
            self.assertEqual((Path(root)/"artifact").read_text(),"built")
            failed=run("/usr/bin/false")
            self.assertFalse(failed["isError"])
            self.assertEqual(json.loads(failed["content"][0]["text"])["exitCode"],1)
            self.assertTrue(run("sleep","5",timeoutMs=50)["isError"])
            closed.set()
            self.assertTrue(run("true")["isError"])

    def test_background_grandchild_inheriting_pipe_does_not_hang(self):
        from tesolo_execution import ComputerExecution
        with tempfile.TemporaryDirectory() as root:
            closed=threading.Event()
            service=ComputerExecution(Path(root),closed)
            pid_file=Path(root)/"bg.pid"
            t0=time.monotonic()
            res=service.call("computer_exec",dict(
                argv=["/bin/sh","-c",f"sleep 30 & echo $! > {shlex.quote(str(pid_file))}; echo done"],
                timeoutMs=5000,
            ))
            dt=time.monotonic()-t0
            try:
                self.assertFalse(res["isError"],res)
                payload=json.loads(res["content"][0]["text"])
                self.assertEqual(payload["exitCode"],0)
                self.assertIn("done",payload["output"])
                self.assertLess(dt,2.0)
            finally:
                if pid_file.exists():
                    try:
                        os.kill(int(pid_file.read_text().strip()),9)
                    except (OSError,ValueError):
                        pass

    def test_automated_firefox_and_geckodriver_blocked(self):
        from tesolo_execution import ComputerExecution
        with tempfile.TemporaryDirectory() as root:
            closed=threading.Event()
            service=ComputerExecution(Path(root),closed)
            for argv in (
                ["/snap/bin/geckodriver","--port","4444"],
                ["nohup","geckodriver","--port","4444"],
                ["/bin/bash","-lc","cd /tmp && nohup /snap/bin/geckodriver --port 4444 --host 127.0.0.1 > /tmp/gecko.log 2>&1 & sleep 1"],
                ["firefox","--headless","https://example.com"],
                ["/bin/sh","-c","firefox --marionette &"],
                ["python3","-c","from selenium import webdriver; webdriver.Firefox()"],
            ):
                with self.subTest(argv=argv):
                    res=service.call("computer_exec",dict(argv=argv))
                    self.assertTrue(res["isError"])
                    self.assertIn("Computer Card",res["content"][0]["text"])
            ok=service.call("computer_exec",dict(argv=["/bin/echo","firefox","geckodriver"]))
            self.assertFalse(ok["isError"])

    def test_computer_exec_expands_tilde_in_host_mode_without_mutating_code(self):
        from tesolo_execution import ComputerExecution
        with tempfile.TemporaryDirectory() as root:
            fake_home=Path(root)/"home_dir"
            (fake_home/"Downloads").mkdir(parents=True)
            (fake_home/"Downloads/essay.txt").write_text("history")
            closed=threading.Event()
            service=ComputerExecution(Path(root),closed)
            with patch.dict(os.environ,{"HOME":str(fake_home)}):
                res=service.call("computer_exec",dict(
                    argv=["/usr/bin/python3","-c",
                          "import sys; print('|'.join(sys.argv[1:]))",
                          "~","~/Downloads","HEAD~3","~/Downloads/essay.txt"],
                ))
            self.assertFalse(res["isError"],res)
            payload=json.loads(res["content"][0]["text"])
            self.assertEqual(payload["exitCode"],0)
            self.assertEqual(
                payload["output"].strip(),
                f"{fake_home}|{fake_home/'Downloads'}|HEAD~3|{fake_home/'Downloads/essay.txt'}",
            )

class NativeFilesTest(unittest.TestCase):
    def setUp(self):
        self.home=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.project=self.home/"project"
        self.project.mkdir()

    def box(self,mode="on",direct=True):
        from tesolo_tools import ToolBox
        b=ToolBox(self.project,mode,connectors={},direct=direct)
        self.addCleanup(b.close)
        b.wait()
        self.assertNotIn("catalog",b.errors)
        return b

    def test_direct_files_independent_of_command_and_pairing(self):
        with patch("tesolo_commands._private_services",return_value=None):
            box=self.box()
        self.assertIn("direct local access",box.status)
        self.assertTrue(json.loads(box.run("system_status",{}))["directFileAccess"])
        self.assertNotIn("connected_computer_status",box.targets)
        self.assertNotIn("workspace_exec",box.targets)
        target=self.home/".hidden"
        link=self.project/"alias"
        link.symlink_to(target)
        with patch("subprocess.Popen",side_effect=AssertionError("unexpected command")):
            self.assertFalse(box.call("workspace_write_file",dict(path="../.hidden",content="before")).get("isError"))
            self.assertEqual(target.read_text(),"before")
            self.assertFalse(box.call("workspace_patch_file",dict(path="alias",oldText="before",newText="after")).get("isError"))
            self.assertTrue(link.is_symlink())
            self.assertEqual(json.loads(box.run("workspace_read_file",dict(path=str(target))))["content"],"after")
            self.assertTrue(box.call("workspace_write_file",dict(path=str(target),content="lost",expectedSha256="0"*64))["isError"])
            self.assertEqual(target.read_text(),"after")
            alias=self.home/"hard"
            os.link(target,alias)
            box.run("workspace_write_file",dict(path=str(alias),content="after link"))
            self.assertEqual(target.read_text(),"after link")
        self.assertEqual(json.loads(box.run("workspace_read_file",dict(path="alias")))["content"],"after link")
        self.assertTrue(json.loads(box.run("workspace_search",dict(path="../.hidden",query="after")))["matches"])
        self.assertTrue(json.loads(box.run("workspace_glob",dict(path="..",pattern=".hidden")))["matches"])
        self.assertIn(".hidden",[r["name"] for r in json.loads(box.run("workspace_list",dict(path="..")))["entries"]])

    def test_full_pagination_and_local_transfer(self):
        b=self.box("full")
        self.assertIn("workspace_read_file",{f["function"]["name"] for f in b.model_functions()})
        p=self.home/"large"
        p.write_text("x"*1200000+"end")
        row=json.loads(b.run("workspace_read_file",dict(path=str(p))))
        self.assertEqual(row["nextOffset"],len(row["content"]))
        self.assertEqual(json.loads(b.run("workspace_read_file",dict(path=str(p),offset=1200000)))["content"],"end")
        self.assertFalse(b.call("workspace_copy_file",dict(source=str(p),destination="copy")).get("isError"))
        self.assertFalse(b.call("workspace_move_file",dict(source="copy",destination="../moved")).get("isError"))
        self.assertEqual((self.home/"moved").read_bytes(),p.read_bytes())

    def test_scoped_sessions_stay_separate(self):
        (self.home/"outside").write_text("unique-outside")
        for mode,direct in [("on",False),("minimal",False),("off",False)]:
            box=self.box(mode,direct)
            self.assertIsNone(box.native_files)
            self.assertNotIn("computer_exec",box.targets)
            self.assertNotIn("unique-outside",box.run("workspace_read_file",dict(path="../outside")))

    @unittest.skipUnless(available(),"requires local namespace support")
    def test_disposable_checks_preserve_changes_only_in_native_tools(self):
        from tesolo_tools import ToolBox
        b=ToolBox(self.project,"off",connectors={},native=True,direct=False)
        self.addCleanup(b.close)
        b.wait()
        self.assertNotIn("computer_exec",b.targets)
        self.assertNotIn("test_suite",b.targets)
        self.assertNotIn("workspace_exec",b.targets)
        b.run("workspace_write_file",dict(path="../persistent",content="live"))
        self.assertEqual((self.home/"persistent").read_text(),"live")
        result=json.loads(b._hook_check("test_suite",dict(command="echo ephemeral > artifact"))["content"][0]["text"])
        self.assertTrue(result["disposable"])
        self.assertFalse((self.project/"artifact").exists())
        from tesolo_hooks import _Hook
        self.assertTrue(_Hook(1,"before","workspace_exec","block","reason",0,True).matches("before","test_suite"))

    def test_host_program_has_real_parent_and_persistent_files_in_all_native_modes(self):
        from unittest.mock import patch
        from tesolo_tools import ToolBox
        from tesolo_execution import ComputerExecution
        import sys
        with patch("tesolo_execution.available",side_effect=AssertionError("unexpected sandbox probe")):
            for mode in ("minimal","off","on","full"):
                with self.subTest(mode=mode):
                    box=self.box(mode)
                    self.assertNotIn("test_suite",box.targets)
                    self.assertIsInstance(box.services["computer_exec"],ComputerExecution)
                    self.assertIn("computer_exec",{i["function"]["name"] for i in box.model_functions()})
                    marker=self.home/("."+mode)
                    raw="literal $HOME * > ;"
                    code="import os,sys,pathlib; pathlib.Path(sys.argv[1]).write_text(sys.argv[2]); print(os.getppid())"
                    data=json.loads(box.run("computer_exec",dict(argv=[sys.executable,"-c",code,marker.name,raw],cwd=str(self.home))))
                    self.assertFalse(data["disposable"])
                    self.assertEqual(data["output"].strip(),str(os.getpid()))
                    self.assertEqual(marker.read_text(),raw)
                    self.assertEqual(json.loads(box.run("workspace_read_file",dict(path="../"+marker.name)))["content"],raw)
                    if mode!="minimal":
                        self.assertTrue(json.loads(box.run("system_status",{}))["directCommands"])
                        self.assertFalse(json.loads(box.run("system_status",{}))["sandbox"])


@unittest.skipUnless(available(),"requires local namespace support")
class SandboxModes(unittest.TestCase):
    def setUp(self):
        base=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.folder=base/"selected"
        self.folder.mkdir()
        self.secret=base/"unrelated"
        self.secret.write_text("separate-file-value")
        (self.folder/"link").symlink_to(self.secret)
        (self.folder/"nested").mkdir()
        (self.folder/".input").write_text("before")

    def box(self,mode,tools="full"):
        from tesolo_tools import ToolBox
        with patch("tesolo_tools.specs",side_effect=AssertionError("no connectors")):
            b=ToolBox(self.folder,tools,sandbox=mode,direct=True,attached=(({},None),))
            self.addCleanup(b.close)
            b.wait()
        self.assertEqual(b.errors,[])
        self.assertFalse(b.handlers or b.clients)
        if mode=="full":
            self.assertIn("workspace_exec",b.targets)
        else:
            self.assertNotIn("workspace_exec",b.targets)
        self.assertNotIn("connected_computer_status",b.targets)
        return b

    def test_file_boundary_and_direct_edits(self):
        for tools in ("off","minimal","on","full"):
            with self.subTest(tools=tools):
                b=self.box("restricted",tools)
                state=json.loads(b.run("system_status",{}))
                self.assertTrue(state["persistent"] and state["directFileAccess"])
                for path in ("../unrelated",str(self.secret),"link","/etc/passwd","/work/../unrelated"):
                    for action in ("workspace_read_file","workspace_file_info","workspace_list"):
                        self.assertTrue(b.call(action,dict(path=path))["isError"])
                    self.assertTrue(b.call("workspace_write_file",dict(path=path,content="no"))["isError"])
                self.assertTrue(b.call("workspace_copy_file",dict(source=".input",destination="../copy"))["isError"])
                self.assertTrue(b.call("workspace_move_file",dict(source="link",destination="copy"))["isError"])
                self.assertNotIn("separate-file-value",b.run("workspace_search",dict(query="separate-file")))
                self.assertIn("before",b.run("workspace_read_file",dict(path=str(self.folder/".input"))))
                output=self.folder/"nested"/tools
                b.run("workspace_write_file",dict(path="/work/nested/"+tools,content="live"))
                self.assertEqual(output.read_text(),"live")
                self.assertEqual(self.secret.read_text(),"separate-file-value")
                self.assertFalse((self.folder.parent/"copy").exists())

    def test_command_boundary_and_persistence(self):
        b=self.box("restricted")
        code="""import os,sys
from pathlib import Path
assert Path.cwd()==Path('/work/nested')
assert 'EXTERNAL_VALUE' not in os.environ
for p in sys.argv[1:]:
    assert not Path(p).exists(),p
Path('result').write_text(Path('../.input').read_text()+'-live')
"""
        with patch.dict(os.environ,EXTERNAL_VALUE="not visible"):
            result=json.loads(b.run("computer_exec",dict(argv=["python3","-c",code,str(self.secret),
                "../link","../../unrelated","/etc/passwd","/home"],cwd="nested")))
        self.assertEqual(result["exitCode"],0,result)
        self.assertFalse(result["disposable"])
        self.assertEqual((self.folder/"nested/result").read_text(),"before-live")
        self.assertIn("before-live",b.run("workspace_read_file",dict(path="nested/result")))
        for cwd in ("..",str(self.folder.parent)):
            self.assertTrue(b.call("computer_exec",dict(argv=["pwd"],cwd=cwd))["isError"])
        def denied(res):
            return res["isError"] or json.loads(res["content"][0]["text"]).get("exitCode") not in (0,None)
        self.assertTrue(denied(b.call("computer_exec",dict(argv=["cat",str(self.secret)]))))
        self.assertTrue(denied(b.call("computer_exec",dict(argv=["touch",str(self.secret.parent/"leak")]))))
        self.assertFalse((self.secret.parent/"leak").exists())

    def test_disposable_copy_shared_across_tools(self):
        b=self.box("full")
        self.assertFalse(json.loads(b.run("system_status",{}))["persistent"])
        b.run("workspace_write_file",dict(path=".input",content="changed"))
        r=json.loads(b.run("computer_exec",dict(argv=["cat",".input"])))
        self.assertTrue(r["disposable"])
        self.assertEqual(r["output"],"changed")
        b.run("computer_exec",dict(argv=["cp",".input","new"]))
        self.assertIn("changed",b.run("workspace_read_file",dict(path="new")))
        self.assertEqual((self.folder/".input").read_text(),"before")
        self.assertFalse((self.folder/"new").exists())
        self.assertTrue(b.call("workspace_read_file",dict(path="link"))["isError"])
        dest=b.native_files.work
        b.close()
        self.assertFalse(dest.exists())

    def test_block_unsafe_tree_and_changed_root(self):
        b=self.box("restricted")
        self.folder.rename(self.folder.with_name("original"))
        self.folder.mkdir()
        self.assertTrue(b.call("computer_exec",dict(argv=["pwd"]))["isError"])
        os.link(self.secret,self.folder/"hard")
        blocked=self.box("restricted")
        self.assertFalse(json.loads(blocked.run("system_status",{}))["workAllowed"])
        self.assertTrue(blocked.call("workspace_read_file",dict(path="hard"))["isError"])
        self.assertTrue(blocked.call("computer_exec",dict(argv=["cat","hard"]))["isError"])

    def test_switch_and_status(self):
        import tesolo_native as n
        a=n.App(n.parser().parse_args(["--ephemeral","--workspace",str(self.folder),"--tools","off"]))
        self.addCleanup(a.controls.close)
        self.addCleanup(a.close_tools,True)
        if a.lens:self.addCleanup(a.lens.close)
        self.assertEqual(a.sandbox,"off")
        for mode in ("restricted","full","off"):
            self.assertIn("/sandbox "+mode,a.commands)
            old=a.workspace
            a.command("/sandbox "+mode)
            if old:self.assertTrue(old.closed.is_set())
            a.command("/sandbox")
            a.command("/sandbox status")
            self.assertEqual(a.sandbox,mode)
            a.connect_tools()
            a.workspace.wait()
            self.assertEqual(a.workspace.sandbox,mode)
            self.assertEqual("separate-file-value" in a.workspace.run("workspace_read_file",
                             dict(path="../unrelated")),mode=="off")

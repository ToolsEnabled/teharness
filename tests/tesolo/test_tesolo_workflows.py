"""Exercise real command dispatch, the tool boundary and follow-up delivery offline."""
import threading
import time
import unittest
import test_tesolo_controls as controls
import tesolo_tools


class Foreground(unittest.TestCase):
    setUp=controls.NativeCommandTests.setUp
    launch=controls.NativeCommandTests.launch
    complete=controls.NativeCommandTests.complete

    def test_add_run_then_next_user_message(self):
        a=self.app
        for command in ("/workflows","/hooks"):
            self.assertIn(command,[s.strip() for s in a.commands])
        a.command("/workflows add check Inspect {{input}} => Test {{input}} => Report")
        a.command("/workflows")
        self.assertIn("check  ·  3 steps",a.transcript[-1][1])
        a.command("/workflows show CHECK")
        self.assertIn("3. Report",a.transcript[-1][1])
        self.assertFalse(self.sends)
        a.command("/workflows run check item => note")
        self.assertEqual(a.active_prompt,"Inspect item => note")
        self.assertEqual(a.waiting,["Test item => note","Report"])
        a.enter_busy_mode="queue"
        a.command("What changed?")
        for index,text in enumerate(["Inspect item => note","Test item => note","Report","What changed?"]):
            self.assertEqual(a.active_prompt,text)
            self.assertEqual(len(self.sends),index+1)
            self.complete("answer "+str(index))
        self.assertFalse(a.turn or a.waiting)

    def test_edit_scope_and_removal(self):
        a=self.app
        a.command("/workflows add review Read => Summarize")
        b=self.launch()
        self.assertEqual(b.command("/workflows edit review"),"/workflows set review Read => Summarize")
        b.command("/workflows set review Read => Test")
        a.command("/workflows show review")
        self.assertIn("2. Test",a.transcript[-1][1])
        child=self.projects/"other"
        child.mkdir()
        c=self.launch("--workspace",str(child))
        c.command("/workflows")
        self.assertNotIn("review  ·",c.transcript[-1][1])
        with self.assertRaises(ValueError):c.command("/workflows run review")
        a.command("/workflows remove review")
        with self.assertRaises(ValueError):b.command("/workflows show review")
        self.assertFalse(self.sends)

    def test_bad_input_busy_and_paused(self):
        a=self.app
        for text in ("add x one => => two","add x /clear","add x one => /clear","add ../z example"):
            with self.assertRaises(ValueError):a.command("/workflows "+text)
        a.command("/workflows add x Test => {{input}}")
        for text in ("run x","run x /clear","add x overwrite"):
            with self.assertRaises(ValueError):a.command("/workflows "+text)
        self.assertFalse(self.sends)
        a.command("/workflows run x More")
        with self.assertRaises(ValueError):a.command("/workflows run x Bad")
        self.complete("cut","length")
        self.assertEqual(a.waiting,["More"])
        with self.assertRaises(ValueError):a.command("/workflows run x Bad")
        a.command("/retry")
        self.complete("done")
        self.assertEqual(a.active_prompt,"More")
        self.complete("done")
        a.command("/workflows run x Later")
        a.command("/stop")
        self.assertFalse(a.turn or a.waiting)
        self.assertIn("Later",a.held_drafts)

    def test_hooks_only_modify_current_request_and_match_workspace(self):
        a=self.app
        a.command("/hooks add prompt --match Fix* Verify by running tests")
        a.command("/hooks add turn success Finished {status}")
        a.command("/hooks add turn stopped Paused")
        a.command("Fix the tests")
        self.assertIn("Verify by running tests",a.turn.messages[-1]["content"])
        a.command("/hooks disable 2")
        self.complete("done")
        self.assertIn(("Hooks","Finished success"),a.transcript)
        self.assertNotIn("Verify by running tests",str(a.book.messages))
        a.command("Next")
        self.assertNotIn("Verify by running tests",str(a.turn.messages))
        a.command("/stop")
        self.assertIn(("Hooks","Paused"),a.transcript)
        child=self.projects/"other"
        child.mkdir()
        b=self.launch("--workspace",str(child))
        b.command("Fix test")
        self.assertNotIn("Verify by running tests",str(b.turn.messages))

    def test_hooks_survive_direct_and_catalog_dispatch(self):
        a=self.app
        a.tool_mode="on"
        a.workspace=tesolo_tools.ToolBox(self.projects,"on",connectors={})
        a.workspace.wait()
        a.command("/hooks add before workspace_write_file block Read only")
        a.command("/hooks add after workspace_read_file note Checked {tool} {status}")
        a.command("Inspect")
        for tool,args in (("workspace_write_file",dict(path="demo.txt",content="test")),
                          (tesolo_tools.CALL,dict(name="workspace_write_file",arguments=dict(path="demo.txt",content="test")))):
            result=a.workspace.run(tool,args)
            self.assertTrue(result.failed)
            self.assertIn("Read only",result)
        self.assertFalse((self.projects/"demo.txt").exists())
        self.complete("checked")
        a.command("/hooks disable 1")
        a.command("Save")
        a.workspace.run("workspace_write_file",dict(path="demo.txt",content="test"))
        self.assertEqual((self.projects/"demo.txt").read_text(),"test")
        result=a.workspace.run("workspace_read_file",dict(path="demo.txt"))
        self.assertIn("Checked workspace_read_file success",result)
        self.complete("saved")

    def test_review_is_bound_to_one_pending_action(self):
        a=self.app
        a.tool_mode="minimal"
        a.workspace=tesolo_tools.ToolBox(self.projects,"minimal",connectors={})
        a.command("Request")
        self.addCleanup(a.cancel)
        for choice in ("allow","deny","stop"):
            result=[]
            worker=threading.Thread(target=lambda:result.append(a.tool_approval("Change","Review")),daemon=True)
            worker.start()
            until=time.monotonic()+2
            while not a.approvals and time.monotonic()<until:
                a.drain()
                time.sleep(.01)
            self.assertEqual(len(a.approvals),1)
            number=next(iter(a.approvals))
            with self.assertRaises(ValueError):a.command("/allow invalid")
            a.command("/stop" if choice=="stop" else "/"+choice+" "+number)
            worker.join(2)
            self.assertEqual(result,[choice=="allow"])
            with self.assertRaises(ValueError):a.command("/allow "+number)

"""Integration checks using a fake clock and held model turns only."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import tesolo_native as n

class NativeCommandTests(unittest.TestCase):
    def setUp(self):
        self.root=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.projects=self.root/"work"
        self.projects.mkdir()
        self.enterContext(patch.dict(os.environ,HOME=str(self.root),TESOLO_PROJECT_ROOT=str(self.projects),
            QWEN4_STATE_ROOT=str(self.root/"private"),XDG_CONFIG_HOME=str(self.root/"config")))
        self.enterContext(patch.object(n,"HOME",self.root/"chat"))
        self.enterContext(patch.object(n.LiveSession,"start"))
        self.enterContext(patch.object(n,"request",side_effect=OSError("offline test")))
        self.sends=[]
        self.enterContext(patch.object(n,"later",side_effect=lambda f,*args:self.sends.append(f)))
        self.clock=1000000
        self.app=self.launch()

    def launch(self,*extra):
        a=n.App(n.parser().parse_args(["--workspace",str(self.projects),"--tools","off",*extra]))
        a.controls.cycles._clock=lambda:self.clock
        self.addCleanup(a.controls.close)
        self.addCleanup(a.close_tools,True)
        self.addCleanup(lambda:a.lens and a.lens.close())
        return a

    def complete(self,answer,kind="done"):
        a=self.app
        token=a.token
        a.events.put((token,"delta",("answer",0,answer,{})))
        a.events.put((token,kind,{} if kind=="done" else a.limit if kind=="length" else "testing"))
        a.drain()

    def test_named_chat_list_and_resume_preserve_limits_and_private_content(self):
        a=self.app
        for name in ("/resume","/rename","/files","/workspace"):
            self.assertIn(name,[s.strip() for s in a.commands])
        a.command("/rename Release review")
        a.command("private request")
        self.assertNotIn("Release review",str(a.turn.messages))
        self.complete("private answer")
        first=a.book.id
        self.assertNotIn("Release review",a.book.path.read_text())
        self.assertIn("Release review",a.header(140).text)
        a.command("/clear")
        a.command("/limit 9K")
        a.command("/resume")
        listing=a.transcript[-1][1]
        self.assertIn("Release review",listing)
        self.assertNotIn("private",listing)
        a.command("/resume #1")
        self.assertEqual(a.book.id,first)
        self.assertEqual(a.limit,9216)
        self.assertEqual(a.chat_label,"Release review")
        self.assertIn(("TESolo","private answer"),a.transcript)
        self.assertEqual(len(self.sends),1)
        a.command("/rename Review complete")
        other=self.launch("--resume",first)
        self.assertEqual(other.chat_label,"Review complete")
        a.command("verify")
        self.assertIn("private answer",str(a.turn.messages))
        self.assertNotIn("Review complete",str(a.turn.messages))

    def test_failed_resume_does_not_mutate_current_chat(self):
        a=self.app
        a.command("/rename Keep this")
        a.command("message")
        self.complete("answer")
        a.command("/loop 1h 4t another test")
        a.command("/loop pause")
        a.waiting.append("held message")
        before=a.book
        lens=a.lens
        cycle=a.controls.cycles
        label=a.chat_label
        for i,content in enumerate((None,"","{}","[]","not valid json")):
            key=f"{i:024x}"
            if content is not None:(a.book.root/(key+".jsonl")).write_text(content)
            with self.assertRaises((OSError,ValueError)):a.command("/resume "+key)
            self.assertIs(a.book,before)
            self.assertIs(a.lens,lens)
            self.assertIs(a.controls.cycles,cycle)
            self.assertEqual(a.waiting,["held message"])
            self.assertEqual(a.chat_label,label)
        for name in ("e"*24,"f"*24):
            path=a.book.root/(name+".jsonl")
            if name.startswith("e"):path.symlink_to(a.book.path)
            else:os.mkfifo(path)
            with self.assertRaises((OSError,ValueError)):a.command("/resume "+name)
        self.assertEqual(len(a.book.saved(a.book.root)),4)

    def test_workspace_transition_separates_drafts_and_chat_names(self):
        a=self.app
        (self.projects/"second area").mkdir()
        a.command("/rename First chat")
        a.command("first prompt")
        with self.assertRaises(ValueError):a.command("/workspace second area")
        self.complete("first result")
        a.waiting.append("pending")
        a.command('/workspace "second area"')
        self.assertEqual(a.tool_root,self.projects/"second area")
        self.assertEqual(a.held_drafts,["pending"])
        self.assertFalse(a.book.messages)
        self.assertFalse(a.chat_label)
        a.command("/resume")
        self.assertNotIn("First chat",str(a.transcript))
        a.command("second prompt")
        self.assertNotIn("first result",str(a.turn.messages))
        self.complete("second result")
        a.command("/workspace back")
        self.assertEqual(a.tool_root,self.projects)
        a.command("/resume")
        self.assertIn("First chat",str(a.transcript))
        self.assertNotIn("second result",str(a.transcript))

    def test_files_and_mention_are_explicit_and_confined_to_the_folder(self):
        a=self.app
        area=self.projects/"sub dir"
        area.mkdir()
        (area/"sample file.txt").write_text("private content")
        (self.projects/"escape").symlink_to(self.root)
        (area/".hidden").touch()
        a.command("/files")
        self.assertNotIn("escape",str(a.transcript))
        a.command("/files #1")
        self.assertIn("sample file.txt",str(a.transcript))
        self.assertNotIn(".hidden",str(a.transcript))
        self.assertEqual(a.command("/files #1"),"@'sub dir/sample file.txt' ")
        self.assertNotIn("private content",str(a.transcript))
        a.command("/files ..")
        for name in ("../","escape","escape/work","page 3","#77"):
            with self.assertRaises(ValueError):a.command("/files "+name)
        for index in range(25):(self.projects/f"doc{index:02}").touch()
        a.command("/files")
        a.command("/files page 2")
        self.assertIn("doc24",a.transcript[-1][1])
        self.assertFalse(self.sends)

    def test_resume_is_explicit_and_ephemeral_sessions_remain_private(self):
        a=self.app
        a.command("/resume")
        self.assertIn("No completed",a.transcript[-1][1])
        a.command("one")
        self.complete("stored")
        chat=a.book.id
        a.command("/clear")
        a.command("active")
        with self.assertRaises(ValueError):a.command("/resume "+chat)
        self.assertNotEqual(a.book.id,chat)
        self.complete("ok")
        a.command("/resume "+chat)
        self.assertEqual(a.book.id,chat)
        empty=self.launch("--ephemeral")
        empty.command("/rename Private name")
        with self.assertRaises(ValueError):empty.command("/resume")
        self.assertIsNone(empty.book.root)
        self.assertNotIn("Private name",str(a.transcript))
        self.assertNotIn("Private name",str(a.book.messages))

    def test_one_goal_two_turns_and_no_metadata_in_transcript(self):
        a=self.app
        a.command("/goal 3t verify selected files")
        a.drain()
        self.assertEqual(len(self.sends),1)
        self.assertIn("Goal turn 1",a.turn.messages[-1]["content"])
        self.complete("First pass")
        self.assertEqual(len(self.sends),2)
        self.assertIn("Goal turn 2",a.turn.messages[-1]["content"])
        self.complete("All done\n<!-- GOAL_ACHIEVED -->")
        self.assertIsNone(a.turn)
        self.assertEqual(len(a.book.messages),4)
        self.assertEqual(a.book.messages[-1]["content"],"All done")
        self.assertNotIn("GOAL_ACHIEVED",a.book.path.read_text()+str(a.transcript))
        self.assertNotIn("Goal turn",str(a.book.messages))

    def test_clock_scheduler_resume_stop_and_queue_priority(self):
        a=self.app
        a.command("/scheduler 1h 4t check tests")
        a.drain()
        a.command("human follow-up")
        self.complete("Checked\n<!-- SCHEDULER_WAKE: 15m | Next check -->")
        self.assertEqual(a.active_prompt,"human follow-up")
        self.complete("Noted")
        self.clock+=899
        a.drain()
        self.assertIsNone(a.turn)
        self.clock+=1
        a.text="draft"
        a.drain()
        self.assertIsNone(a.turn)
        a.text=""
        a.drain()
        self.assertEqual(a.active_prompt,"check tests")
        a.command("/scheduler stop")
        self.assertIsNone(a.turn)
        self.assertEqual(len(self.sends),3)
        self.clock+=10000
        a.drain()
        self.assertIsNone(a.turn)

    def test_paused_on_reopen_and_clear_is_fresh(self):
        a=self.app
        a.command("/loop 5s check")
        a.drain()
        self.complete("Ready")
        a.controls.close()
        b=self.launch("--resume",a.book.id)
        self.clock+=8
        b.drain()
        self.assertIsNone(b.turn)
        b.command("/loop resume")
        b.drain()
        self.assertIsNotNone(b.turn)
        old=b.token
        b.command("/clear")
        b.events.put((old,"done",{}))
        b.drain()
        self.assertFalse(b.book.messages)
        self.assertNotEqual(a.book.id,b.book.id)
        self.assertFalse(b.controls.cycles.summary())
        self.assertFalse(b.turn)

    def test_error_limit_and_stop_pause(self):
        for mode in ("length","error","cancelled","stop"):
            a=self.app
            a.command("/hillclimb 1t 1s try")
            a.drain()
            if mode=="stop":a.command("/stop")
            else:self.complete("Partial",mode)
            self.assertIsNone(a.turn)
            self.assertIn("paused",a.controls.cycles.summary().lower())
            a.command("/clear")

    def test_local_files_records_and_depth(self):
        a=self.app
        (self.projects/"source.txt").write_text("fixture")
        self.assertIn("@source.txt",a.command("/mention source.txt"))
        a.command("/depth 3")
        a.command("/TaskThread keep safe")
        a.command("/AskSession verify the result")
        a.command("/Request avoid generated assets")
        a.command("go")
        self.assertEqual(a.turn.depth,3)
        for text in ("keep safe","verify the result","avoid generated assets"):
            self.assertIn(text,a.turn.messages[-1]["content"])
        self.complete("Done")
        self.assertNotIn("keep safe",a.book.path.read_text())
        self.assertIn("Done",a.book.path.read_text())
        a.command("/depth auto")
        a.command("again")
        self.assertIsNone(a.turn.depth)
        self.complete("Verified")
        before=a.book.id
        self.assertEqual(a.command("/rewind 2"),"again")
        self.assertNotEqual(a.book.id,before)
        a.command("/rewind undo")
        self.assertEqual(a.book.id,before)
        self.assertEqual(a.controls.bound[0],before)

    def test_project_rebind_does_not_leak_records_or_history(self):
        a=self.app
        destination=self.projects/"sample"
        destination.mkdir()
        (destination/"AGENTS.md").write_text("Local project convention")
        a.command("/request original workspace record")
        a.command("in original")
        self.complete("Not for destination")
        before=a.book.id
        a.command("/project 1")
        self.assertNotEqual(a.book.id,before)
        self.assertEqual(a.tool_root,destination)
        a.command("in project")
        self.assertNotIn("original",str(a.turn.messages))
        self.assertIn("Local project convention",a.turn.messages[0]["content"])
        self.complete("Done")
        a.command("/project off")
        self.assertEqual(a.tool_root,self.projects)
        a.command("back")
        self.assertNotIn("Local project convention",str(a.turn.messages))
        self.assertIn("original workspace record",str(a.turn.messages))

    def test_unsent_attachment_error_preserves_draft_and_queue(self):
        a=self.app
        draft="ask [image-1234567890]"
        a.insert(draft)
        a.key("ENTER")
        self.assertIsNone(a.turn)
        self.assertFalse(self.sends)
        self.assertEqual(a.text,draft)
        a.text=""
        a.command("first")
        a.command(draft)
        self.complete("First done")
        self.assertFalse(a.turn)
        self.assertEqual(a.held_drafts,[draft])
        self.assertEqual(a.active_prompt,"first")

    def test_help_and_real_slash_choices(self):
        a=self.app
        a.key("/")
        names=[v.strip() for v in a.menu_items()]
        for name in ("/goal","/loop","/scheduler","/hillclimb","/clear","/thinking","/tools",
                     "/agents.md","/open-shell","/join-instance","/project","/fleet","/task","/rewind"):
            self.assertIn(name,names)
        for width,height in ((24,8),(40,14),(110,33)):
            for _ in names:
                a.key("DOWN")
                lines=a.draw(width,height)
                self.assertEqual(len(lines),height)
                self.assertTrue(all(n.cell_len(line.text)<=width for line in lines))
        a.key("ESC")
        a.command("/help loop")
        self.assertIn("/loop",str(a.transcript))
        self.assertFalse(self.sends)

if __name__=="__main__":unittest.main()

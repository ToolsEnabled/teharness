"""No external commands. Provider threads are fake and model calls are held."""
import unittest
import test_tesolo_actions as actions
import test_tesolo_controls as controls


class Branch(unittest.TestCase):
    setUp=actions.Commands.setUp
    session=actions.Commands.session
    cmd=actions.Commands.cmd
    prepare=actions.Commands.prepare

    def test_fork_keeps_latest_reply_but_never_resumes_old_provider_thread(self):
        provider=dict(name="codex",command="codex",thread="original")
        for n in range(3):
            self.app.book.append(f"prompt {n}",f"reply {n}",provider=provider)
        original=self.app.book
        before=original.path.read_bytes()
        self.cmd("/TaskTree","shared task")
        self.cmd("/RequestThread","parent only")
        self.assertIsNone(self.cmd("/fork"))
        branch=self.app.book
        self.assertNotEqual(original.id,branch.id)
        self.assertEqual(branch.messages,original.messages)
        self.assertFalse(branch.path.exists())
        self.assertIsNone(branch.provider)
        first=self.prepare("new message")
        self.assertIn("shared task",first.prompt)
        self.assertIn("reply 2",first.prompt)
        self.assertNotIn("parent only",first.prompt)
        self.assertIsNone(first.thread)
        branch.append("new message","new response",provider=dict(provider,thread="branch"))
        self.assertNotIn("reply 2",self.prepare("follow-up").prompt)
        restored=actions.Archive(branch.root,branch.id)
        self.assertEqual(restored.messages[:-2],original.messages)
        self.assertEqual(restored.provider["thread"],"branch")
        self.cmd("/fork","undo")
        self.assertIs(self.app.book,original)
        self.assertEqual(before,original.path.read_bytes())
        self.assertEqual(self.prepare().thread,"original")
        self.assertTrue(branch.path.exists())

    def test_no_empty_busy_or_implicit_side_branch(self):
        original=self.app.book
        self.cmd("/messages")
        self.assertFalse(self.copied)
        with self.assertRaisesRegex(ValueError,"no completed"):
            self.cmd("/fork")
        original.append("saved","reply")
        for value in ("--side","2","launch something"):
            with self.assertRaises(ValueError):
                self.cmd("/fork",value)
        self.app.turn=object()
        with self.assertRaisesRegex(ValueError,"/interrupt"):
            self.cmd("/fork")
        self.assertIs(self.app.book,original)
        self.assertFalse(self.state.exists())

    def test_nested_ephemeral_fork_and_rewind_undo_preserve_prefix(self):
        self.app=actions.Chat(self.root,ephemeral=True)
        original=self.app.book
        original.append("one","two")
        self.cmd("/fork")
        branch=self.app.book
        self.assertEqual(branch.messages,original.messages)
        self.assertEqual(self.cmd("/rewind","1"),"one")
        self.assertEqual(self.app.book.messages,[])
        self.cmd("/rewind","undo")
        self.assertIs(self.app.book,branch)
        self.cmd("/fork","undo")
        self.assertIs(self.app.book,original)
        self.assertFalse(self.state.exists())

    def test_message_pages_copy_exact_completed_contents_only(self):
        self.app.add("Tools","private status")
        self.app.answer="in progress"
        self.app.turn=object()
        self.app.book.append("one\n  two","~~~\nwhole block\n~~~")
        for n in range(2,12):
            self.app.book.append("question "+str(n),"answer "+str(n))
        self.cmd("/messages")
        shown=self.app.transcript[-1][1]
        self.assertIn("Page 2/2",shown)
        self.assertIn("22  TESolo  answer 11",shown)
        self.assertNotIn("private status",shown)
        self.assertNotIn("in progress",shown)
        self.cmd("/messages","page 1")
        self.assertIn("1  You  one two",self.app.transcript[-1][1])
        self.assertEqual(self.copied,[])
        for n in ("1","2","22"):
            self.cmd("/messages",n)
        self.assertEqual(self.copied,["one\n  two","~~~\nwhole block\n~~~","answer 11"])
        for invalid in ("0","23","page 0","page 3","-1","foo","1 remove","2" * 200):
            with self.subTest(invalid=invalid),self.assertRaises(ValueError):
                self.cmd("/messages",invalid)
        self.assertEqual(len(self.copied),3)


class NativeBranch(unittest.TestCase):
    setUp=controls.NativeCommandTests.setUp
    launch=controls.NativeCommandTests.launch
    complete=controls.NativeCommandTests.complete

    def test_fork_separates_queue_goals_and_transcript_without_sending(self):
        app=self.app
        app.book.append("first","second")
        app.command("/goal 2t original")
        app.waiting.append("held")
        app.text="/"
        self.assertIn("/fork",app.menu_items())
        self.assertIn("/messages",app.menu_items())
        app.text=""
        original=app.book
        app.command("/fork")
        self.assertEqual(original.messages,app.book.messages)
        self.assertNotEqual(app.book.id,original.id)
        app.drain()
        self.assertIsNone(app.turn)
        self.assertEqual(app.held_drafts,["held"])
        self.assertEqual(app.waiting,[])
        copied=[]
        app.controls.actions.clipboard=copied.append
        app.command("/messages 2")
        self.assertEqual(copied,["second"])
        app.command("/fork undo")
        self.assertIs(app.book,original)
        app.drain()
        self.assertFalse(self.sends)
        self.assertEqual(app.command("/queue edit"),"held")
        app.command("/goal")
        self.assertIn("paused",app.transcript[-1][1].lower())

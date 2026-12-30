"""Offline command tests against TESolo's actual transcript format."""
import base64
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from tesolo_actions import Actions, COMMANDS, FILING
from tesolo_chat import Archive


PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="


class Chat:
    def __init__(self, root, *, ephemeral=False, provider="codex"):
        self.home = None if ephemeral else root/"chats"
        self.provider = provider
        self.agent = SimpleNamespace(command=provider, cwd=root)
        self.workspace = None
        self.limit_override = 1400
        self.history = []
        self.cancelled = 0
        self.new()

    def new(self, sid=None, *, before_switch=None):
        book = Archive(self.home, sid)
        if before_switch:
            before_switch(book)
        self.book = book
        self.turn = self.saved_draft = None
        self.answer = self.active_prompt = self.status = ""
        self.transcript = []

    def add(self, name, text):
        self.transcript.append((name, text))

    def cancel(self):
        self.turn = None
        self.cancelled += 1

    def notify(self, text):
        self.status = text


class Commands(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = self.root/"state"
        self.app = Chat(self.root)
        self.copied = []
        self.actions = self.session()
        external = patch("subprocess.run", side_effect=AssertionError("unexpected external command"))
        external.start()
        self.addCleanup(external.stop)

    def session(self):
        actions = Actions(self.state, clipboard=self.copied.append)
        self.addCleanup(actions.close)
        return actions

    def cmd(self, name, rest=""):
        handled, value = self.actions.command(self.app, name, rest)
        self.assertTrue(handled)
        return value

    def prepare(self, prompt="current prompt"):
        self.app.active_prompt = prompt
        turn = SimpleNamespace(prompt=prompt, thread=(self.app.book.provider or {}).get("thread"),
                               messages=[*self.app.book.messages, dict(role="user",content=prompt)])
        self.actions.prepare(self.app, turn)
        self.assertEqual(self.app.active_prompt,prompt)
        return turn

    def test_passthrough_and_interrupt(self):
        for name in ("/clear", "/goal", "/not-a-command", "hello"):
            self.assertEqual(self.actions.command(self.app, name, ""), (False,None))
        self.cmd("/interrupt")
        self.assertIn("No active", self.app.status)
        self.app.turn = object()
        self.app.book.append("hello","reply")
        self.cmd("/InTeRrUpT")
        self.assertEqual(self.app.cancelled,1)
        self.assertEqual(self.app.book.messages[-1]["content"],"reply")

    def test_all_twelve_scopes_accept_verbatim_text_and_never_execute(self):
        self.assertEqual(len(FILING),12)
        for command,(kind,scope) in FILING.items():
            self.assertIn(command+" ", COMMANDS)
            self.cmd(command.upper(), "Line ONE\n  Line TWO "+command)
            self.assertIn(kind.title(),self.app.transcript[-1][0])
            with self.assertRaises(ValueError):
                self.cmd(command)
        entries = json.loads(self.prepare().prompt.splitlines()[1])["entries"]
        self.assertEqual(len(entries),12)
        for command,(kind,scope) in FILING.items():
            item = next(r for r in entries if r["kind"]==kind and r["scope"]==scope)
            self.assertEqual(item["body"],"Line ONE\n  Line TWO "+command)
        self.assertEqual(self.app.book.messages,[])
        self.assertEqual(self.actions.path.stat().st_mode & 0o777,0o600)
        self.assertNotIn(b"requestsession",self.actions.path.read_bytes())

    def test_scopes_follow_parent_changes_and_reject_cycles(self):
        root = self.app.book.id
        self.cmd("/Request", "workspace-rule")
        self.cmd("/TaskTree", "root-task")
        self.cmd("/AskThread", "root-question")
        self.cmd("/AskSession", "running-question")
        self.app.new()
        child = self.app.book.id
        prompt = self.prepare().prompt
        self.assertIn("workspace-rule",prompt)
        self.assertIn("running-question",prompt)
        self.assertNotIn("root-task",prompt)
        self.assertNotIn("root-question",prompt)
        self.cmd("/move")
        self.assertIn(root,self.app.transcript[-1][1])
        self.cmd("/move", root)
        self.assertIn("root-task",self.prepare().prompt)
        self.assertNotIn("root-question",self.prepare().prompt)
        self.cmd("/move", "undo")
        self.assertNotIn("root-task",self.prepare().prompt)
        self.cmd("/move", root)
        self.app.new()
        leaf = self.app.book.id
        self.cmd("/move", child)
        self.assertIn("root-task",self.prepare().prompt)
        self.app.book.id = root
        with self.assertRaisesRegex(ValueError,"branches"):
            self.cmd("/move", leaf)
        self.app.book.id = leaf
        self.cmd("/move", "root")
        self.assertNotIn("root-task",self.prepare().prompt)

    def test_restart_archive_restore_and_vendor_workspace_isolation(self):
        self.cmd("/TaskThread", "thread-task")
        self.cmd("/Request", "private-rule")
        self.cmd("/AskSession", "single-session")
        self.cmd("/tasks","done T01")
        self.assertNotIn("thread-task",self.prepare().prompt)
        self.cmd("/tasks","archived")
        self.assertIn("thread-task",self.app.transcript[-1][1])
        self.actions.close()
        self.actions = self.session()
        self.cmd("/tasks","restore t01")
        prompt = self.prepare().prompt
        self.assertIn("thread-task",prompt)
        self.assertNotIn("single-session",prompt)
        self.assertIn("private-rule",prompt)
        self.app.agent.command = "claude"
        self.assertEqual(self.prepare().prompt,"current prompt")
        self.app.agent.command = "codex"
        self.app.agent.cwd = self.root/"other"
        self.assertEqual(self.prepare().prompt,"current prompt")
        with self.assertRaisesRegex(ValueError,"entry ID"):
            self.cmd("/requests","archive R01")
        self.app.agent.cwd = self.root
        self.assertIn("private-rule",self.prepare().prompt)

    def test_ephemeral_chats_never_write_or_consume_persistent_records(self):
        self.app = Chat(self.root, ephemeral=True)
        self.cmd("/Request","transient")
        self.app.book.append("First","First answer")
        self.app.book.append("Second","Second answer")
        self.cmd("/rewind","2")
        self.assertIn("transient", self.prepare().prompt)
        self.cmd("/rewind","undo")
        self.actions.close()
        self.assertFalse(self.state.exists())
        self.actions = self.session()
        self.assertNotIn("transient",self.prepare().prompt)
        self.app = Chat(self.root)
        self.cmd("/Request","saved")
        self.app = Chat(self.root, ephemeral=True)
        self.assertNotIn("saved",self.prepare().prompt)

    def test_rewind_branches_preserve_original_and_never_resume_the_wrong_thread(self):
        provider = dict(name="codex",command="codex",thread="original")
        for n in range(1,4):
            self.app.book.append(f"prompt-{n}", f"reply-{n}",provider=provider)
        old = self.app.book
        before = old.path.read_bytes()
        self.cmd("/TaskTree","visible-child")
        self.cmd("/AskThread","only-parent")
        self.cmd("/rewind")
        self.assertIn("2  prompt-2",self.app.transcript[-1][1])
        self.assertEqual(self.cmd("/rewind","2"),"prompt-2")
        branched = self.app.book
        self.assertNotEqual(old.id,branched.id)
        self.assertFalse(branched.path.exists())
        self.assertEqual(self.app.limit_override,1400)
        self.assertIsNone(branched.provider)
        self.app.agent.command = "grok"
        with self.assertRaisesRegex(ValueError, "original workspace"):
            self.prepare("edited")
        self.app.agent.command = "codex"
        turn = self.prepare("edited")
        self.assertIn("reply-1",turn.prompt)
        self.assertIn("visible-child",turn.prompt)
        for hidden in ("prompt-2","reply-2","reply-3","original","only-parent"):
            self.assertNotIn(hidden,turn.prompt)
        branched.append("edited","new reply",provider=dict(provider,thread="new-thread"))
        loaded = Archive(branched.root,branched.id)
        self.assertEqual(loaded.provider["thread"],"new-thread")
        self.assertEqual([m["content"] for m in loaded.messages],["prompt-1","reply-1","edited","new reply"])
        self.assertNotIn("reply-1",self.prepare().prompt)
        self.cmd("/rewind","undo")
        self.assertEqual(self.app.book.provider,provider)
        self.assertEqual(old.path.read_bytes(),before)
        self.assertTrue(branched.path.exists())
        self.app.turn = object()
        with self.assertRaisesRegex(ValueError,"/interrupt"):
            self.cmd("/rewind","1")

    def test_copy_uses_only_conversation_messages(self):
        self.app.add("Internal","not-shared")
        self.app.book.append("Question","~~~py\nprint(1)\n~~~\n~~~py\nprint(2)\n~~~")
        self.app.book.append("Follow up","Answer")
        self.cmd("/copy")
        self.cmd("/copy","CODE")
        self.cmd("/copy","all")
        self.assertEqual(self.copied[:2],["Answer","print(2)"])
        self.assertIn("Question",self.copied[2])
        self.assertNotIn("not-shared",self.copied[2])
        with self.assertRaises(ValueError):
            self.cmd("/copy","mystery")

    def test_cloud_is_a_draft_with_exact_worker_grammar_and_no_dispatch(self):
        for workers in (1,5,10,25):
            draft = self.cmd("/CLOUD",f"--workers={workers} -- --my objective")
            self.assertIn(f"up to {workers} workers",draft)
            self.assertIn(f"at most {min(workers,5)} submissions",draft)
            self.assertTrue(draft.endswith("--my objective"))
        self.assertIn("current unfinished objective",self.cmd("/cloud"))
        self.assertIn("up to 5 workers",self.cmd("/cloud","review"))
        for bad in ("--workers 3", "--workers 25.0", "--invalid", "a\0b", "Ω"*9000):
            with self.assertRaises(ValueError):
                self.cmd("/cloud",bad)
        self.assertFalse(self.app.book.messages)
        self.assertFalse(self.state.exists())

    def test_mention_is_path_only_and_images_are_chat_scoped_and_one_use(self):
        image = self.root/"picture one.png"
        image.write_bytes(base64.b64decode(PNG))
        text = self.root/"review this.txt"
        text.write_text("unrelated secret")
        self.app.saved_draft = ("Check",5)
        mention = self.cmd("/mention",str(text))
        self.assertIn("Check",mention)
        self.assertIn(text.name,mention)
        self.assertNotIn("unrelated secret",mention)
        self.cmd("/attach")
        draft = self.cmd("/attach","#1")
        self.assertNotIn(str(image),draft)
        self.assertNotIn(PNG,draft)
        self.assertEqual(self.prepare("background").images,())
        turn = self.prepare(draft+"what is this?")
        self.assertEqual(turn.images,(("image/png",PNG),))
        self.assertNotIn(draft,turn.prompt)
        self.assertNotIn(PNG,turn.prompt)
        with self.assertRaisesRegex(ValueError,"expired image marker"):
            self.prepare(draft)
        draft = self.cmd("/attach",image.name)
        self.app.new()
        with self.assertRaisesRegex(ValueError,"expired image marker"):
            self.prepare(draft)
        self.assertFalse(self.state.exists())

    def test_gpu_image_blocks_do_not_change_the_chat_archive(self):
        self.app.provider = None
        image = self.root/"one.png"
        image.write_bytes(base64.b64decode(PNG))
        self.app.book.append("first","done")
        turn = self.prepare(self.cmd("/attach", image.name)+"inspect")
        self.assertEqual(turn.messages[-1]["content"][1]["image_url"]["url"],"data:image/png;base64,"+PNG)
        self.assertNotIn(PNG,self.app.book.path.read_text())
        self.cmd("/attach", image.name)
        self.cmd("/attach","clear")
        self.assertEqual(self.actions.images,{})

    def test_urls_symlinks_plain_text_and_insecure_store_are_rejected(self):
        raw = self.root/"bad.png"
        raw.write_text("private text")
        (self.root/"link.png").symlink_to(raw)
        for key in ("https://invalid.example/photo.png", "link.png", "bad.png", "../bad.png", "bad\n.png"):
            with self.assertRaises(ValueError):
                self.cmd("/attach",key)
        self.state.mkdir()
        self.actions.path.symlink_to(raw)
        with self.assertRaises(OSError):
            self.cmd("/Request","hidden")
        self.assertEqual(raw.read_text(),"private text")


if __name__ == "__main__":
    unittest.main(verbosity=2)

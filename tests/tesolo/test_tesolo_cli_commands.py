"""CLI command integration through disposable, offline stdio peers only."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import tesolo_native as native
import test_tesolo_providers as fixtures


class CLICommands(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.workspace=self.root/"workspace"
        self.workspace.mkdir()
        for name in ("codex","claude","grok","agy","gemini"):
            command=self.root/name
            command.write_text(fixtures.FIXTURE)
            command.chmod(0o700)
        self.enterContext(patch.dict(os.environ,dict(
            HOME=str(self.root),PATH=str(self.root),XDG_STATE_HOME=str(self.root/"state"),
            FAKE_DIR=str(self.root),LANG="C.UTF-8"),clear=True))
        self.enterContext(patch.object(native,"HOME",self.root/"state/tesolo"))
        self.enterContext(patch.object(native,"Turn",side_effect=AssertionError("Unexpected rental turn")))

    def app(self,provider="codex",*options):
        source=["--provider",provider] if provider else ["--endpoint","http://127.0.0.1:45678/v1","--model","example"]
        app=native.App(native.parser().parse_args([*source,"--workspace",str(self.workspace),"--tools","off",*options]))
        self.addCleanup(app.controls.close)
        self.addCleanup(app.close_tools,True)
        self.addCleanup(app.cancel)
        return app

    def logs(self):
        path=self.root/"log"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def check_sent(self,app,text):
        deadline=time.monotonic()+5
        while app.turn and time.monotonic()<deadline:
            app.drain()
            time.sleep(.01)
        self.assertIsNone(app.turn)
        self.assertTrue(app.book.messages,str(app.transcript)[-240:])
        row=self.logs()[-1]
        self.assertEqual(row["digest"],hashlib.sha256(text.encode()).hexdigest())
        self.assertNotIn(text,str(row["args"]))
        return row

    def test_literal_native_input_across_clients_and_retries(self):
        (self.workspace/"AGENTS.md").write_text("selected project instructions")
        for name,cmd in (("codex","codex"),("grok","grok"),("gemini","agy"),("claude","claude")):
            with self.subTest(name=name):
                app=self.app(name)
                app.controls.state.update(project=self.workspace.name,workspace=str(self.workspace))
                app.command("/request Keep this local")
                before=app.book.id
                raw="/clear  Keep Case 'quoted' $NAME"
                marked="/native "+raw
                app.command(marked)
                self.assertEqual(app.turn.prompt,raw)
                self.assertEqual(app.active_prompt,marked)
                row=self.check_sent(app,raw)
                self.assertEqual(row["cli"],cmd)
                self.assertEqual(row["images"],[])
                self.assertEqual(app.book.id,before)
                self.assertEqual(app.book.messages[0]["content"],marked)
                app.command("//settings")
                self.assertEqual(self.check_sent(app,"/settings")["resumed"],"test-thread-"+cmd)
                app.command("/retry fresh")
                self.check_sent(app,"/settings")
                reopened=self.app(name,"--resume",before)
                self.assertEqual(reopened.history,[marked,"//settings","//settings"])
                self.assertEqual(reopened.command("/rewind 1"),marked)

    def test_native_queue_and_held_edit_preserve_the_marker(self):
        app=self.app()
        app.enter_busy_mode="queue"
        with patch.object(native,"later"):
            app.command("first")
            app.command("//clear")
            app.command("/native /stop")
            app.command("/queue /native /new")
            self.assertEqual(app.waiting,["//clear","/native /stop","/native /new"])
            app.turn.emit("reply","ok")
            app.turn.emit("done",dict(provider=dict(name="codex",command="codex",thread="fixture")))
            app.drain()
            self.assertEqual(app.turn.prompt,"/clear")
            self.assertEqual(app.active_prompt,"//clear")
            app.command("/stop")
            self.assertEqual(app.held_drafts,["/native /stop","/native /new"])
            app.command("/queue edit 2 //exit")
            self.assertEqual(app.command("/queue edit 2"),"//exit")
            app.command("/retry")
            self.assertEqual(app.turn.prompt,"/clear")
            self.assertEqual(app.active_prompt,"//clear")
            app.command("/stop")
        self.assertFalse(self.logs())

    def test_switch_holds_drafts_pauses_cycles_and_preserves_archive(self):
        app=self.app()
        app.command("earlier prompt")
        self.check_sent(app,"earlier prompt")
        app.command("last request")
        self.check_sent(app,"last request")
        before=app.book
        saved=before.path.read_bytes()
        app.command("/timeout 91")
        app.command("/loop 1h 4t check later")
        cycles=app.controls.cycles
        app.tool_mode="full"
        app.held_drafts.append("unrelated")
        app.waiting.extend(["//clear","old queue"])
        app.saved_draft=("/native /help",13)
        app.controls.actions.images["[image-0123456789]"]=("image/png","never sent")
        app.controls.state.update(project=self.workspace.name,workspace=str(self.workspace))
        app.retry_tools=object()
        app.cot.append("internal")
        app.trace("Tool result","previous tool text")
        app.text="/use grok selected-model"
        app.key("ENTER")
        draft=app.text
        self.assertIn("last request",draft)
        self.assertIn("part two",draft)
        for text in ("internal","earlier prompt","previous tool text","old queue","never sent","SENSITIVE"):
            self.assertNotIn(text,draft)
        self.assertEqual(app.agent.name,"grok")
        self.assertEqual(app.agent.model,"selected-model")
        self.assertEqual(app.agent.cwd,self.workspace)
        self.assertEqual(app.agent.timeout,91)
        self.assertEqual(app.tool_mode,"full")
        self.assertEqual(app.controls.bound,app.controls.scope(app))
        self.assertEqual(cycles._jobs["loop"].state,"paused")
        self.assertFalse(app.controls.cycles._jobs)
        self.assertFalse(app.controls.actions.images)
        self.assertNotIn("project",app.controls.state)
        self.assertFalse(app.waiting)
        self.assertEqual(app.held_drafts,["unrelated","//clear","old queue","/native /help"])
        self.assertFalse(app.history)
        self.assertFalse(app.book.messages)
        self.assertIsNone(app.book.provider)
        self.assertIsNone(app.retry_tools)
        self.assertIsNone(app.retry_at)
        self.assertIsNone(app.turn)
        app.drain()
        self.assertEqual(len(self.logs()),2)
        app.insert("\nFollow up.")
        edited=app.text
        app.key("ENTER")
        row=self.check_sent(app,edited)
        self.assertEqual(row["cli"],"grok")
        self.assertIsNone(row["resumed"])
        self.assertEqual(row["images"],[])
        self.assertEqual(before.path.read_bytes(),saved)
        self.assertIn("earlier prompt",str(self.app("codex","--resume",before.id).book.messages))

    def test_pending_save_and_palette_drafts_survive_a_switch(self):
        app=self.app()
        old=app.book
        with patch.object(old,"_flush",side_effect=OSError("unwritable")):
            with self.assertRaises(OSError):
                old.append("question","answer",provider=dict(name="codex",command="codex",thread="fixture"))
            with self.assertRaisesRegex(ValueError,"save"):
                app.command("/use grok")
            self.assertIs(app.book,old)
            self.assertTrue(old._pending)
        app.geometry=(112,28)
        app.insert("//clear")
        app.key("\x10")
        app.search="use grok"
        app.search_key("ENTER")
        self.assertEqual(app.saved_draft,("//clear",7))
        app.history_draft="previously typed"
        app.insert(" --fresh")
        app.key("ENTER")
        self.assertEqual(app.provider,"grok")
        self.assertEqual(app.held_drafts,["//clear","previously typed"])
        self.assertFalse(app.text)
        self.assertFalse(old._pending)
        self.assertEqual(self.app("codex","--resume",old.id).book.messages,old.messages)
        self.assertFalse(self.logs())

    def test_invalid_and_busy_selections_leave_the_session_intact(self):
        app=self.app()
        current=app.book
        client=app.agent
        bound=app.controls.bound
        app.waiting.append("pending")
        app.saved_draft=("draft",5)
        app.text="working"
        for text in ("/use missing","/use --fresh","/use grok --bad","/use grok a b","/use grok --fresh --fresh"):
            with self.subTest(text=text),self.assertRaises(ValueError):app.command(text)
        with patch.dict(os.environ,PATH=""),self.assertRaisesRegex(ValueError,"needs"):
            app.command("/use claude")
        with patch.object(native,"Archive",side_effect=OSError("target missing")),self.assertRaises(OSError):
            app.command("/use gemini")
        self.assertIs(app.book,current)
        self.assertIs(app.agent,client)
        self.assertEqual(app.controls.bound,bound)
        self.assertEqual(app.waiting,["pending"])
        self.assertEqual(app.saved_draft,("draft",5))
        self.assertEqual(app.text,"working")
        self.assertFalse(app.history)
        with patch.object(native,"later"):
            app.command("active")
            turn=app.turn
            with self.assertRaisesRegex(ValueError,"/stop"):app.command("/use claude")
            self.assertIs(app.turn,turn)
            self.assertIs(app.agent,client)
            self.assertIs(app.book,current)
            app.cancel()
        self.assertFalse(self.logs())

    def test_fresh_switch_and_filtered_handoff_never_send(self):
        app=self.app("claude","--ephemeral")
        app.book.append("describe [image-0123456789]","A square.")
        draft=app.command("/use gemini")
        self.assertIn("[image omitted]",draft)
        self.assertNotIn("[image-0123456789]",draft)
        app.book.append("question","answer")
        self.assertFalse(app.command("/use --fresh codex"))
        for request,answer in (("question","<think>private</think>ok"),("question","<tool_result>old"),
                               ("api_key=fixture","ok"),("question","Authorization: Bearer fixture"),
                               ("question","data:image/png;base64,fixture"),("//help","cli data"),(draft,"ok")):
            app.book.append(request,answer)
            self.assertFalse(app.command("/use grok"))
        self.assertFalse(self.logs())
        self.assertIsNone(app.book.root)
        self.assertFalse((native.HOME/"chats").exists())

    def test_menu_help_invalid_native_and_rental_boundary(self):
        app=self.app()
        app.geometry=(100,32)
        app.text="/"
        self.assertIn("/native ",app.menu_items())
        self.assertIn("/use",app.menu_items())
        app.text="/use "
        self.assertEqual(set(app.menu_items()),{"/use "+key for key in native.PROVIDERS})
        app.text="/use"
        app.key("ENTER")
        self.assertIn("installed",app.transcript[-1][1])
        app.command("/help native")
        self.assertIn("//command",app.transcript[-1][1])
        app.command("/help use")
        self.assertIn("--fresh",app.transcript[-1][1])
        for text in ("/native","/native plain","//","///cmd","//cmd\n/clear","/native /ok\x00"):
            with self.subTest(text=text),self.assertRaises(ValueError):app.command(text)
        rental=self.app(None)
        self.assertNotIn("/use",rental.commands)
        self.assertNotIn("/native ",rental.commands)
        for text in ("/use grok","/native /clear","//clear","/queue //stop"):
            with self.subTest(text=text),self.assertRaises(ValueError):rental.command(text)
        self.assertFalse(self.logs())


if __name__=="__main__":
    unittest.main()

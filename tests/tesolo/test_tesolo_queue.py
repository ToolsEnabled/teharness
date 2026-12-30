"""Offline native queue checks. The fixture holds all turns in memory."""
import unittest
from types import SimpleNamespace
import test_tesolo_controls as controls


class Queue(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def test_enter_mid_reply_keeps_followups_visible_until_delivered_once(self):
        a=self.app
        a.enter_busy_mode="queue"
        def enter(line):
            for ch in line:a.key(ch)
            a.key("ENTER")
        enter("first")
        a.answer="still running"
        enter("second question")
        enter("third question")
        a.key("x")
        for w,h in ((96,26),(54,14),(32,10),(12,5),(7,3),(96,26)):
            screen=a.draw(w,h)
            self.assertEqual(len(screen),h)
            if w>=32 and h>=10:
                self.assertIn("second question",str(screen))
                self.assertIn("third question",str(screen))
        self.assertEqual(a.text,"x")
        self.assertEqual(a.waiting,["second question","third question"])
        self.assertNotIn("second question",str(a.turn.messages))
        self.complete("done")
        self.assertEqual(a.active_prompt,"second question")
        self.assertIn("third question",str(a.draw(70,17)))
        self.complete("two")
        self.complete("three")
        self.assertEqual(a.text,"x")
        self.assertEqual([m["content"] for m in a.book.messages if m["role"]=="user"],
                         ["first","second question","third question"])
        self.assertEqual(len(self.sends),3)
        self.assertFalse(a.waiting)

    def test_wheel_scrolls_chat_and_current_popup_and_keeps_draft(self):
        a=self.app
        a.add("TESolo","\n".join(f"test line {i}" for i in range(90)))
        a.key("x")
        a.draw(75,22)
        a.key("MOUSE,64,12,6")
        self.assertEqual(a.scroll,3)
        self.assertNotIn("test line 89",str(a.draw(75,22)))
        a.key("MOUSE,65,12,6")
        self.assertEqual(a.scroll,0)
        self.assertIn("test line 89",str(a.draw(75,22)))
        self.assertEqual(a.text,"x")
        a.key("CTRL_U")
        a.key("/")
        a.draw(75,22)
        a.key(f"MOUSE,65,8,{max(a.menu_mouse)}")
        self.assertEqual(a.menu_index,1)
        a.key("MOUSE,64,12,2")
        self.assertEqual((a.menu_index,a.scroll),(1,3))
        a.key("ESC")
        a.key("\x10")
        a.draw(75,22)
        a.key("MOUSE,65,10,4")
        self.assertEqual(a.command_row,1)
        a.key("MOUSE,0,10,4")
        self.assertIsNone(a.search)
        self.assertEqual(a.text,a.commands[1])
        self.assertFalse(self.sends)

    def test_idle_then_busy_drain_in_order(self):
        a=self.app
        a.enter_busy_mode="queue"
        a.command("/queue first")
        self.assertEqual(a.active_prompt,"first")
        self.assertEqual(len(self.sends),1)
        a.command("/queue second")
        a.command("third")
        a.command("/queue fourth")
        a.command("/queue")
        self.assertIn("1  Queued · second",str(a.transcript))
        self.assertIn("3  Queued · fourth",str(a.transcript))
        a.command("/queue edit 2 third line\n  more")
        a.command("/queue remove 3")
        self.assertEqual(a.waiting,["second","third line\n  more"])
        self.complete("1")
        self.assertEqual(a.active_prompt,"second")
        self.complete("2")
        self.assertEqual(a.active_prompt,"third line\n  more")
        self.complete("3")
        self.assertIsNone(a.turn)
        self.assertEqual(len(self.sends),3)

    def test_edit_recall_and_clear(self):
        a=self.app
        a.command("first")
        a.command("/queue second")
        a.command("/queue third")
        self.assertEqual(a.command("/queue edit 2"),"third")
        self.assertEqual(a.command("/queue edit"),"second")
        a.command("/queue unsent")
        a.command("/queue clear")
        self.complete("done")
        self.assertEqual(len(self.sends),1)
        self.assertIsNone(a.turn)
        a.command("/queue edit")
        self.assertIn("No unsent",a.status)

    def test_error_pauses_queue_until_retry(self):
        a=self.app
        a.command("first")
        a.command("/queue wait")
        self.complete("first","length")
        a.command("/queue last")
        a.command("/queue")
        self.assertEqual(len(self.sends),1)
        self.assertEqual(a.waiting,["wait","last"])
        a.command("/queue edit 1 next")
        a.command("/retry")
        self.assertEqual(a.active_prompt,"first")
        self.complete("done")
        self.assertEqual(a.active_prompt,"next")
        self.complete("done")
        self.assertEqual(a.active_prompt,"last")

    def test_prior_chat_and_new_queue_never_merge(self):
        a=self.app
        a.command("first")
        a.command("/queue private earlier text")
        self.complete("interrupted","error")
        a.command("/new")
        a.command("/queue")
        self.assertNotIn("private earlier text",str(a.transcript))
        self.assertIn("Held draft",str(a.transcript))
        a.command("/queue unrelated")
        a.command("/queue edit 1 older")
        a.command("/queue later")
        self.assertEqual(a.held_drafts,["older"])
        self.assertEqual(a.waiting,["later"])
        a.command("/queue edit 2 updated")
        self.complete("done")
        self.assertEqual(a.active_prompt,"updated")
        self.complete("done")
        self.assertIsNone(a.turn)
        self.assertNotIn("older",str(a.book.messages))
        self.assertEqual(a.command("/queue edit"),"older")

    def test_stop_holds_and_clear_is_scoped(self):
        a=self.app
        a.command("one")
        a.command("/queue two")
        a.command("/stop")
        a.command("/queue three")
        a.command("/queue four")
        a.command("/queue clear")
        self.assertEqual(a.held_drafts,["two"])
        self.assertFalse(a.waiting)
        a.command("/queue five")
        a.command("/queue clear held")
        self.assertFalse(a.held_drafts)
        self.assertEqual(a.waiting,["five"])
        a.command("/clear")
        self.assertEqual(a.held_drafts,["five"])
        self.assertIsNone(a.turn)
        a.command("/queue clear all")
        self.assertFalse(a.held_drafts)
        self.assertEqual(len(self.sends),2)

    def test_malformed_and_command_like_input_does_not_dispatch(self):
        a=self.app
        for item in ("edit 0","edit -2","remove","remove 0","remove 2","remove 1 x",
                     "edit x","edit 1 x","clear unknown","--","/goal something",
                     "/TaskThread add","-- /interrupt","/agents.md view"):
            with self.subTest(item=item), self.assertRaises(ValueError):
                a.command("/queue "+item)
        self.assertFalse(self.sends)
        a.enter_busy_mode="queue"
        a.command("one")
        a.command("preserve")
        with self.assertRaises(ValueError):
            a.command("/queue edit 1 /loop 1s secret")
        self.assertEqual(a.waiting,["preserve"])
        a.command("/queue -- edit the description")
        self.assertEqual(a.waiting[-1],"edit the description")
        self.assertEqual(len(self.sends),1)

    def test_no_send_during_editor_or_service_command(self):
        a=self.app
        for obj,field in ((a,"editor"),(a.controls,"job")):
            setattr(obj,field,SimpleNamespace(interactive=False))
            try:
                with self.assertRaises(ValueError):a.command("/queue cannot start yet")
                a.command("/queue")
                self.assertFalse(self.sends)
            finally:
                setattr(obj,field,None)

    def test_menu_and_review_in_composer(self):
        a=self.app
        a.text="/queue "
        hits=a.menu_items()
        self.assertIn("/queue remove ",hits)
        self.assertEqual(len({h.strip() for h in hits}),len(hits))
        a.text=""
        a.enter_busy_mode="queue"
        a.command("one")
        a.command("two")
        a.command("three")
        a.text="/queue edit 2"
        a.key("ENTER")
        self.assertEqual((a.text,a.cursor),("three",5))
        self.assertEqual(a.waiting,["two"])
        self.assertEqual(len(self.sends),1)


if __name__=="__main__":
    unittest.main()

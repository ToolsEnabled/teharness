"""Only fake clocks, fake turn results and temporary state. No dispatch or scheduling."""
from __future__ import annotations

from datetime import datetime, timezone
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tesolo_cycles import CYCLE_COMMANDS, CYCLE_HELP, Cycles, _next_cron, _parse, _wake


class FakeClock:
    def __init__(self):
        self.value = datetime(2025, 1, 2, 12, 0, 0, tzinfo=timezone.utc).timestamp()

    def __call__(self):
        return self.value

    def advance(self, seconds):
        self.value += seconds


class Chat(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.c = Cycles(None, "chat", "slot", clock=self.clock)

    def turn(self, name=None, **kwargs):
        item = self.c.poll("slot", **kwargs)
        self.assertIsNotNone(item)
        if name:
            self.assertEqual(item.mode, name)
        self.assertTrue(self.c.owns(item.id))
        self.assertIsNone(self.c.poll("slot", ready=True))
        return item

    def idle(self):
        self.assertIsNone(self.c.poll("slot", ready=True))

    def finish(self, answer="progress", *, mode=None, kind="done"):
        item = self.turn(mode)
        result = self.c.finish(item.id, kind, answer)
        self.assertFalse(self.c.owns(item.id))
        self.assertEqual(self.c.finish(item.id, "done", "late"), "")
        return result


class Commands(Chat):
    def test_known_commands_and_help(self):
        for name in CYCLE_COMMANDS:
            self.assertTrue(self.c.command(name+" help"))
            self.assertIsInstance(self.c.command(name+" status"), str)
        for name in ("/unknown", "/goalkeeper", "goal", "/loop/file", "/tools", "text /goal do"):
            self.assertIsNone(self.c.command(name))
        self.assertIsInstance(CYCLE_COMMANDS, tuple)
        self.assertTrue(all(len(row)==2 and all(isinstance(x,str) for x in row) for row in CYCLE_HELP))
        self.idle()

    def test_goal_turn_syntax(self):
        self.assertEqual(_parse("goal","start the tests")[-1],"start the tests")
        for prefix in ("#5", "5t", "#5t", "x5", "turns:5", "--turns 5", "-t 5", "5 turns", "--standard 5t"):
            self.assertEqual(_parse("goal",prefix+" task"), ("start", {"turns":5}, "task"))
        self.assertEqual(_parse("goal",'"5t" words')[-1],'"5t" words')

    def test_goal_long_multi_line(self):
        objective = "build this\n\n" + "long objective " * 2000 + "\nthen check it"
        self.c.command("/goal "+objective)
        self.assertTrue(self.turn("goal").prompt.endswith(objective))

    def test_goal_request_callback(self):
        events = []
        self.c = Cycles(None, "thread", "slot", clock=self.clock, record_goal=lambda *x:events.append(x))
        self.c.command("/goal 3t R123.6 build")
        self.assertEqual(events,[("R123.6","build")])
        self.assertIn("R123.6",self.c.command("/goal"))
        self.finish()
        self.c.command("/goal stop")
        self.assertEqual(len(events),1)
        with self.assertRaises(ValueError):
            self.c.command("/goal R123")
        self.idle()

    def test_goal_local_id(self):
        reply = self.c.command("/goal R09 task")
        self.assertIn("R09",reply)
        self.assertIn("only",reply)
        self.assertTrue(self.turn().prompt.endswith("task"))

    def test_callback_failures_do_not_lose_goal_or_leak_detail(self):
        def broken(*_):
            raise OSError("secret file name")
        self.c = Cycles(None,"thread","slot",clock=self.clock,record_goal=broken)
        reply = self.c.command("/goal R42 task")
        self.assertNotIn("secret",reply)
        self.assertIn("Could not register",reply)
        self.assertTrue(self.turn().prompt.endswith("task"))

    def test_loop_grammar(self):
        for text in ("every 5 minutes check","every 5m check","5m check","--interval 5 check",
                     "-m 5 check","interval=300s check","check every 5m","check every 5 minutes"):
            self.assertEqual(_parse("loop",text),("start",{"interval":300},"check"))
        self.assertEqual(_parse("loop","5 8 check"),("start",{"interval":300,"turns":8},"check"))
        self.assertEqual(_parse("loop","every minute check")[1]["interval"],60)
        self.assertEqual(_parse("loop",'--cron "*/5 8-12 * * 1-5" 4t check')[1]["turns"],4)

    def test_loop_bare_interval_waits(self):
        self.assertIn("saved",self.c.command("/loop 5"))
        self.clock.advance(1200)
        self.idle()
        self.assertIn("5m",self.c.command("/loop"))
        self.c.command("/loop check")
        self.finish()
        self.clock.advance(299)
        self.idle()
        self.clock.advance(1)
        self.finish("ready\n<!-- LOOP_STOP -->")
        self.idle()

    def test_hillclimb_syntax(self):
        for text in ("2m 3t 5d work", "#2m #3t #5d work", "--min 2 --min-turns 3 --delay 5 work",
                     "min=120s turns=3 delay=5s work","-m 2 -t 3 -d 5s work", "2 minutes 3 turns 5s work"):
            self.assertEqual(_parse("hillclimb",text),("start",{"duration":120,"turns":3,"delay":5},"work"))
        self.assertEqual(_parse("hillclimb","2 3 5 work")[1],{"duration":120,"turns":3,"delay":300})
        self.assertEqual(_parse("hillclimb","3t 2s work")[1],{"turns":3,"delay":2})
        self.assertEqual(_parse("hillclimb","0d work")[1]["delay"],0)

    def test_scheduler_syntax(self):
        for text in ("1h30m 4t check","--max-time 90 --max-turns 4 check","max=90m turns:4 check",
                     "90 4 check","90m 4 check","#90m #4t check"):
            self.assertEqual(_parse("scheduler",text),("start",{"duration":5400,"turns":4},"check"))

    def test_invalid_inputs_start_nothing(self):
        for text in ("/goal 0t task", "/goal -t 0 task", "/goal resume unclear", "/goal -t",
                     "/goal turns=bad task", "/scheduler max= check", "/loop interval=-5 check",
                     "/loop --interval 0 check", "/loop --cron bad check", "/loop --cron '59 23 31 2 *' check",
                     "/loop 0m task", "/scheduler --max-time 0 check", "/scheduler --max-turns 0 work",
                     "/hillclimb -d -1 task", "/hillclimb --delay bad task", "/goal edit"):
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    self.c.command(text)
                self.idle()


class Lifecycle(Chat):
    def test_explicit_resume_never_doubles_an_exhausted_limit(self):
        self.c.command("/goal 2t task")
        for _ in range(3):
            self.finish()
            self.finish()
            self.idle()
            self.c.command("/goal resume")
        self.assertIn("of 2",self.turn().prompt)

    def test_malicious_terminal_escape_in_wake_note(self):
        self.c.command("/scheduler work")
        self.assertNotIn("\x1b",self.finish("<!-- WAKE: 5m | \x1b[31mwork -->"))
        self.assertNotIn("\x1b",self.c.command("/scheduler"))

    def test_goal_continue_achieve_limit_resume(self):
        self.c.command("/goal 2t finish tests")
        self.finish()
        self.assertIn("limit",self.finish())
        self.idle()
        self.c.command("/goal resume 2t")
        self.assertIn("completed",self.finish("OK\n<!-- GOAL_COMPLETE -->"))
        self.idle()
        self.c.command("/goal restart")
        self.assertIn("turn 1",self.turn().prompt)

    def test_live_edit_and_replacement_ignore_stale_completion(self):
        self.c.command("/goal old")
        old = self.turn()
        self.c.command("/goal edit new")
        self.assertFalse(self.c.owns(old.id))
        self.assertFalse(self.c.finish(old.id,"done","<!-- GOAL_ACHIEVED -->"))
        self.assertTrue(self.turn().prompt.endswith("new"))
        self.c.command("/goal replacement")
        self.assertTrue(self.turn().prompt.endswith("replacement"))

    def test_status_and_limit_change_do_not_wake(self):
        self.c.command("/goal experiment")
        self.c.command("/goal pause")
        self.c.command("/goal 5t")
        self.assertIn("paused",self.c.command("/goal"))
        self.idle()
        self.c.command("/goal resume")
        self.assertIn("of 5",self.turn().prompt)

    def test_empty_error_disconnect_and_length_pause_all(self):
        for kind,text in (("done",""),("error","error"),("length","partial"),("cancelled","partial")):
            self.c.command("/goal objective")
            self.c.command("/loop 10s check")
            self.assertIn("paused",self.finish(text,kind=kind))
            self.clock.advance(20000)
            self.idle()
            self.c.clear()

    def test_user_queue_precedes_due_turns_without_catch_up(self):
        self.c.command("/loop 2s 3t check")
        for _ in range(4):
            self.clock.advance(3600)
            self.c.touch()
            self.assertIsNone(self.c.poll("slot",ready=False))
        item = self.turn("loop",metered=True)
        self.assertIn("turn 1 of 3",item.prompt)
        self.c.finish(item.id,"done","result")
        self.idle()
        self.clock.advance(2)
        self.finish()
        self.clock.advance(2)
        self.finish()
        self.idle()

    def test_delays_are_exact_without_implicit_caps(self):
        self.c.command("/loop 500ms 10001t check")
        self.finish()
        self.clock.advance(.25)
        self.idle()
        self.clock.advance(.25)
        self.finish()
        self.c.command("/loop stop")
        self.c.command("/scheduler 2s check")
        self.finish("<!-- SCHEDULER_WAKE: 1s -->")
        self.clock.advance(1)
        self.finish("<!-- SCHEDULER_WAKE: 1s -->")
        self.clock.advance(1)
        self.idle()

    def test_timer_blocks_without_room_or_after_expiry(self):
        self.c.command("/scheduler 30s check")
        self.assertIsNone(self.c.poll("slot",ready=False))
        self.clock.advance(30)
        self.idle()
        self.assertIn("Time limit",self.c.command("/scheduler"))
        self.c.command("/scheduler resume 1m 5t")
        self.turn("scheduler")

    def test_idle_scope_change_and_explicit_user_stop(self):
        self.c.command("/goal objective")
        old=self.turn()
        self.assertIsNone(self.c.poll("new slot"))
        self.assertFalse(self.c.owns(old.id))
        self.idle()
        self.c.command("/goal resume")
        self.turn()
        self.assertTrue(self.c.pause("User stopped the chat."))
        self.idle()
        self.c.command("/goal clear")
        self.assertFalse(self.c.summary())

    def test_clear_and_new_discard_pending_turns(self):
        self.c.command("/goal objective")
        self.c.command("/loop check")
        old=self.turn()
        self.c.clear()
        self.assertFalse(self.c.finish(old.id,"done","done"))
        self.clock.advance(86400)
        self.idle()
        self.assertFalse(self.c.summary())

    def test_modes_fair_and_exclusive_pairs(self):
        self.c.command("/goal work")
        self.c.command("/scheduler check")
        self.finish(mode="goal")
        self.finish("<!-- SCHEDULER_DONE -->",mode="scheduler")
        self.c.command("/hillclimb refine")
        self.assertIn("paused",self.c.command("/goal"))
        self.turn("hillclimb")
        self.c.command("/goal resume")
        self.assertIn("paused",self.c.command("/hillclimb"))
        self.turn("goal")

    def test_block_cancel_and_stop(self):
        self.c.command("/goal work")
        self.finish("<!-- GOAL_BLOCKED: waiting for a file -->")
        self.idle()
        self.assertIn("waiting for a file",self.c.command("/goal status"))
        self.c.command("/goal resume")
        self.finish("<!-- GOAL_CANCELLED -->")
        self.idle()
        self.c.command("/goal off")
        self.assertIn("No goal",self.c.command("/goal"))

    def test_scheduler_wake_aliases_and_demand_fallback(self):
        self.c.command("/sheduler check")
        self.finish("<!-- SCHEDULER_WAKE: 1h30m | ready -->")
        self.clock.advance(5399)
        self.idle()
        self.clock.advance(1)
        self.finish("[TEHarness wake: 1m | checking]")
        self.idle()
        self.c.command("/scheduler now")
        self.assertIn("valid next wake",self.finish("missing"))
        self.finish("<!-- WAKE: nonsense -->")
        self.assertIn("five minutes",self.finish("missing"))
        self.clock.advance(299)
        self.idle()
        self.clock.advance(1)
        self.finish("<!-- SCHEDULER_DONE -->")
        self.idle()

    def test_scheduler_limit_counts_all_model_turns(self):
        self.c.command("/scheduler 2t check")
        self.finish("no wake")
        self.finish("no wake")
        self.idle()
        self.assertIn("limit", self.c.command("/scheduler status"))

    def test_scheduler_absolute_and_wall_time(self):
        now=self.clock()
        self.assertEqual(_wake("at 12:01 UTC",now),now+60)
        self.assertEqual(_wake("1:00 pm UTC",now),now+3600)
        self.assertEqual(_wake("2025-01-02T12:01:30Z",now),now+90)
        self.assertEqual(_wake("after 3m + 10s",now),now+190)
        with self.assertRaises(ValueError):
            _wake("25:00 utc",now)

    def test_hillclimb_floors_pause_and_delay(self):
        self.c.command("/hillcimb 60s 2t 10d improve")
        self.finish("<!-- HILLCLIMB_DONE -->")
        self.idle()
        self.clock.advance(10)
        self.c.command("/hillclimb pause")
        self.clock.advance(500)
        self.c.command("/hillclimb resume")
        self.finish("<!-- HILLCLIMB_DONE -->")
        self.clock.advance(50)
        self.assertIn("completed",self.finish("<!-- HILLCLIMB_DONE -->"))
        self.idle()
        self.c.command("/hillclimb stop")
        self.c.command("/hillclimb")
        self.assertIn("current work",self.turn().prompt)

    def test_cron_next_slot_and_missed_intervals(self):
        now = datetime(2026,1,5,9,2).timestamp()
        self.assertEqual(_next_cron("*/5 9-17 * * 1-5",now), now+180)
        self.assertEqual(_next_cron("2,4 * * * *",now),now+120)
        self.assertEqual(_next_cron("2 9 * * 7",now),datetime(2026,1,11,9,2).timestamp())
        self.assertEqual(_next_cron("2 9 8 * 0",now),datetime(2026,1,8,9,2).timestamp())
        self.assertEqual(_next_cron("2 9 29 2 *",now),datetime(2028,2,29,9,2).timestamp())
        self.c.command('/loop --cron "*/15 * * * *" 2t check')
        self.finish()
        self.clock.advance(3600)
        self.finish()
        self.idle()


class Cleanup(Chat):
    def test_examples_and_unrelated_tags_stay_visible(self):
        examples = ["note <!-- GOAL_ACHIEVED -->", "    <!-- GOAL_ACHIEVED -->",
                    "> <!-- GOAL_ACHIEVED -->","~~~html\n<!-- GOAL_ACHIEVED -->\n~~~",
                    "\x60\x60\x60\n<!-- GOAL_ACHIEVED -->\n\x60\x60\x60",
                    "\x60<!-- GOAL_ACHIEVED -->\x60", "<!-- HILLCLIMB_DONE -->"]
        self.c.command("/goal work")
        for text in examples:
            item=self.turn()
            self.assertEqual(self.c.clean(text),text)
            self.c.finish(item.id,"done",text)
        item=self.turn()
        raw="verified\n<!-- GOAL_ACHIEVED -->"
        self.assertEqual(self.c.clean(raw),"verified")
        self.c.finish(item.id,"done",raw)
        self.assertEqual(self.c.clean(raw),raw)
        self.idle()


class Persistence(Chat):
    def setUp(self):
        super().setUp()
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)

    def open(self, chat="abc", scope="slot"):
        return Cycles(self.root,chat,scope,clock=self.clock)

    def test_reopened_chats_require_explicit_resume(self):
        self.c=self.open()
        self.c.command("/goal R123 work")
        old=self.turn()
        self.c=self.open()
        self.assertIn("paused",self.c.summary())
        self.assertIn("R123",self.c.command("/goal"))
        self.assertFalse(self.c.finish(old.id,"done","<!-- GOAL_ACHIEVED -->"))
        self.idle()
        self.c.command("/goal resume")
        self.turn()

    def test_scope_and_chat_isolation(self):
        current=self.open()
        current.command("/goal work")
        self.assertFalse(self.open(scope="different").summary())
        self.assertFalse(self.open(chat="different").summary())
        self.assertIn("paused",self.open().summary())
        self.assertEqual(len(list(self.root.glob("*.jsonl"))),0)
        if os.name=="posix":
            self.assertEqual((self.root/".cycles"/"state.sqlite3").stat().st_mode & 0o777,0o600)

    def test_clear_durably_discards_pending_sends(self):
        self.c=self.open()
        self.c.command("/loop 1m task")
        self.c.clear()
        self.c=self.open()
        self.assertFalse(self.c.summary())
        self.idle()

    def test_old_window_cannot_duplicate_turn(self):
        one=self.open()
        one.command("/loop check")
        two=self.open()
        two.command("/loop resume")
        self.assertIsNone(one.poll("slot"))
        self.assertIn("another window",one.summary())
        self.assertIsNotNone(two.poll("slot"))

    def test_save_error_pauses_before_sending(self):
        current=self.open()
        current.command("/goal work")
        with patch.object(current,"_db",side_effect=OSError("disk unavailable")):
            self.assertIsNone(current.poll("slot"))
        self.assertIn("paused",current.summary())

    def test_ephemeral_never_opens_storage(self):
        with patch("sqlite3.connect",side_effect=AssertionError("disk write")):
            self.c.command("/goal work")
            self.finish()
            self.c.clear()


if __name__ == "__main__":
    unittest.main()

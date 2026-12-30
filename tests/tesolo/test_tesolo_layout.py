"""Offline keyboard, cell width, display contrast and viewport checks."""
from __future__ import annotations
import os
import re
import unittest
from unittest.mock import patch
import tesolo_native as native
import tesolo_cells as cells
from tesolo_lens_ui import DARK,LIGHT,TOKYO_NIGHT,Menu,ansi_styles
from tesolo_lens_controls import read_key


class Layout(unittest.TestCase):
    def setUp(self):
        for ctx in (patch.object(native.LiveSession,"start"),patch.object(native,"later"),patch.object(native.runtime,"_slot",return_value={})):
            ctx.start()
            self.addCleanup(ctx.stop)
        args=native.parser().parse_args(["--ephemeral","--tools","off"])
        self.app=native.App(args)
        self.addCleanup(self.app.controls.close)
        self.addCleanup(lambda:self.app.lens and self.app.lens.close())

    def test_dark_and_light_colors_remain_readable(self):
        def luminance(rgb):
            def linear(value):
                n=int(value)/255
                return n/12.92 if n<=.04045 else ((n+.055)/1.055)**2.4
            return sum(a*linear(b) for a,b in zip((.2126,.7152,.0722),rgb))
        for theme in (DARK,LIGHT,TOKYO_NIGHT):
            for role,color in ansi_styles(theme).items():
                fg,bg=color.split(";38;2;")[1].rstrip("m").split(";48;2;")
                dark,light=sorted((luminance(fg.split(";")),luminance(bg.split(";"))))
                self.assertGreaterEqual((light+.05)/(dark+.05),4.5,role)

    def test_resizes_bound_menu_clicks_and_layout(self):
        a=self.app
        a.commands+=("/model --device-budget-mib ",)
        for w,h in ((1,1),(4,2),(9,3),(10,4),(12,8),(18,7),(24,9),(28,22),(29,9),
                    (32,10),(45,15),(50,24),(82,28),(160,56),(251,20)):
            for prefix in ("/","/sched","/model ","/queue ","/im","/task"):
                a.text=prefix
                a.cursor=len(prefix)
                for pick in (0,1,-1):
                    a.draw(w,h)
                    a.menu_index=pick
                    rows=a.draw(w,h)
                    self.assertEqual(len(rows),h,(w,h,prefix))
                    self.assertTrue(all(cells.cell_len(r.text)<=w for r in rows),(w,h,prefix))
                    hits=a.menu_items()
                    if hits:
                        selected=hits[pick%len(hits)]
                        labels=[row for row,cmd in a.menu_mouse.items() if cmd==selected]
                        self.assertTrue(labels,(w,h,prefix))
                        self.assertTrue(all(rows[i-1].role=="focus" for i in labels))
                    else:
                        self.assertFalse(a.menu_mouse,(w,h,prefix))
        a.text="/model "
        rows=a.draw(84,18)
        self.assertTrue(any("/model --device-budget-mib" in r.text for r in rows))
        rows=a.draw(14,8)
        idx=max(i for i,name in a.menu_mouse.items() if name=="/model --device-budget-mib ")
        a.key(f"MOUSE,0,2,{idx}")
        self.assertEqual(a.text,"/model --device-budget-mib ")
        self.assertFalse(a.turn)

    def test_compact_command_search_shows_distinct_actions_and_position(self):
        a=self.app
        a.commands=("/scheduler status","/scheduler pause","/scheduler resume")
        a.search="sched"
        rows=a.draw(16,8)
        self.assertIn("1/3",rows[0].text)
        for index,action in enumerate(("status","pause","resume")):
            self.assertIn(action,rows[index+2].text)
            small=a.draw(10,4)
            self.assertIn(f"{index+1}/3",small[0].text)
            self.assertIn(action,small[2].text)
            if index<2:a.key("DOWN")
        a.key("ENTER")
        self.assertEqual(a.text,"/scheduler resume")
        self.assertFalse(a.turn)

    def test_single_row_options_and_wide_labels_keep_their_action(self):
        a=self.app
        a.commands=("/scheduler status","/scheduler pause","/scheduler resume")
        a.text="/scheduler "
        a.cursor=len(a.text)
        for index,action in enumerate(("status","pause","resume")):
            rows=a.draw(10,4)
            self.assertIn(action,rows[1].text)
            self.assertEqual(a.menu_mouse[2],a.commands[index])
            if index<2:a.key("DOWN")
        a.key("MOUSE,0,3,2")
        self.assertEqual(a.text,"/scheduler resume")
        a.commands=("/scheduler 一時停止","/scheduler 再開")
        a.search="sched"
        rows=a.draw(12,6)
        self.assertIn("一時停止",rows[2].text)
        self.assertIn("再開",rows[3].text)
        self.assertTrue(all(cells.cell_len(r.text)<=12 for r in rows))

    def test_shrinking_below_menu_size_prevents_hidden_selection(self):
        a=self.app
        a.text="/sc"
        a.cursor=len(a.text)
        a.draw(46,10)
        self.assertTrue(a.menu_mouse)
        a.draw(8,2)
        self.assertFalse(a.menu_mouse)
        a.key("TAB")
        self.assertEqual(a.text,"/sc")
        a.key("\x10")
        a.key("TAB")
        self.assertEqual(a.search,"sc")
        a.draw(45,12)
        a.key("TAB")
        self.assertIsNone(a.search)

    def test_cursor_never_splits_combining_marks_flags_or_joined_emoji(self):
        a=self.app
        for unit in ("e\u0301","日","👩‍💻","👍🏽","🇨🇦","☀️"):
            a.text=""
            a.cursor=0
            for ch in "L"+unit+"R":a.key(ch)
            self.assertEqual(a.text,"L"+unit+"R")
            a.key("LEFT")
            a.key("LEFT")
            self.assertEqual(a.cursor,1)
            a.key("RIGHT")
            self.assertEqual(a.cursor,len(unit)+1)
            a.key("BACKSPACE")
            self.assertEqual((a.cursor,a.text),(1,"LR"))
            a.insert(unit)
            a.key("LEFT")
            a.key("DELETE")
            self.assertEqual((a.cursor,a.text),(1,"LR"))
            self.assertIn(unit+"▏",Menu.input_line("Find ","x"*80+unit,24))
        a.text="a\n字"
        a.cursor=2
        a.key("BACKSPACE")
        self.assertEqual(a.text,"a字")

    def test_long_draft_and_search_keep_the_cursor_and_recent_text(self):
        a=self.app
        for length in range(64,140):
            a.text="A"*length+"B"
            a.cursor=len(a.text)
            self.assertIn("A"*33+"B▏",a.draw(42,16)[-2].text)
        a.text="日本語 👩‍💻 "*24
        a.cursor=len(a.text)
        self.assertIn("👩‍💻 ▏",a.draw(44,22)[-2].text)
        a.key("LEFT")
        self.assertIn("👩‍💻▏",a.draw(44,22)[-2].text)
        a.search="x"*80+"終"
        self.assertIn("終▏",a.draw(26,7)[1].text)

    def test_delayed_utf8_survives_split_reads(self):
        read,write=os.pipe()
        self.addCleanup(os.close,read)
        self.addCleanup(os.close,write)
        for char in ("é","漢","🙏"):
            for i,b in enumerate(char.encode()):
                os.write(write,bytes([b]))
                self.assertEqual(read_key(read,.1),char if i==len(char.encode())-1 else None)
        os.write(write,b"\xe5")
        self.assertIsNone(read_key(read,.1))
        os.write(write,b"\x03")
        self.assertEqual(read_key(read,.1),"CTRL_C")

    def test_reading_stays_put_across_tokens_completion_and_return_to_live(self):
        a=self.app
        a.command("demo")
        lines="\n".join(f"Line {i}" for i in range(1,101))
        def update(value="",event="delta"):
            a.events.put((a.token,event,("answer",0,value,{}) if event=="delta" else {}))
            a.drain()
            return [r.text for r in a.draw(71,22)]
        update(lines)
        a.key("PAGEUP")
        before=update()
        self.assertIn("End to follow","\n".join(before))
        after=update("\nNew text 1\nNew text 2")
        done=update(event="done")
        self.assertEqual(before[1:12],after[1:12])
        self.assertEqual(before[1:12],done[1:12])
        self.assertIn("new below","\n".join(done))
        self.assertIn("End to follow","\n".join(done))
        a.key("END")
        self.assertIsNone(a.scroll_history)
        self.assertIn("New text 2",str(a.draw(71,22)))
        a.key("PAGEUP")
        a.command("/new")
        self.assertIsNone(a.scroll_history)
        self.assertNotIn("New text",str(a.draw(71,22)))

    def test_fleet_badge_refreshes_asynchronously_without_blocking_draw(self):
        import threading, time, types
        a=self.app
        gate=threading.Event()
        calls=[]
        class SlowServices:
            def fleet_status(self, ctx):
                calls.append(ctx)
                gate.wait(2.0)
                return "fleet · 8/16"
        a.controls=types.SimpleNamespace(
            commands=lambda _app: types.SimpleNamespace(local=True,services=SlowServices())
        )
        a._fleet_badge=""
        a._fleet_badge_at=-15.
        a._fleet_badge_busy=False
        a.redraw=False
        t0=time.monotonic()
        first=a.fleet_badge()
        elapsed=time.monotonic()-t0
        self.assertEqual(first,"")
        self.assertLess(elapsed,0.2)
        # Calling again while busy must not spawn duplicate refreshes.
        self.assertEqual(a.fleet_badge(),"")
        gate.set()
        deadline=time.monotonic()+2.0
        while a._fleet_badge_busy and time.monotonic()<deadline:
            time.sleep(0.01)
        self.assertEqual(len(calls),1)
        self.assertEqual(a.fleet_badge(),"fleet · 8/16")
        self.assertTrue(a.redraw)


if __name__=="__main__":
    unittest.main()

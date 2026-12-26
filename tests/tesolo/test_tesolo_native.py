"""Run with /usr/bin/python3 -m unittest test_tesolo_native. No real network or user data."""
import json
import os
import threading
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path

import tesolo_native as t
import tesolo_chat as c
from tesolo_lens_live import LiveSession,identity

def frame(cid,**other):
    atom=dict(id=3,token=" word",coefficient=.45,score=1.5,rank=3,gradient_norm=1,lens_probability=.001)
    return dict(dict(state="observed",ok=True,completion=cid,checkpoint="abc",layer=39,n_layer=40,
                revision=0,position=12,phase="thinking",atoms=[atom],token_id=3,candidates=[atom],
                vectors=[],applied=False,pin_ids=[],watched=[],read_version=1,n_embd=2048,residual_norm=2.,
                dictionary_size=200,head_samples=5,head_relative_error=.0001,fit_energy=.05,model="example"),**other)

class TestNative(unittest.TestCase):
    def app(self):
        a=t.App(t.parser().parse_args(["--ephemeral"]))
        self.addCleanup(lambda:a.lens.close())
        return a

    def test_theme_and_resize(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ,TESOLO_HOME=root,TESOLO_LIGHT="1",COLUMNS="137",LINES="46"):
            a=self.app()
            self.assertEqual(a.appearance,Path(root))
            for mode in ("light","dark","auto"):
                a.command("/theme "+mode)
                self.assertEqual((Path(root)/"tesolo-theme").read_text().strip(),mode)
                self.assertEqual(t.palette(a.appearance)["card"],"0F0F14" if mode=="dark" else "FFFFFF")
            a.command("/theme")
            self.assertIn("Auto · light",a.status)
            a.text="/theme invalid"
            a.key("ENTER")
            self.assertEqual(a.text,"/theme invalid")
            self.assertIn("Use /theme",a.status)
            self.assertEqual((Path(root)/"tesolo-theme").read_text().strip(),"auto")
            with patch.object(t.os,"get_terminal_size",return_value=os.terminal_size((42,16))):
                self.assertEqual(t.terminal_size(1),(41,16))
            self.assertEqual(a.waiting,[])

    def test_hidden_phase_is_counted_and_not_saved(self):
        d=c.Delta()
        for part in ["<th","ink>sample", " data</thi", "nk>ready","!"]:
            d.push({"choices":[{"delta":{"content":part}}]})
        self.assertEqual(d.answer,"ready!")
        self.assertEqual(d.reason_chars,len("sample data"))
        self.assertEqual(d.phase,"answer")
        self.assertNotIn("sample",str(vars(d)))

    def test_streams_are_separate_and_thinking_is_never_saved(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(t,"HOME",Path(temp)), \
                patch.object(t,"later"),patch.object(t.LiveSession,"start"):
            a=t.App(t.parser().parse_args(["--tools","off"]))
            self.addCleanup(lambda:a.lens and a.lens.close())
            self.assertIn("/thinking on",a.commands)
            self.assertNotIn("/cot",a.commands)
            a.command("/thinking on")
            a.model="example-model"
            a.begin("hello")
            self.assertTrue(a.turn.show_cot)
            with patch.object(c,"connection") as factory:
                response=factory.return_value.getresponse.return_value.__enter__.return_value
                response.status=200
                response.__iter__.return_value=[
                    b'data: {"choices":[{"delta":{"reasoning_content":"phase demo "}}]}\n',
                    b'data: {"choices":[{"delta":{"content":"<thi"}}]}\n',
                    b'data: {"choices":[{"delta":{"content":"nk>second part</think>reply"},"finish_reason":"stop"}]}\n']
                a.turn.run()
            a.drain()
            rendered="\n".join(row.text for row in a.draw(80,24))
            self.assertIn("phase demo second part",rendered)
            self.assertIn("reply",rendered)
            self.assertNotIn("phase demo",str(a.transcript)+str(a.book.messages)+a.book.path.read_text())
            a.command("/thinking off")
            self.assertFalse(a.cot)
            self.assertNotIn("phase demo",str(a.draw(60,14)))
            a.begin("hello again")
            self.assertFalse(a.turn.show_cot)
            self.assertNotIn("phase demo",str(a.turn.messages))
            a.command("/thinking on")
            self.assertTrue(a.turn.show_cot)
            a.command("/stop")

    def test_jlens_on_off_rebinds_the_same_turn_and_clear_retires_it(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(t,"HOME",Path(temp)), \
                patch.object(t,"later"),patch.object(t.LiveSession,"start") as start:
            a=t.App(t.parser().parse_args([]))
            self.addCleanup(lambda:a.lens and a.lens.close())
            first=a.lens
            a.book.append("prompt","answer")
            sid=a.book.id
            a.command("/limit 16K")
            original=a.limit
            a.begin("work")
            active=a.turn
            a.command("/jlens off")
            self.assertTrue(first._stop.is_set())
            self.assertIsNone(a.lens)
            self.assertIs(active,a.turn)
            self.assertEqual(len(a.draw(30,10)),10)
            self.assertNotIn("CONCEPT",str(a.draw(90,30)))
            a.command("/jlens on")
            self.assertEqual(start.call_count,2)
            a.command("/jlens on")
            self.assertEqual(start.call_count,2)
            a.command("/jlens toggle")
            self.assertFalse(a.viewer)
            a.enter_busy_mode="queue"
            a.command("draft")
            old=a.token
            a.command("/clear")
            self.assertIsNone(a.turn)
            self.assertIsNone(a.lens)
            self.assertEqual(a.held_drafts,["draft"])
            self.assertNotEqual(sid,a.book.id)
            self.assertEqual(a.limit,original)
            a.events.put((old,"thinking","stale"))
            a.events.put((old,"done",{}))
            a.drain()
            self.assertFalse(a.cot)
            self.assertFalse(a.transcript)
            self.assertFalse(a.book.messages)
            self.assertFalse(a.history)
            self.assertEqual(c.Archive(a.book.root,sid).messages[-1]["content"],"answer")
            a=t.App(t.parser().parse_args([]))
            self.assertFalse(a.viewer)
            a.command("/jlens on")
            a.lens.close()

    def test_display_controls_reject_invalid_choices(self):
        a=self.app()
        for command in ("/thinking 1", "/clear yes", "/jlens four"):
            with self.assertRaises(ValueError):a.command(command)

    def test_readable_inline_menu_selection_resize_escape_and_paste(self):
        a=self.app()
        a.key("/")
        rows=a.draw(80,24)
        self.assertIn("Commands",str(rows))
        self.assertIn("Show model, limits and controls",str(rows))
        self.assertTrue(all(t.cell_len(row.text)<=80 for row in rows))
        for w,h in [(58,16),(38,9),(31,10),(29,9),(25,7),(108,40)]:
            fitted=a.draw(w,h)
            self.assertEqual(len(fitted),h)
            self.assertTrue(all(t.cell_len(row.text)<=w for row in fitted))
        a.key("DOWN")
        chosen=a.menu_items()[1]
        a.key("TAB")
        self.assertEqual(a.text,chosen)
        a.key("CTRL_U")
        for c in "/think":a.key(c)
        self.assertEqual(len(a.menu_items()),1)
        a.key("TAB")
        self.assertEqual(a.text,"/thinking")
        a.key(" ")
        a.draw(72,20)
        row=next(y for y,cmd in a.menu_mouse.items() if cmd=="/thinking off")
        a.key("MOUSE,0,8,"+str(row))
        self.assertEqual(a.text,"/thinking off")
        a.key("ENTER")
        self.assertFalse(a.show_cot)
        a.key("/")
        a.key("ESC")
        self.assertEqual(a.text,"")
        a.key("PASTE")
        for ch in "/new":a.key(ch)
        self.assertFalse(a.menu_items())
        a.key("PASTE_END")
        self.assertEqual(a.text,"/new")
        a.key("ESC")
        self.assertFalse(a.menu_items())
        self.assertFalse(a.turn)

    def test_slash_menu_never_executes_partial_commands(self):
        a=self.app()
        before=a.book.id
        a.key("/")
        a.key("c")
        a.key("l")
        a.key("ENTER")
        self.assertEqual(a.text,"/clear")
        self.assertEqual(a.book.id,before)
        a.key("ENTER")
        self.assertNotEqual(a.book.id,before)
        self.assertEqual(a.text,"")

    def test_tool_arguments_across_packets(self):
        d=c.Delta()
        for name,params in [("read",'{"pa'),("_file",'th":"x"}')]:
            d.push(dict(choices=[dict(delta=dict(tool_calls=[dict(index=0,function=dict(name=name,arguments=params))]))]))
        self.assertEqual(d.tools()[0]["function"],dict(name="read_file",arguments='{"path":"x"}'))
        self.assertEqual(d.phase,"tool")

    def test_raw_prefilled_reasoning_is_withheld_even_with_a_split_close(self):
        d=c.Delta()
        for part in ("sample"," data<","/thi","nk>ready"):
            d.push({"choices":[{"delta":{"content":part}}]})
            self.assertNotIn("sample",d.answer)
        self.assertEqual(d.answer,"ready")
        self.assertEqual(d.reason_chars,len("sample data"))
        self.assertNotIn("sample",str(vars(d)))
        for reason in ("stop","length"):
            d=c.Delta()
            d.push({"choices":[{"delta":{"content":"plain"}}]})
            self.assertFalse(d.answer)
            d.push({"choices":[{"finish_reason":reason}]})
            self.assertEqual(d.answer,"plain" if reason=="stop" else "")
        d=c.Delta(False)
        d.push({"choices":[{"delta":{"content":"plain"}}]})
        self.assertEqual(d.answer,"plain")

    def test_budget_is_optional_and_bounded(self):
        for mode in ("off","low"):
            p=c.chat_request("local",[],mode,1000,None)
            self.assertNotIn("reasoning_budget_tokens",p)
            self.assertEqual(p["reasoning_format"],"deepseek")
        self.assertEqual(c.chat_request("local",[],"low",1000,None,384)["reasoning_budget_tokens"],384)

    def test_reply_budget_per_chat_follows_live_slot(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ,QWEN4_STATE_ROOT=tmp):
            a=self.app()
            self.assertEqual(a.limit,8192)
            root=Path(tmp)/"runtime"
            root.mkdir()
            path=root/"desktop-slot-0.json"
            def update(n):
                path.write_text(json.dumps(dict(active=True,slot=0,locked_preset_config=dict(output_limit=n))))
            update(16384)
            a.command("/limit")
            self.assertIn("Preset",a.status)
            self.assertEqual(a.limit,16384)
            a.command("/limit 2.5k")
            update(18022)
            self.assertEqual(a.limit,2560)
            a.command("/limit auto")
            self.assertEqual(a.limit,18022)
            a.command("/limit 80K")
            self.assertEqual(a.limit,81920)
            a.command("/new")
            self.assertEqual(a.limit,18022)
            self.assertEqual(t.parser().parse_args(["--limit","16K"]).limit,16384)
            with self.assertRaises(ValueError):a.command("/limit 0")

    def test_transport_recovers_only_before_sending(self):
        from unittest.mock import MagicMock
        for fault in ("refused","cut","length","bad","busy"):
            with self.subTest(fault=fault),tempfile.TemporaryDirectory() as tmp,patch.dict(os.environ,QWEN4_STATE_ROOT=tmp):
                events=[]
                wire=MagicMock()
                if fault=="refused":wire.connect.side_effect=[ConnectionRefusedError(),None]
                resp=wire.getresponse.return_value.__enter__.return_value
                resp.status=503 if fault=="busy" else 200
                reason="length" if fault=="length" else "stop"
                rows=[b'data: {"choices":[{"delta":{"content":"Hello"}}]}\n']
                if fault!="cut":rows.append(b"data: "+json.dumps({"choices":[{"finish_reason":reason}]}).encode()+b"\n")
                if fault=="bad":rows=[b"data: Broken\n"]
                if fault=="length":
                    resp.__iter__.side_effect=[
                        iter(rows),
                        iter([b'data: {"choices":[{"delta":{"content":" continued"},"finish_reason":"stop"}]}\n']),
                    ]
                else:
                    resp.__iter__.return_value=rows
                turn=c.Turn(18110,"test","local","off",100,None,[],"test",lambda k,v:events.append((k,v)))
                turn.read_limit=lambda:303
                with patch.object(c,"connection",return_value=wire),patch.object(turn.cancelled,"wait",return_value=False):
                    turn.run()
                self.assertEqual(wire.request.call_count,2 if fault=="length" else 1)
                self.assertEqual(json.loads(wire.request.call_args.args[2])["max_tokens"],303)
                if fault=="refused":
                    self.assertEqual(events[-1][0],"done")
                    self.assertIn(("reconnect",None),events)
                elif fault=="length":
                    self.assertEqual(events[-1][0],"done")
                    self.assertIn(("auto_continue","Continuing after token limit"),events)
                    self.assertIsNone(c.runtime.last_failure(18110))
                else:
                    self.assertEqual(events[-1][0],"error")
                    self.assertEqual(c.runtime.last_failure(18110)["code"],{"cut":"stream","busy":"backend","bad":"invalid_stream"}[fault])
        with self.assertRaises(ValueError):c.chat_request("local",[],"high",256,None,256)

    def test_reconnect_gets_health_before_sending_once(self):
        from unittest.mock import MagicMock
        for state,count in (("up",1),("unready",0),("changed",0)):
            with self.subTest(state=state),tempfile.TemporaryDirectory() as tmp,patch.dict(os.environ,QWEN4_STATE_ROOT=tmp):
                folder=Path(tmp)/"runtime"
                folder.mkdir()
                (folder/"colab-slot-1.json").write_text('{"session_name":"local-test"}')
                events=[]
                turn=c.Turn(18110,"fixture","local","off",1024,None,[],"example",lambda k,v:events.append((k,v)))
                wire=MagicMock()
                response=wire.getresponse.return_value.__enter__.return_value
                response.status=200
                response.__iter__.return_value=[b'data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n']
                with patch.object(c,"connection",return_value=wire),patch.object(c.runtime,"endpoint_health",return_value="unready"), \
                     patch.object(c.runtime,"wait_for_ready",return_value=state):
                    turn.run()
                self.assertIn(("reconnect",None),events)
                self.assertEqual(wire.request.call_count,count)
                self.assertEqual(events[-1][0],"done" if count else "error")
                if not count:self.assertIn("was not sent",events[-1][1])

    def test_tool_results_remain_with_the_same_allocation(self):
        from unittest.mock import MagicMock
        with tempfile.TemporaryDirectory() as tmp,patch.dict(os.environ,QWEN4_STATE_ROOT=tmp):
            folder=Path(tmp)/"runtime"
            folder.mkdir()
            slot=folder/"colab-slot-1.json"
            def bind(ident):
                slot.write_text(json.dumps(dict(session_name="fixture",allocation_id=ident)))
            bind("one")
            workspace=MagicMock()
            def change(*args):
                bind("two")
                return "local tool output"
            workspace.run.side_effect=change
            wire=MagicMock()
            response=wire.getresponse.return_value.__enter__.return_value
            response.status=200
            call=dict(index=0,id="test",type="function",function=dict(name="list",arguments="{}"))
            delta=dict(choices=[dict(delta=dict(tool_calls=[call]),finish_reason="tool_calls")])
            response.__iter__.return_value=[b'data: '+json.dumps(delta).encode()+b'\n']
            events=[]
            turn=c.Turn(18110,"demo","local","off",512,workspace,[],"demo",lambda k,v:events.append((k,v)))
            with patch.object(c,"connection",return_value=wire),patch.object(c.runtime,"endpoint_health",return_value="up"):
                turn.run()
            self.assertEqual(workspace.run.call_count,1)
            self.assertEqual(wire.request.call_count,1)
            self.assertEqual(events[-1][0],"error")
            self.assertIn("GPU changed",events[-1][1])
            self.assertNotIn("local tool output",str(events))

    def test_failed_followups_are_bound_to_their_turn(self):
        from unittest.mock import Mock
        for next_step in ("/new","unrelated","/retry","/stop"):
            with self.subTest(next_step=next_step):
                a=self.app()
                token=a.token=object()
                a.turn=Mock()
                a.start=0
                a.retry_at=0
                a.active_prompt="first"
                a.enter_busy_mode="queue"
                a.command("sensitive older draft")
                if next_step!="/stop":
                    a.events.put((token,"length",16000))
                    a.drain()
                sent=[]
                with patch.object(t,"later",side_effect=lambda _:sent.append(a.active_prompt)),\
                     patch.object(t.LiveSession,"start"):
                    a.command(next_step)
                    if next_step in ("/new","/stop"):
                        a.command("unrelated")
                    a.answer="new answer"
                    a.events.put((a.token,"done",{}))
                    a.drain()
                if next_step=="/retry":
                    self.assertEqual(sent,["first","sensitive older draft"])
                    continue
                self.assertEqual(sent,["unrelated"])
                self.assertFalse(a.waiting)
                self.assertNotIn("sensitive",str(a.book.messages))
                a.text="/queue edit"
                a.key("ENTER")
                self.assertIsNone(a.turn)
                self.assertEqual((a.text,a.cursor),("sensitive older draft",len("sensitive older draft")))
                a.key("UP")
                a.key("DOWN")
                self.assertEqual(a.text,"sensitive older draft")

    def test_server_closed_after_request_is_not_replayed_and_length_recovers(self):
        from unittest.mock import MagicMock
        with tempfile.TemporaryDirectory() as tmp,patch.dict(os.environ,QWEN4_STATE_ROOT=tmp):
            events=[]
            def turn():
                return c.Turn(18110,"demo","local","off",512,None,[],"example",lambda k,v:events.append((k,v)))
            wire=MagicMock()
            wire.getresponse.side_effect=c.http.client.RemoteDisconnected()
            with patch.object(c,"connection",return_value=wire):
                turn().run()
            self.assertEqual(wire.request.call_count,1)
            self.assertEqual(c.runtime.last_failure(18110)["code"],"stream")
            self.assertEqual(events[-1][0],"error")
            wire.getresponse.side_effect=None
            response=wire.getresponse.return_value.__enter__.return_value
            response.status=200
            response.__iter__.side_effect=[
                iter([b'data: {"choices":[{"finish_reason":"length"}]}\n']),
                iter([b'data: {"choices":[{"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n']),
            ]
            with patch.object(c,"connection",return_value=wire):
                turn().run()
            self.assertEqual(wire.request.call_count,3)
            self.assertEqual(events[-1][0],"done")
            self.assertIn("recovered_at",c.runtime.last_failure(18110))

    def test_progressive_workspace_turn_and_repeated_results(self):
        from unittest.mock import MagicMock
        with tempfile.TemporaryDirectory() as tmp,patch.dict(os.environ,QWEN4_STATE_ROOT=tmp):
            for repeated in (False,True):
                events=[]
                workspace=MagicMock()
                workspace.run.side_effect=lambda _,args: "local result " + args["path"]
                wire=MagicMock()
                response=wire.getresponse.return_value.__enter__.return_value
                response.status=200
                def result():
                    data=json.loads(wire.request.call_args.args[2])
                    hop=wire.request.call_count-1
                    if data.get("tool_choice")=="none" or hop==14:
                        choice=dict(delta=dict(content="done"),finish_reason="stop")
                    else:
                        fn=dict(name="read_file",arguments=json.dumps({"path":"same" if repeated else str(hop)}))
                        choice=dict(delta=dict(tool_calls=[dict(index=0,function=fn)]),finish_reason="tool_calls")
                    return iter([b"data: "+json.dumps({"choices":[choice]}).encode()+b"\n"])
                response.__iter__.side_effect=result
                turn=c.Turn(18110,"demo","local","off",512,workspace,[],"demo",lambda k,v:events.append((k,v)))
                with self.subTest(repeated=repeated),patch.object(c,"connection",return_value=wire):
                    turn.run()
                    self.assertEqual(events[-1][0],"done")
                    self.assertEqual(workspace.run.call_count,3 if repeated else 14)
                    self.assertEqual(wire.request.call_count,15)
                    self.assertNotIn("local result",str(events))

    def test_valid_finish_survives_bad_optional_usage_and_dropped_trailer(self):
        from unittest.mock import MagicMock
        with tempfile.TemporaryDirectory() as tmp,patch.dict(os.environ,QWEN4_STATE_ROOT=tmp):
            wire=MagicMock()
            response=wire.getresponse.return_value.__enter__.return_value
            response.status=200
            def result():
                yield b'data: {"choices":[{"delta":{"content":"reply"},"finish_reason":"stop"}]}\n'
                yield b'data: {"choices":[],"usage":{"prompt_tokens_details":[],"completion_tokens":"?"}}\n'
                raise c.http.client.IncompleteRead(b"")
            response.__iter__.side_effect=result
            events=[]
            turn=c.Turn(18110,"demo","local","off",512,None,[],"demo",lambda k,v:events.append((k,v)))
            with patch.object(c,"connection",return_value=wire):
                turn.run()
            self.assertEqual(wire.request.call_count,1)
            self.assertEqual(events[-1],("done",{}))
            self.assertIsNone(c.runtime.last_failure(18110))

    def test_stopping_slot_is_not_used_for_a_new_turn(self):
        with tempfile.TemporaryDirectory() as tmp,patch.dict(os.environ,QWEN4_STATE_ROOT=tmp):
            folder=Path(tmp)/"runtime"
            folder.mkdir()
            (folder/"colab-slot-1.json").write_text(json.dumps(
                dict(session_name="demo",allocation_id="one",release_requested=True)))
            events=[]
            turn=c.Turn(18110,"demo","local","off",512,None,[],"demo",lambda k,v:events.append((k,v)))
            with patch.object(c,"connection") as connect:
                turn.run()
            connect.assert_not_called()
            self.assertEqual(events[-1][0],"error")
            self.assertIn("stopping",events[-1][1])

    def test_workspace_does_not_follow_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)
            root=p/"workspace"
            root.mkdir()
            (root/"file.txt").write_text("one\ntwo\n")
            (root/".env").write_text("secret")
            (p/"other").write_text("secret")
            (root/"out").symlink_to(p/"other")
            (root/"alias").symlink_to(p)
            os.link(p/"other",root/"hardlink")
            tools=c.Workspace(root)
            for path in ["../other",str(p/"other"),"out","hardlink","alias/other",".env","./.env"]:
                self.assertNotIn("secret",tools.run("read_file",dict(path=path)))
            self.assertEqual(tools.run("find_text",dict(path="file.txt",text="two")),"2 two")
            self.assertNotIn("out",tools.run("list_files",{}))

    def test_private_transcript_has_no_cache_or_lens(self):
        with tempfile.TemporaryDirectory() as tmp:
            s=c.Archive(tmp)
            s.append("foo","bar")
            self.assertEqual(s.path.stat().st_mode&0o777,0o600)
            self.assertEqual(set(json.loads(s.path.read_text())),{"time","user","answer"})
            self.assertEqual(c.Archive(tmp,s.id).messages,s.messages)
            with self.assertRaises(ValueError):c.Archive(tmp,"../wrong")

    def test_single_session_private_endpoint(self):
        with self.assertRaises(ValueError):c.connection(18101)
        with patch.object(c,"request",return_value=dict(ok=True,session="different")):
            self.assertFalse(c.lens_request(18100,"abcd")()["ok"])
        for effort in c.EFFORTS:
            p=c.chat_request("local",[],effort,180,None)
            self.assertNotIn("tools",p)
            self.assertEqual(p["chat_template_kwargs"],{"reasoning_effort":effort} if effort!="off" else {"enable_thinking":False})

    def test_steering_lifetime(self):
        edit="steer check // guess 5%"
        loop="loop verify on=8 every=32 times=4"
        current="loop current on=1 every=1 times=0"
        for commands,expected in [
                ([edit],[]),(["edit +test 5%"],[]),(["hook verify"],[]),
                ([edit,loop],[loop]),([edit,current],[edit,current]),
                ([loop,edit],[loop]),([loop,"loop stop"],[]),([loop,"clear"],[]),
                ([loop,"loop pause"],[loop,"loop pause"]),
                ([loop,"loop pause","loop resume"],[loop]),
                (["loop verify times=1"],["loop verify times=1"])]:
            with self.subTest(commands=commands):
                calls=[]
                def send(**kw):
                    calls.append(kw)
                    return frame(kw["completion"],revision=kw["revision"]+1)
                session=LiveSession(send)
                self.addCleanup(session.close)
                session.boundary(True)
                session.receive(frame("a"),session._epoch)
                for command in commands:
                    self.assertTrue(session.submit(t.live_operation(command),identity(session.snapshot().current)))
                    session._command.join(1)
                self.assertFalse(any("_once" in c for c in calls))
                for cid in ("b","c","other"):
                    calls.clear()
                    session.boundary(False)
                    session.boundary(True)
                    for rev in range(3):
                        session.receive(frame(cid,revision=rev,checkpoint="different" if cid=="other" else "abc"),session._epoch)
                        session._command.join(1)
                    want=[] if cid=="other" else expected
                    self.assertEqual(calls,[dict(t.live_operation(op),completion=cid,revision=i,layer=39) for i,op in enumerate(want)])

    def test_hotload_same_chat_settings_and_binding(self):
        with tempfile.TemporaryDirectory() as directory,patch.object(t,"HOME",Path(directory)):
            args=t.parser().parse_args(["--port","18110","--tools","full","--effort","xhigh"])
            a=t.App(args)
            self.addCleanup(a.lens.close)
            a.book.append("prompt","reply")
            a.controls.state.update(fleet=True,fleet_engine="v6",fleet_scope="test")
            a.held_drafts=["unsent"]
            a.turn=object()
            with self.assertRaisesRegex(ValueError,"Wait for the turn"):a.command("/hotload")
            self.assertFalse(a.closed)
            a.turn=None
            with patch.object(t,"installed_release",return_value=Path(directory)),patch.object(a,"check_allocation"):
                a.command("/hotload")
            argv,data=a.reload_plan
            b=t.App(t.parser().parse_args(argv[3:]))
            self.addCleanup(b.lens.close)
            with patch.object(b,"connect_tools") as connect,patch.object(b,"check_allocation"):
                b.restore_hotload(json.loads(data))
                connect.assert_called_once_with(discover=True)
                with self.assertRaises(t.GPUUnavailable):
                    b.restore_hotload(dict(json.loads(data),allocation=["different"]))
            self.assertEqual(b.book.messages,a.book.messages)
            self.assertEqual(b.book.id,a.book.id)
            self.assertEqual(b.held_drafts,a.held_drafts)
            self.assertEqual(b.controls.state["fleet_engine"],"v6")
            self.assertEqual((b.port,b.tool_mode,b.effort),(18110,"full","xhigh"))
            a.controls.close()
            b.controls.close()

    def test_manual_edits_do_not_survive_hotload_or_idle_loop_stop(self):
        a=self.app()
        a.lens._remember(t.live_operation("edit +test 3%")|dict(layer=39))
        self.assertEqual(a.lens.loop_state()["plan"],[])
        a.lens._remember(t.live_operation("loop current")|dict(layer=39))
        b=self.app()
        b.lens.restore_loop(json.loads(json.dumps(a.lens.loop_state())))
        self.assertTrue(b.lens.looping)
        b.command("/jlens loop stop")
        self.assertFalse(b.lens.looping)

    def test_turn_boundary_drops_stale_edits_and_keeps_history_only_until_next_step(self):
        e=threading.Event()
        def request(**kw):
            e.wait(1)
            return frame("A",revision=1,applied=True)
        s=LiveSession(request)
        try:
            a=frame("A")
            s.boundary(True)
            s.receive(a,s._epoch)
            self.assertTrue(s.submit({"edit":"+test"},identity(a)))
            s.boundary(False)
            self.assertFalse(s.snapshot().current)
            self.assertEqual(len(s.snapshot().recent),1)
            s.boundary(True)
            s.receive(a,s._epoch)
            self.assertFalse(s.snapshot().recent)
            s.receive(frame("B"),s._epoch)
            e.set()
            s._command.join(1)
            self.assertEqual(s.snapshot().current["completion"],"B")
            self.assertEqual(s.snapshot().current["revision"],0)
        finally:e.set();s.close()

    def test_nonblocking_edits_have_no_side_effect_on_chat_and_visible_draft_survives(self):
        a=self.app()
        with patch.object(t,"later"),patch.object(a.lens,"start"):
            a.command("Prompt")
            a.insert("draft")
            a.key("F2")
            self.assertIsNotNone(a.focus)
            a.key("q")
            self.assertEqual(a.text,"draft")
            a.command("/jlens edit +green 4%")
            self.assertTrue(a.lens.snapshot().queued)
            a.command("/jlens cancel")
            self.assertFalse(a.lens.snapshot().queued)
            a.enter_busy_mode="queue"
            a.command("follow-up")
            self.assertEqual(a.waiting,["follow-up"])
            self.assertEqual(a.turn.messages[-1]["content"],"Prompt")
            a.cancel()
            self.assertFalse(a.waiting)
            self.assertFalse(a.lens.snapshot().current)

    def test_prefix_edit_follows_only_the_originating_model_call(self):
        for early in (True,False):
            a=self.app()
            sent=[]
            with patch.object(t,"later"),patch.object(a.lens,"start"),patch.object(t,"lens_request",
                    return_value=lambda **p:sent.append(p) or {"ok":True}):
                a.command("Calculate")
                a.key("ALT_E")
                for k in "+ocean 1%":a.key(k)
                a.lens.receive({"state":"waiting"},a.lens._epoch)
                if early:
                    a.key("ENTER")
                    self.assertTrue(a.lens.snapshot().queued)
                a.lens.receive(frame("A"),a.lens._epoch)
                if not early:a.key("ENTER")
                a.lens._command.join(1)
                self.assertEqual(len(sent),1)
                self.assertEqual(sent[0]["completion"],"A")
                self.assertIn("+ocean",sent[0]["edit"])
                a.cancel()

    def test_hops_and_interrupts_do_not_reuse_live_routes(self):
        a=self.app()
        with patch.object(t,"later"),patch.object(a.lens,"start"),patch.object(t,"lens_request",wraps=c.lens_request) as route:
            a.command("Choose a file")
            old=a.turn.route(0)
            self.assertNotEqual(old,a.book.id)
            self.assertEqual(route.call_args.args,(a.port,old,a.book.id))
            a.key("ALT_E")
            for k in "+ocean":a.key(k)
            epoch=a.lens._epoch
            a.events.put((a.token,"tool",("read_file","sample",5)))
            a.events.put((a.token,"start",1))
            a.lens.receive(frame("A"),epoch)
            a.drain()
            self.assertNotEqual(a.turn.route(1),old)
            self.assertEqual(route.call_args.args,(a.port,a.turn.route(1),a.book.id))
            a.lens.receive(frame("B"),a.lens._epoch)
            a.lens.receive(frame("A"),epoch)
            a.key("ENTER")
            self.assertFalse(a.lens.snapshot().busy)
            self.assertIn("model call ended",a.lens.snapshot().notice)
            self.assertEqual(a.lens.snapshot().current["completion"],"B")
            a.cancel()
            a.command("New task")
            self.assertNotEqual(a.turn.route(0),old)
            a.cancel()

    def test_rapid_keys_and_short_inspector(self):
        a=self.app()
        a.lens.boundary(True)
        a.lens.receive(frame("A",revision=2,vectors=[dict(enabled=True,strength=.01,id="one",name="sample")],
                             phase_version=1,edit_phase="answer"),a.lens._epoch)
        a.turn=object()
        a.add("You","Still present")
        a.start=t.time.monotonic()
        self.assertIn("r2 armed answer","\n".join(r.text for r in a.draw(48,18)))
        for key in ("F2","DOWN","2","w","HOME","DOWN","DOWN"):a.key(key)
        self.assertEqual(a.focus.view.index,2)
        detail="\n".join(r.text for r in a.draw(48,18))
        for text in ("Still present","Thinking","When to steer"):self.assertIn(text,detail)
        a.turn=None

    def test_long_chat_only_formats_visible_tail(self):
        a=self.app()
        a.add("TESolo","slow\n"*10000+"New line")
        with patch.object(t,"wrapped",wraps=t.wrapped) as wrap:
            rows=a.transcript_rows(80,10)
            self.assertIn("New line",rows[-2].text)
            self.assertLessEqual(wrap.call_count,10)
        self.assertEqual([s.strip() for s in t.wrapped("  abcd efgh",8)],["abcd","efgh"])
        self.assertTrue(all(t.cell_len(s)<=7 for s in t.wrapped("漢字"*10,7)))

    def test_incremental_paragraph_matches_fresh_layout_with_wide_and_joined_text(self):
        p=t.Paragraph()
        for width in (1,2,7,13,63,16,170):
            body=""
            for part in ("word  ","next","a"*90," ", "漢字"*50, " ́́", "\u2066\t\x1b\u200c",
                         "🏴\u200d","☠️","\x00", "e","\u0301"," \u2007","🇩","🇪","a"*31):
                body+=part
                self.assertEqual(p.layout(body,width),t.wrapped(body,width))
            self.assertEqual(p.layout("changed",width),t.wrapped("changed",width))

    def test_repeat_draw_and_incremental_token_reuse_visible_paragraph_without_moving_scroll(self):
        app=self.app()
        body="東京 prices · 今日 👩‍🔬 "*1024
        app.add("TESolo",body)
        initial=app.transcript_rows(84,16)
        with patch.object(t,"wrapped",wraps=t.wrapped) as render:
            self.assertEqual(app.transcript_rows(84,16),initial)
            render.assert_not_called()
            app.transcript[-1]=("TESolo",body+" end")
            after=app.transcript_rows(84,16)
            self.assertIn("end",after[-2].text)
            self.assertLess(len(render.call_args.args[0]),160)
        app.key("PAGEUP")
        scrolled=app.transcript_rows(84,16)
        app.add("TESolo","more text")
        self.assertEqual(app.transcript_rows(84,16),scrolled)
        narrow=app.transcript_rows(27,9)
        self.assertTrue(all(t.cell_len(row.text)<=27 for row in narrow))
        app.command("/clear")
        self.assertFalse(app.paragraphs)
        self.assertFalse(app.scroll_history)
        self.assertNotIn("prices","".join(row.text for row in app.transcript_rows(84,16)))

    def test_evidence_is_reused_until_signature_changes(self):
        calls=[]
        def request(**p):
            calls.append(p)
            if len(calls)==1:return frame("trace",captures=7,evidence_etag="a",layer_stats=[{"layer":2}])
            if len(calls)==2:return frame("trace",captures=11,evidence_etag="a",position=13)
            return frame("trace",evidence_etag="b",position=14,layer_stats=[{"layer":3}])
        s=LiveSession(request)
        try:
            s.start()
            for i in range(3):
                for _ in range(100):
                    if s.snapshot().current.get("position")==12+i:break
                    t.time.sleep(.005)
                self.assertEqual(s.snapshot().current["layer_stats"],[{"layer":2 if i<2 else 3}])
                s.wake()
            for i,n in ((1,7),(2,11)):
                self.assertEqual(calls[i],dict(evidence_etag="a",seen=dict(completion="trace",revision=0,captures=n)))
        finally:s.close()

    def test_nav_safety_and_geometry(self):
        a=self.app()
        a.lens.boundary(True)
        a.add("TESolo","from log \033[2J\033]8;;\a\u202emark")
        f=frame("A")
        a.lens.receive(f,a.lens._epoch)
        a.turn=object()
        a.start=t.time.monotonic()
        for page in [None,"live","trace","quick","guide","layers","details","steer"]:
            if page:a.inspector(page)
            for w,h in [(24,7),(32,10),(48,18),(64,24),(80,24),(120,36)]:
                rows=a.draw(w,h)
                self.assertEqual(len(rows),h)
                self.assertLessEqual(max(t.cell_len(x.text) for x in rows),w)
                self.assertFalse(any("\033" in x.text or "\u202e" in x.text for x in rows))
        a.focus=None
        a.key("PASTE")
        for k in ("/","e","x","i","t","ENTER"):a.key(k)
        a.key("PASTE_END")
        self.assertFalse(a.closed)
        self.assertEqual(a.text,"/exit\n")
        a.turn=None

    def test_menu_reachable_on_thinking_and_no_activation_exposed_after_stop(self):
        a=self.app()
        a.lens.boundary(True)
        a.lens.receive(frame("A"),a.lens._epoch)
        a.turn=object()
        a.start=t.time.monotonic()
        self.assertIn("Thinking","\n".join(r.text for r in a.draw(48,18)))
        a.command("/jlens")
        self.assertIn("Sparse fit","\n".join(r.text for r in a.draw(80,24)))
        a.phase="Answering"
        self.assertIn("Answering",a.activity(80,a.lens.snapshot()).text)
        a.lens.boundary(False)
        a.turn=None
        self.assertIn("While you wait","\n".join(r.text for r in a.draw(80,24)))
        self.assertIn("Call ended","\n".join(r.text for r in a.draw(80,24)))

if __name__=="__main__":unittest.main()



class EditablePromptTests(unittest.TestCase):
    def setUp(self):
        folder=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ,XDG_CONFIG_HOME=str(folder/"config")))
        self.path=c.prompt_path()
        self.path.parent.mkdir(parents=True)
        self.folder=folder
        self.enterContext(patch.object(c.runtime,"allocation_key",return_value=None))

    def turn(self,workspace=None,history=()):
        return c.Turn(18110,"id","model","low",512,workspace,history,"hello",lambda *_:None)

    def test_live_edit_and_scope(self):
        self.assertEqual(self.turn().messages[0]["content"],c.PROMPT)
        real=self.folder/"SYSTEM_PROMPT.md"
        self.path.symlink_to(real)
        real.write_text("First\n<!-- tools -->\nWith tools\n<!-- local -->\nNative\n<!-- followup -->\nState {{permissions}}")
        first=self.turn()
        self.assertEqual(first.messages[0]["content"],"First")
        from tesolo_tools import ToolBox
        box=ToolBox(self.folder,connectors={},direct=True)
        self.addCleanup(box.close)
        turn=self.turn(box,[dict(role="user",content="earlier"),dict(role="assistant",content="reply")])
        real.write_text("Second")
        with patch.object(turn,"stream",side_effect=ValueError("stop before network")):
            turn.run()
        self.assertEqual(turn.messages[0]["content"],"First With tools\n\nNative")
        self.assertIn('"directFileAccess": true',turn.messages[-1]["content"])
        self.assertTrue(turn.messages[-1]["content"].endswith("\nhello"))
        self.assertEqual(self.turn(box).messages[0]["content"],"Second")
        self.assertEqual(first.messages[0]["content"],"First")

    def test_default_equivalence_and_invalid_file(self):
        self.path.write_text(c.DEFAULT_TEMPLATE)
        self.assertEqual(self.turn(object()).messages[0]["content"],c.PROMPT+c.AGENT)
        self.assertEqual(self.turn().template["local"],c.LOCAL_ACCESS)
        for bad in ("","<!-- tools -->\ntext","abc\n<!-- tools -->\n<!-- tools -->"):
            self.path.write_text(bad)
            with self.assertRaises(ValueError):self.turn()

    def test_editor_and_view_follow_canonical_file(self):
        from tesolo_commands import Commands
        real=self.folder/"SYSTEM_PROMPT.md"
        real.write_text("editable")
        self.path.symlink_to(real)
        cmd=Commands("chat")
        self.assertIn("editable",cmd.command("/system-prompt").message)
        self.assertEqual(cmd.command("/system-prompt path").message,str(real))
        self.assertIsNone(Commands("other",local=False).command("/system-prompt"))
        with patch("tesolo_commands._editor",return_value=["editor"]),patch("tesolo_commands.CommandJob") as spawn:
            cmd.command("/system-prompt edit")
            self.assertEqual(spawn.call_args.args[0],["editor",str(real)])
        with self.assertRaises(ValueError):cmd.command("/system-prompt edit",busy=True)


class MidworkAndUXTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder=Path(self.tmp.name)
        self.enterContext(patch.object(t,"HOME",self.folder))
        self.enterContext(patch.object(t,"later",side_effect=lambda fn,*a,**kw:fn(*a,**kw)))

    def app(self):
        args=SimpleNamespace(port=18111,model="qwen-personal-1",effort="low",limit=None,budget=None,
                             timeout=0,resume=None,ephemeral=True,workspace=str(self.folder),tools="on",
                             provider=None,endpoint=None,rental_settings=None,chat_only=False,window=None)
        with patch.object(t,"verify_gpu",return_value={"port":18111}), \
             patch.object(t.runtime,"allocation_key",return_value="alloc-1"), \
             patch.object(t.runtime,"output_limit",return_value=8192):
            return t.App(args)

    def test_mid_turn_tool_heartbeat_and_clear(self):
        calls=[]
        app=self.app()
        with patch.object(t,"report_client_activity",side_effect=lambda port,active,**kw:calls.append((port,active,kw))):
            app._sync_client_activity()
            self.assertEqual(calls,[])
            app.turn=SimpleNamespace(executing_tool=False,stop=lambda:None,progress=None,messages=[],rejected_steps=set())
            app._sync_client_activity()
            self.assertEqual(calls,[])
            app.turn.executing_tool=True
            app.phase="Running computer_exec"
            app._sync_client_activity()
            self.assertEqual(len(calls),1)
            self.assertEqual(calls[0][:2],(18111,True))
            app.turn.executing_tool=False
            app._sync_client_activity()
            self.assertEqual(len(calls),2)
            self.assertEqual(calls[1][:2],(18111,False))

    def test_manual_cancel_preserves_completed_tool_receipts(self):
        app=self.app()
        fake_turn=c.Turn(18111,"sid","qwen-personal-1","low",512,None,[],"do work",lambda *_:None)
        row=dict(role="assistant",content="",tool_calls=[{"id":"c1"}])
        fake_turn.messages.append(row)
        receipt=t.CompletedTools(fake_turn)
        receipt.rows=[row,dict(role="tool",content="ok")]
        fake_turn.progress=receipt
        app.turn=fake_turn
        with patch.object(t,"report_client_activity"):
            app.cancel()
        self.assertIs(app.retry_tools,receipt)
        self.assertFalse(app.retry_needs_fresh)
        self.assertIn("Turn stopped.",app.status)
        self.assertNotIn("/retry",app.status)

    def test_chat_offset_background_roles_light_and_dark(self):
        app=self.app()
        app.add("You","hello there")
        app.add("TESolo","hi back")
        rows=app.draw(72,16)
        roles={r.role for r in rows}
        self.assertIn("user_head",roles)
        self.assertIn("user_text",roles)
        self.assertIn("chat_head",roles)
        self.assertIn("chat_text",roles)
        from tesolo_lens_ui import DARK, LIGHT, TOKYO_NIGHT, ansi_styles
        for pal in (DARK,LIGHT,TOKYO_NIGHT):
            st=ansi_styles(pal)
            self.assertNotEqual(st["user_text"],st["chat_text"])
            self.assertNotEqual(st["chat_text"],st["space"])

    def test_ctrl_v_paste_and_mouse_drag_autocopy(self):
        app=self.app()
        app.add("TESolo","Alpha Beta Gamma")
        rows=app.draw(72,16)
        with patch.object(t,"_clipboard_read",return_value="pasted text"):
            app.key("CTRL_V")
        self.assertEqual(app.text,"pasted text")
        target_y=next(i+1 for i,r in enumerate(rows) if "Alpha Beta Gamma" in r.text)
        start_x=rows[target_y-1].text.index("Alpha")+1
        end_x=rows[target_y-1].text.index("Beta")+4
        copied=[]
        with patch.object(t,"_clipboard_copy",side_effect=copied.append):
            app.key(f"MOUSE,0,{start_x},{target_y}")
            app.key(f"MOUSE,32,{end_x},{target_y}")
            self.assertTrue(t._selection_overlay(rows,app._selection))
            app.key(f"MOUSE_UP,0,{end_x},{target_y}")
        self.assertEqual(copied,["Alpha Beta"])
        self.assertIn("Copied selection",app.status)


class RealLaterActivityTest(unittest.TestCase):
    def test_real_later_forwards_kwargs_for_client_activity(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder=Path(tmp)
            started=threading.Event()
            done=threading.Event()
            seen=[]
            def fake_report(port,active,**kw):
                seen.append((port,active,kw))
                if active:
                    started.set()
                else:
                    done.set()
            args=SimpleNamespace(port=18111,model="qwen-personal-1",effort="low",limit=None,budget=None,
                                 timeout=0,resume=None,ephemeral=True,workspace=str(folder),tools="on",
                                 provider=None,endpoint=None,rental_settings=None,chat_only=False,window=None)
            with patch.object(t,"HOME",folder), \
                 patch.object(t,"verify_gpu",return_value={"port":18111}), \
                 patch.object(t.runtime,"allocation_key",return_value="alloc-real"), \
                 patch.object(t.runtime,"output_limit",return_value=8192), \
                 patch.object(t,"report_client_activity",side_effect=fake_report):
                app=t.App(args)
                app.window=SimpleNamespace(token="tok-real")
                app.turn=SimpleNamespace(executing_tool=True,stop=lambda:None,progress=None,messages=[],rejected_steps=set())
                app.phase="Running computer_exec"
                app._sync_client_activity()
                self.assertTrue(started.wait(2.0))
                app.turn.executing_tool=False
                app._sync_client_activity()
                self.assertTrue(done.wait(2.0))
            self.assertEqual(len(seen),2)
            self.assertEqual(seen[0],(18111,True,{"window_token":"tok-real","allocation_id":"alloc-real","phase":"Running computer_exec"}))
            self.assertEqual(seen[1],(18111,False,{"window_token":"tok-real","allocation_id":"alloc-real"}))

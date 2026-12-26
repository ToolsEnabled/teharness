"""Loopback-only rental, lifecycle and in-chat Instance Manager checks."""
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
try:
    import termios
except ImportError:
    termios = None
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import MagicMock, patch

import tesolo_native as n
import tesolo_chat as chat
from tesolo_instance import DirectEndpoint, Window, RentalEndpoint


class PrivateSession(unittest.TestCase):
    def setUp(self):
        self.temp=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.env=dict(HOME=str(self.temp),LANG="C.UTF-8",TERM="xterm-256color",PATH="/usr/bin:/bin",
                      XDG_STATE_HOME=str(self.temp/"state"),QWEN4_STATE_ROOT=str(self.temp/"slots"),
                      TESOLO_TEHARNESS_ROOT="off")
        self.enterContext(patch.dict(os.environ,self.env,clear=True))
        self.enterContext(patch.object(n,"HOME",self.temp/"state/tesolo"))
        self.enterContext(patch.object(n.toolsets,"_standard",return_value={}))

    def drain(self,app,limit=15):
        end=time.monotonic()+limit
        while (app.turn or app.editor) and time.monotonic()<end:
            app.drain()
            time.sleep(.01)
        self.assertIsNone(app.turn)
        self.assertIsNone(app.editor)

    def launch(self,args,**extra):
        master,slave=os.openpty()
        self.addCleanup(os.close,master)
        self.addCleanup(os.close,slave)
        termios.tcsetwinsize(slave,(25,96))
        proc=subprocess.Popen([sys.executable,"-EsB",n.__file__,*args],stdin=slave,stdout=slave,stderr=slave,
                              cwd=self.temp,env={**self.env,**extra})
        def close():
            if proc.poll() is None:
                proc.send_signal(signal.SIGTERM)
                proc.wait(timeout=15)
        self.addCleanup(close)
        return proc,master,slave

    def expect(self,fd,pattern,timeout=15):
        data=b""
        end=time.monotonic()+timeout
        while pattern not in data and time.monotonic()<end:
            if select.select([fd],[],[],.1)[0]:
                data+=os.read(fd,65536)
        self.assertIn(pattern,data[-50000:])
        return data


class Rentals(PrivateSession):
    def setUp(self):
        super().setUp()
        self.name="fixture/reply:8b"
        self.model=self.name
        self.gets=[]
        self.calls=[]
        self.response="complete"
        self.delay=threading.Event()
        state=self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*_):pass
            def send(self,body,content_type="application/json"):
                self.send_response(200)
                self.send_header("Content-Length",str(len(body)))
                self.send_header("Content-Type",content_type)
                self.end_headers()
                try:self.wfile.write(body)
                except OSError:pass
            def do_GET(self):
                state.gets.append(self.path)
                self.send(json.dumps({"data":[{"id":state.model}]}).encode())
            def do_POST(self):
                if self.path=="/v1/auth/session":
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    self.send_error(404)
                    return
                record=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                state.calls.append((self.path,record,dict(self.headers)))
                if state.response=="wait":state.delay.wait(30)
                choice={"delta":{"content":"fixture reply"}}
                if state.response!="truncated":choice["finish_reason"]="stop"
                self.send(b"data: "+json.dumps({"choices":[choice]}).encode()+b"\n\ndata: [DONE]\n\n",
                          "text/event-stream")
        self.server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.delay.set)
        threading.Thread(target=self.server.serve_forever,args=(.02,),daemon=True).start()
        self.url=f"http://127.0.0.1:{self.server.server_port}/v1"
        self.options=["--endpoint",self.url,"--model",self.name]
        self.app=n.App(n.parser().parse_args(self.options))

    def test_only_private_numeric_routes_and_models(self):
        for url in ("https://127.0.0.1:1234/v1","http://127.0.0.1:80/v1","http://127.0.0.1:65536/v1",
                    self.url+"?token=1",self.url+"#path","http://example.invalid:2222/v1"):
            with self.assertRaises(ValueError):RentalEndpoint.parse(url,self.name)
        for name in ("","../bad","/path","bad model","name\n","a"*257):
            with self.assertRaises(ValueError):RentalEndpoint.parse(self.url,name)

    def test_model_check_and_no_private_headers(self):
        a=self.app
        self.assertIsNone(a.lens)
        a.command("/settings")
        a.command("/limit 2.5K")
        self.assertEqual(self.gets,[])
        a.command("first")
        self.drain(a)
        self.assertEqual(a.book.messages[-1]["content"],"fixture reply")
        self.assertEqual(len(self.calls),1)
        path,req,headers=self.calls[0]
        self.assertEqual((path,req["model"],req["max_tokens"]),("/v1/chat/completions",self.name,2560))
        lower_headers={k.lower():v for k,v in headers.items()}
        self.assertNotIn("authorization",lower_headers)
        self.assertNotIn("x-tesolo-session",lower_headers)
        self.assertEqual(lower_headers.get("x-te-priority"),"user")
        self.assertIn("x-te-prompt-auth",lower_headers)
        self.assertTrue(req.get("cache_prompt"))
        self.assertFalse({"reasoning_format","reasoning_budget_tokens","chat_template_kwargs"}&req.keys())
        self.assertEqual(a.book.path.stat().st_mode&0o777,0o600)
        same=n.App(n.parser().parse_args(self.options+["--resume",a.book.id]))
        self.assertEqual(same.book.messages,a.book.messages)
        self.model="changed"
        same.command("local only")
        self.drain(same)
        self.assertEqual(len(self.calls),1)
        self.assertEqual(self.gets,["/v1/models"]*2)
        self.assertNotIn("local only",a.book.path.read_text())
        self.assertIn("No message was sent",same.transcript[-1][1])

    def test_plain_chat_rental_disables_workspace_tools(self):
        opts=self.options+["--chat-only"]
        app=n.App(n.parser().parse_args(opts))
        self.assertFalse(any(c.split()[0] in ("/agent","/tools") for c in app.commands))
        self.assertIn("/agents.md",app.commands)
        for cmd in ("/help","/settings","/agent on"):
            app.command(cmd)
        self.assertIn("Chat only",str(app.transcript))
        self.assertNotIn("/agent on",str(app.transcript))
        self.assertIsNone(app.workspace)
        app.command("first")
        self.drain(app)
        self.assertEqual(app.book.messages[-1]["content"],"fixture reply")
        self.assertNotIn("tools",self.calls[0][1])
        for args in (opts+["--workspace","."],["--chat-only"]):
            with self.assertRaisesRegex(ValueError,"Chat only"):
                n.App(n.parser().parse_args(args))

    def test_partial_reply_never_replays_automatically(self):
        self.response="truncated"
        a=self.app
        a.enter_busy_mode="queue"
        a.command("first")
        a.command("second")
        self.drain(a)
        self.assertEqual(len(self.calls),1)
        self.assertEqual(a.book.messages,[])
        self.assertIn("ended early",str(a.transcript))
        self.assertEqual(a.command("/queue edit"),"second")

    def test_timeout_interrupts_wait_and_preserves_followup(self):
        self.response="wait"
        a=self.app
        a.enter_busy_mode="queue"
        a.command("/timeout 0")
        a.command("first")
        a.command("follow up")
        limit=time.monotonic()+15
        while time.monotonic()<limit:
            sock=getattr(getattr(a.turn,"conn",None),"sock",None)
            if self.calls and sock is not None and sock.gettimeout() is None:
                break
            time.sleep(.01)
        self.assertEqual(len(self.calls),1)
        active=a.turn
        self.assertIsNone(active.conn.sock.gettimeout())
        a.command("/timeout 1")
        a.start-=2
        a.drain()
        self.assertTrue(active.cancelled.is_set())
        self.assertEqual(a.command("/queue edit"),"follow up")
        self.assertIsNone(a.turn)
        self.assertEqual(a.book.messages,[])
        self.assertEqual(len(self.calls),1)
        self.assertIn("Timeout",str(a.transcript))

    def test_commands_search_resize_and_restore_draft(self):
        a=self.app
        a.insert("draft line")
        a.key("\x10")
        self.assertFalse(any(c.startswith("/jlens") for c in a.matches()))
        for char in "limit":a.key(char)
        self.assertEqual(a.matches(),["/limit "])
        for w,h in [(11,4),(32,9),(83,17),(144,42)]:
            rows=a.draw(w,h)
            self.assertEqual(len(rows),h)
            self.assertTrue(all(n.cell_len(row.text)<=w for row in rows))
        a.key("ENTER")
        self.assertEqual(a.text,"/limit ")
        a.insert("14K")
        a.key("ENTER")
        self.assertEqual((a.text,a.cursor,a.limit),("draft line",10,14336))
        a.key("\x10")
        a.key("END")
        a.key("ESC")
        self.assertEqual(a.text,"draft line")
        self.assertEqual(self.calls,[])

    @unittest.skipIf(termios is None or not hasattr(os, "openpty"), "POSIX PTY required")
    def test_terminal_resize_prompt_and_exit(self):
        proc,master,slave=self.launch([*self.options,"--ephemeral"])
        self.expect(master,b"on ToolsEnabled")
        os.write(master,b"\x10timeout")
        self.expect(master,b"/timeout")
        os.write(master,b"\r0\r")
        self.expect(master,b"Turn timer")
        termios.tcsetwinsize(slave,(12,42))
        os.write(master,b"/limit 512\r")
        self.expect(master,b"512 tokens")
        os.write(master,b"prompt\r")
        self.expect(master,b"fixture reply")
        os.write(master,b"/end\r")
        self.assertEqual(proc.wait(timeout=15),0)
        self.assertEqual(self.calls[0][1]["max_tokens"],512)
        self.assertEqual(self.gets,["/v1/models"])


class OwnedWindow(PrivateSession):
    def setUp(self):
        super().setUp()
        home=self.temp/"profile"
        (home/"window-instances").mkdir(parents=True)
        self.binding=home/"window-instances/win-current.json"
        pid=str(os.getpid())
        os.environ.update(TESOLO_HOME=str(home),TESOLO_WINDOW_PID=pid,
            TESOLO_WINDOW_TOKEN="current",TE_WINDOW_TAG="current",TESOLO_INSTANCE_SLOT="1",
            TESOLO_INSTANCE_ORIGIN="surface-direct",TESOLO_INSTANCE_TARGET="g4",
            TESOLO_INSTANCE_MODEL="fixture",TESOLO_ALLOCATION_ID="lease-one",
            TESOLO_INSTANCE_ENDPOINT=f"http://127.0.0.1:{18109+1}/v1",TESOLO_INSTANCE_OUTPUT_LIMIT="3072")
        self.window=Window.current()
        self.record=dict(window_pid=int(pid),window_token="current",target="g4",slot=1,
               session_name="example",session_id="chat",allocation_id="lease-one",output_limit=3072,
               model="fixture",slots=3,instance_slots=2,ctx=65536,idle_timeout=0)
        self.binding.write_text(json.dumps(self.record))
        self.state=self.temp/"slots/runtime/colab-slot-1.json"
        self.state.parent.mkdir(parents=True)
        self.state.write_text(json.dumps(self.record))
        self.window.helper.parent.mkdir(parents=True)
        self.window.helper.write_text('''
import sys,os,json,pathlib
a=sys.argv[1:]
def v(key):return a[a.index(key)+1]
home=pathlib.Path(v("--tesolo-home"))
with (home/"args").open("a") as out:out.write(json.dumps(a)+"\\n")
action=v("--action")
if action=="release-window-pid":
    sys.exit(0)
assert action in ("model-preset-apply","model-presets-list")
assert v("--slot")=="1" and v("--target")=="g4" and v("--session-id")=="chat"
f=home/"window-instances/win-current.json"
data=json.loads(f.read_text())
if action=="model-presets-list":
    result=dict(ok=True,action=action,current_settings=data,target="g4",slot=1)
else:
    data.update(slots=int(v("--slots")),idle_timeout=int(v("--idle-timeout")),output_limit=8192)
    dry="--dry-run" in a
    if not dry:
        f.write_text(json.dumps(data))
        (pathlib.Path(os.environ["QWEN4_STATE_ROOT"])/"runtime/colab-slot-1.json").write_text(json.dumps(data))
    result=dict(ok=True,slot=1,target="g4",zero_new_allocation=True,instance=data,dry_run=dry)
pathlib.Path(v("--result-file")).write_text(json.dumps(result))
''')
        args=n.parser().parse_args(["--ephemeral"])
        self.window.bind(args)
        self.app=n.App(args)
        self.addCleanup(self.app.lens.close)

    def test_inherited_environment_and_changed_endpoint(self):
        self.assertEqual(self.window.port,18110)
        os.environ["TESOLO_WINDOW_PID"]="123456789"
        self.assertIsNone(Window.current())
        os.environ["TESOLO_INSTANCE_ENDPOINT"]="http://127.0.0.1:18111/v1"
        with self.assertRaises(ValueError):self.window.bind(n.parser().parse_args([]))
        for flags in (["--provider","codex"],["--port","18100"]):
            with self.assertRaises(ValueError):self.window.bind(n.parser().parse_args(flags))

    def test_session_limits_preview_apply_and_override(self):
        a=self.app
        a.command("/settings")
        self.assertIn("3 concurrent slots",str(a.transcript))
        a.command("/preset list")
        self.drain(a)
        self.assertIn("Presets for the running",str(a.transcript))
        a.command("/limit 5K")
        options="/model --slots 7 --idle-timeout 23"
        a.command(options+" --dry-run")
        self.drain(a)
        self.assertIn("No changes applied",a.transcript[-1][1])
        self.assertEqual(self.window.record()["slots"],3)
        a.command(options)
        self.drain(a)
        self.assertEqual(self.window.record()["slots"],7)
        self.assertIn("7 concurrent slots",a.transcript[-1][1])
        self.assertEqual(a.limit,5120)
        a.command("/limit auto")
        self.assertEqual(a.limit,8192)
        with self.assertRaises(ValueError):a.command("/model --action stop")

    def test_desktop_engine_appears_only_in_desktop_window(self):
        self.assertNotIn("/preset --engine ",self.app.commands)
        os.environ.update(TESOLO_INSTANCE_SLOT="0",TESOLO_INSTANCE_TARGET="desktop",
                          TESOLO_INSTANCE_ENDPOINT=f"http://127.0.0.1:{18099+1}/v1")
        record=dict(self.record,slot=0,target="desktop")
        self.binding.write_text(json.dumps(record))
        (self.state.parent/"desktop-slot-0.json").write_text(json.dumps(record))
        args=n.parser().parse_args(["--ephemeral"])
        Window.current().bind(args)
        desktop=n.App(args)
        self.addCleanup(desktop.lens.close)
        desktop.text="/preset --engine "
        self.assertEqual(desktop.menu_items(),["/preset --engine gguf","/preset --engine tesolo-v2","/preset --engine cpu","/preset --engine mixed"])
        flags="--engine mixed --device-budget-mib 4096 --experts cpu --dry-run"
        self.assertEqual(n._design["model_options"](flags),flags.split())

    def test_stale_binding_never_sends_or_edits(self):
        a=self.app
        for delta in (dict(slot_released=True),dict(slot=2),dict(allocation_id="different"),
                      dict(window_pid=1),dict(window_token="other")):
            self.binding.write_text(json.dumps(dict(self.record,**delta)))
            with patch.object(n,"later") as later:
                a.begin("retained")
                later.assert_not_called()
            self.assertEqual(a.held_drafts[0],"retained")
            with self.assertRaises(ValueError):a.command("/preset list")
        self.assertFalse((self.window.home/"args").exists())

    def test_only_original_window_release(self):
        self.assertTrue(self.window.release())
        args=json.loads((self.window.home/"args").read_text())
        self.assertEqual(args[args.index("--pid")+1],str(os.getpid()))
        self.assertIn("--before-binding-ns",args)
        self.assertEqual(args[args.index("--window-token")+1],"current")
        self.assertEqual(args[args.index("--fallback-slot")+1],"1")
        self.assertIn("release-window-pid",args)

    def test_missing_window_context_does_not_default_to_desktop(self):
        os.environ["TESOLO_WINDOW_PID"]="99999999"
        with patch.object(sys,"argv",["tesolo-native"]),patch.object(n,"App") as app, \
                patch.object(sys,"stderr"), self.assertRaises(SystemExit):
            n.main()
        app.assert_not_called()

    def test_managed_gpu_target_must_match_port(self):
        os.environ.update(TESOLO_INSTANCE_SLOT="0",TESOLO_INSTANCE_ENDPOINT=f"http://127.0.0.1:{18099+1}/v1")
        with self.assertRaises(ValueError):
            Window.current().bind(n.parser().parse_args([]))

    def test_inactive_window_stops_even_without_input(self):
        a=self.app
        self.state.write_text(json.dumps(dict(self.record,slot_released=True)))
        with patch.object(n,"later") as start:
            a.drain()
            self.assertTrue(a.closed)
            self.assertIn("stopped",a.gpu_error)
            self.state.write_text(json.dumps(self.record))
            a.begin("never transfer")
            start.assert_not_called()
            self.assertFalse(a.turn)

    def test_direct_window_rejects_another_allocation_between_prompts(self):
        a=n.App(n.parser().parse_args(["--ephemeral","--port","18110"]))
        self.addCleanup(a.lens.close)
        self.state.write_text(json.dumps(dict(self.record,allocation_id="lease-two")))
        with patch.object(n,"later") as start:
            a.begin("retain")
            start.assert_not_called()
        self.assertFalse(a.turn)
        self.assertEqual(a.held_drafts,["retain"])
        self.assertTrue(a.gpu_error)

    def test_stale_preset_result_cannot_adopt_replacement(self):
        a=self.app
        self.state.write_text(json.dumps(dict(self.record,session_name="other")))
        with self.assertRaises(ValueError):
            a.preset_result(dict(ok=True,slot=1,target="g4",zero_new_allocation=True,instance=self.record))
        self.assertEqual(a.allocation[1],"example")

    def test_bad_call_corrects_with_same_gpu_and_no_runtime_fault(self):
        self.exercise_correction(False)

    def test_window_lost_during_bad_call_cannot_continue_or_run_queue(self):
        self.exercise_correction(True)

    def exercise_correction(self,lose_window):
        a=self.app
        a.model="example-model"
        wire=MagicMock()
        response=wire.getresponse.return_value.__enter__.return_value
        response.status=200
        def reply():
            if wire.request.call_count==1:
                if lose_window:self.binding.write_text(json.dumps(dict(self.record,slot_released=True)))
                call=dict(id="broken",function=dict(name="read_file",arguments='{"path":'))
                choice=dict(delta=dict(tool_calls=[call]),finish_reason="tool_calls")
            else:
                choice=dict(delta=dict(content="finished"),finish_reason="stop")
            return iter([b"data: "+json.dumps(dict(choices=[choice])).encode()+b"\n"])
        response.__iter__.side_effect=reply
        with patch.object(n,"later"),patch.object(n.LiveSession,"start"), \
                patch.object(chat,"connection",return_value=wire) as route, \
                patch.object(n.runtime,"endpoint_health",return_value="up"), \
                patch.object(a,"read_served"),patch.object(a,"connect_tools"):
            box=a.workspace=MagicMock()
            a.enter_busy_mode="queue"
            a.begin("original")
            a.command("next")
            turn=a.turn
            turn.run()
            a.drain()
            self.assertIsNone(n.runtime.last_failure(18110))
            box.run.assert_not_called()
            self.assertTrue(all(c.args==(18110,) for c in route.call_args_list))
            if lose_window:
                self.assertEqual(wire.request.call_count,1)
                self.assertFalse(a.turn)
                self.assertTrue(a.gpu_error)
                self.assertEqual(a.held_drafts,["next"])
                self.assertNotIn("/retry",str(a.transcript))
            else:
                self.assertEqual(wire.request.call_count,2)
                correction=json.loads(wire.request.call_args.args[2])["messages"]
                self.assertEqual(correction[-1]["role"],"tool")
                self.assertEqual(correction[-1]["tool_call_id"],"broken")
                self.assertEqual(a.book.messages[-1]["content"],"finished")
                self.assertEqual(a.active_prompt,"next")
                self.assertEqual(a.turn.allocation,turn.allocation)
                self.assertNotIn("/retry",str(a.transcript))
                a.cancel()

    def test_disappearing_gpu_cancels_stalled_socket_and_holds_drafts(self):
        a=self.app
        with patch.object(n,"later"),patch.object(n.LiveSession,"start"),patch.object(a,"connect_tools"):
            a.enter_busy_mode="queue"
            a.begin("unfinished")
            a.command("pending")
            turn=a.turn
            sock=turn.stream_socket=MagicMock()
            self.state.write_text(json.dumps(dict(self.record,release_requested=True)))
            a.drain()
            self.assertTrue(turn.cancelled.is_set())
            sock.shutdown.assert_called_once()
            self.assertFalse(a.turn)
            self.assertEqual(a.held_drafts,["pending"])
            self.assertNotIn("Ready",a.activity(96,n.Snapshot({})).text)
            self.state.write_text(json.dumps(self.record))
            with self.assertRaises(ValueError):a.command("/retry")
            self.assertFalse(a.turn)

    def test_transient_json_read_race_recovers_and_requires_two_misses(self):
        a=self.app
        crash_log=n.HOME/"crashes.log"
        # Single corrupted/truncated slot read (simulating concurrent non-atomic rewrite) must NOT stop the agent!
        self.state.write_text("{truncated")
        with patch.object(n.runtime,"time",MagicMock(sleep=lambda *_:None)):
            a.drain()
        self.assertEqual(a.gpu_error,"")
        self.assertFalse(a.closed)
        self.assertEqual(a._gpu_check_misses,1)
        self.assertTrue(crash_log.is_file())
        self.assertEqual(crash_log.stat().st_mode & 0o777, 0o600)
        self.assertIn("gpu_poll_transient",crash_log.read_text())

        # Restoring valid JSON on next poll clears the transient miss counter completely.
        self.state.write_text(json.dumps(self.record))
        a.next_gpu_check=0.0
        a.drain()
        self.assertEqual(a.gpu_error,"")
        self.assertEqual(a._gpu_check_misses,0)

        # Two consecutive persistent unreadable polls DO stop cleanly (and short retry heals mid-write races).
        self.state.write_text("{still truncated")
        a.next_gpu_check=0.0
        with patch.object(n.runtime,"time",MagicMock(sleep=lambda *_:None)):
            a.drain()
            self.assertEqual(a.gpu_error,"")
            a.next_gpu_check=0.0
            a.drain()
        self.assertIn("stopped",a.gpu_error)

    def test_stop_gpu_keeps_window_open_when_turn_or_transcript_active(self):
        a=self.app
        with patch.object(n,"later"),patch.object(n.LiveSession,"start"),patch.object(a,"connect_tools"):
            a.begin("active turn with empty composer")
            self.assertEqual(a.text,"")
            self.assertEqual(a.held_drafts,[])
            self.assertIsNone(a.saved_draft)
            # Authoritative release while composer is empty (exact mid-turn crash scenario).
            self.state.write_text(json.dumps(dict(self.record,slot_released=True)))
            a.drain()
            self.assertTrue(a.gpu_error)
            self.assertFalse(a.turn)
            # Window MUST remain open so user sees the GPU error and full transcript instead of vanishing!
            self.assertFalse(a.closed)
            crash_log=n.HOME/"crashes.log"
            self.assertTrue(crash_log.is_file())
            self.assertIn("kind=stop_gpu",crash_log.read_text())

    def test_standalone_helper_ignores_business_cli_te_instance_manager(self):
        biz=self.temp/".local/bin/te-instance-manager"
        biz.parent.mkdir(parents=True,exist_ok=True)
        biz.write_text("#!/bin/sh\nexit 2\n")
        self.assertEqual(self.window.helper,self.temp/".local/share/tesolo/bin/tesolo-instance-manager")

    def test_stopped_gpu_surfaces_release_reason_and_rebinds_explicitly(self):
        a=self.app
        # Seed a real conversation message and an unsent queued draft before idle stop.
        a.book.append("prior question","prior answer")
        a.transcript=[("You","prior question"),("TESolo","prior answer")]
        # Extend the mock helper to also handle join-status, popup cancel, and attach slot 0 (Desktop).
        self.window.helper.write_text('''
import sys,os,json,pathlib
a=sys.argv[1:]
def v(key):return a[a.index(key)+1]
home=pathlib.Path(v("--tesolo-home"))
action=v("--action")
if action=="release-window-pid":
    sys.exit(0)
if action=="join-status":
    result=dict(ok=True,desktop=dict(active=True,healthy=True,model="qwen-personal-1",instance_slots=3,bound_window_count=1),slots={})
elif action=="popup":
    result=dict(ok=False,cancelled=True)
elif action=="attach":
    assert v("--slot")=="0"
    assert os.environ.get("TESOLO_WINDOW_PID")==str(os.getppid())
    assert os.environ.get("TESOLO_WINDOW_TOKEN")=="current"
    rec=dict(window_pid=os.getppid(),window_token="current",target="desktop",slot=0,
             origin="desktop",session_id=v("--session-id"),model="qwen-personal-1",
             output_limit=12288,slots=1,instance_slots=3,ctx=65536,idle_timeout=0)
    (home/"window-instances/win-current.json").write_text(json.dumps(rec))
    dslot=pathlib.Path(os.environ["QWEN4_STATE_ROOT"])/"runtime/desktop-slot-0.json"
    dslot.parent.mkdir(parents=True,exist_ok=True)
    dslot.write_text(json.dumps(dict(slot=0,port=18100,target="desktop",active=True,output_limit=12288)))
    result=dict(ok=True,slot=0,instance=rec)
else:
    raise AssertionError("unexpected action "+action)
pathlib.Path(v("--result-file")).write_text(json.dumps(result))
''')
        with patch.object(n,"later"),patch.object(n.LiveSession,"start"),patch.object(a,"connect_tools"):
            a.enter_busy_mode="queue"
            a.begin("mid-turn prompt")
            a.command("keep this draft")
            # Simulate Colab idle watchdog release with explicit released_reason.
            released=dict(self.record,slot_released=True,released_reason="Colab slot stopped by the idle watchdog")
            self.binding.write_text(json.dumps(released))
            self.state.write_text(json.dumps(released))
            a.next_gpu_check=0.0
            a.drain()
            self.assertTrue(a.gpu_error)
            self.assertIn("idle watchdog",a.gpu_error)
            self.assertEqual(a.held_drafts,["keep this draft"])
            # Activity bar must be concise (not duplicated No wo... and never Ready).
            bar=a.activity(80,n.Snapshot({})).text
            self.assertNotIn("Ready",bar)
            self.assertNotIn("No work was transferred",bar)
            self.assertIn("idle watchdog",bar)
            self.assertIn("/join-instance",bar)
            # Composer must surface /join-instance and /gpu.
            comp=" ".join(row.text for row in a.composer(80,n.Snapshot({})))
            self.assertIn("/join-instance",comp)
            # /retry stays blocked while stopped.
            with self.assertRaises(n.GPUUnavailable):
                a.command("/retry")
            # /join-instance status works while stopped without leaving stopped state.
            a.command("/join-instance status")
            end=time.monotonic()+15
            while a.rebind_editor and time.monotonic()<end:
                a.drain()
                time.sleep(.01)
            self.assertIsNone(a.rebind_editor)
            self.assertTrue(a.gpu_error)
            self.assertIn("/join-instance desktop",str(a.transcript[-1]))
            # Cancelled /gpu leaves chat safely stopped.
            a.command("/gpu")
            end=time.monotonic()+15
            while a.rebind_editor and time.monotonic()<end:
                a.drain()
                time.sleep(.01)
            self.assertTrue(a.gpu_error)
            # Explicit /join-instance desktop rebinds in-place preserving history & held drafts without auto-sending.
            a.command("/join-instance desktop")
            end=time.monotonic()+15
            while a.rebind_editor and time.monotonic()<end:
                a.drain()
                time.sleep(.01)
            self.assertIsNone(a.rebind_editor)
            self.assertEqual(a.gpu_error,"")
            self.assertEqual(a.port,18100)
            self.assertEqual(a.window.slot,0)
            self.assertEqual(a.window.target,"desktop")
            self.assertEqual(a.route,"DESKTOP")
            self.assertEqual(a.controls.options["window"],a.window)
            self.assertEqual(os.environ.get("TESOLO_INSTANCE_SLOT"),"0")
            self.assertEqual(os.environ.get("TESOLO_INSTANCE_TARGET"),"desktop")
            self.assertIn("/preset --engine ",a.commands)
            self.assertEqual(a.book.messages[-1]["content"],"prior answer")
            self.assertEqual(a.held_drafts,["keep this draft"])
            self.assertIsNone(a.turn)
            if a.lens:
                self.addCleanup(a.lens.close)

    def test_local_gpu_silent_empty_stop_retries_once_and_recovers(self):
        a=self.app
        wire=MagicMock()
        response=wire.getresponse.return_value.__enter__.return_value
        response.status=200
        def reply():
            if wire.request.call_count==1:
                # Exact signature of PEG-dropped tool call: empty stop, 0 reasoning chars.
                choice=dict(delta=dict(),finish_reason="stop")
            else:
                choice=dict(delta=dict(content="recovered cleanly"),finish_reason="stop")
            return iter([b"data: "+json.dumps(dict(choices=[choice])).encode()+b"\n"])
        response.__iter__.side_effect=reply
        tid=threading.get_ident()
        def _turn_conn(*_args,**_kwargs):
            if threading.get_ident()!=tid:
                raise OSError("isolated background probe")
            return wire
        with patch.object(n,"later"),patch.object(n.LiveSession,"start"), \
                patch.object(chat,"connection",side_effect=_turn_conn), \
                patch.object(n.runtime,"endpoint_health",return_value="up"), \
                patch.object(a,"connect_tools"):
            box=a.workspace=MagicMock()
            box.functions.return_value=[{"type":"function","function":{"name":"find","parameters":{"type":"object"}}}]
            a.begin("find the file")
            a.turn.run()
            a.drain()
            self.assertEqual(wire.request.call_count,2)
            self.assertEqual(a.book.messages[-1]["content"],"recovered cleanly")
            self.assertNotIn("No visible reply",str(a.transcript))


class DirectEndpointTests(unittest.TestCase):
    def test_parse_loopback_unix_and_rejects_unsafe_urls(self):
        ep = DirectEndpoint.parse("http://127.0.0.1:8080/v1", "demo-model-35b", context_window=49152, preserve_reasoning=True)
        self.assertEqual((ep.host, ep.port, ep.model, ep.base_url), ("127.0.0.1", 8080, "demo-model-35b", "http://127.0.0.1:8080/v1"))
        self.assertTrue(ep.expect_reason("xhigh"))
        self.assertFalse(ep.expect_reason("off"))
        self.assertEqual(hash(ep), hash(DirectEndpoint(8080, "demo-model-35b", context_window=49152, preserve_reasoning=True)))

        ep_v6 = DirectEndpoint.parse("http://[::1]:9000/v1/", "demo-model-35b")
        self.assertEqual(ep_v6.base_url, "http://[::1]:9000/v1")

        ep_unix = DirectEndpoint.parse("unix:///tmp/tesolo-serve.sock", "demo-model-35b")
        self.assertEqual(ep_unix.port, 0)
        self.assertEqual(ep_unix.base_url, "unix:///tmp/tesolo-serve.sock")

        ep_https = DirectEndpoint.parse("https://api.example.invalid/v1", "demo-model-35b")
        self.assertEqual((ep_https.scheme, ep_https.host, ep_https.port, ep_https.base_url),
                         ("https", "api.example.invalid", 443, "https://api.example.invalid/v1"))

        ep_lan = DirectEndpoint(8080, "demo-model-35b", host=".".join(("192","168","1","5")))
        self.assertTrue(ep_lan.is_remote)

        for bad_url in (
            "ftp://127.0.0.1:8080/v1",
            "https://user:secret@example.com/v1",
            "http://127.0.0.1:8080/v1?x=1",
            "http://127.0.0.1:8080/v1#frag",
            "unix://relative.sock",
            "unix:///tmp/../escape.sock",
        ):
            with self.assertRaises(ValueError):
                DirectEndpoint.parse(bad_url, "demo-model-35b")
        with self.assertRaises(ValueError):
            DirectEndpoint(8080, "demo-model-35b", context_window=100)

    def test_prepare_request_preserves_reasoning_and_caching(self):
        ep = DirectEndpoint(8080, "demo-model-35b", reasoning_format="deepseek", cache_prompt=True)
        payload = {
            "model": "demo-model-35b",
            "max_tokens": 8192,
            "cache_prompt": True,
            "reasoning_format": "deepseek",
            "reasoning_budget_tokens": 6144,
            "chat_template_kwargs": {"reasoning_effort": "xhigh"},
        }
        out = ep.prepare_request(payload)
        self.assertEqual(out["chat_template_kwargs"], {"reasoning_effort": "xhigh"})
        self.assertEqual(out["reasoning_budget_tokens"], 6144)
        self.assertEqual(out["reasoning_format"], "deepseek")
        self.assertTrue(out["cache_prompt"])

        plain = DirectEndpoint(8080, "demo-model-35b", reasoning_format="", cache_prompt=False)
        out2 = plain.prepare_request(payload)
        self.assertNotIn("reasoning_format", out2)
        self.assertNotIn("cache_prompt", out2)
        self.assertEqual(out2["chat_template_kwargs"], {"reasoning_effort": "xhigh"})

    def test_verify_once_and_probe_capabilities_on_tcp_and_unix(self):
        import socketserver
        gets = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_): pass
            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            def do_GET(self):
                gets.append(self.path)
                if self.path == "/v1/models":
                    self._send(200, {"data": [{"id": "demo-model-35b"}]})
                elif self.path == "/props":
                    self._send(200, {
                        "default_generation_settings": {"n_ctx": 49152},
                        "chat_template_caps": {
                            "supports_reasoning_effort": True,
                            "reasoning_effort_levels": ["low", "high", "xhigh"],
                            "supports_preserve_reasoning": True,
                            "supports_parallel_tool_calls": True,
                        },
                    })
                else:
                    self._send(404, {"error": "not found"})

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, args=(.01,), daemon=True).start()

        ep = DirectEndpoint(server.server_port, "demo-model-35b", verify_once=True)
        con = ep.connect(timeout=5)
        try:
            self.assertTrue(ep.verify(con))
        finally:
            con.close()
        # Second call reuses verified cache -> zero extra /v1/models round-trips!
        self.assertFalse(ep.verify(None))
        self.assertEqual(gets.count("/v1/models"), 1)
        # Invalidate forces fresh verify on reconnect.
        ep.invalidate()
        con = ep.connect(timeout=5)
        try:
            self.assertTrue(ep.verify(con))
        finally:
            con.close()
        self.assertEqual(gets.count("/v1/models"), 2)

        caps = ep.probe_capabilities(timeout=5)
        self.assertEqual(caps["n_ctx"], 49152)
        self.assertTrue(caps["supports_preserve_reasoning"])
        self.assertIn("xhigh", caps["reasoning_effort_levels"])

        # Also test AF_UNIX socket transport end-to-end.
        with tempfile.TemporaryDirectory(dir="/tmp") as td:
            sock_path = str(Path(td) / "serve.sock")
            class UnixServer(socketserver.ThreadingUnixStreamServer):
                allow_reuse_address = True
            unix_srv = UnixServer(sock_path, Handler)
            self.addCleanup(unix_srv.server_close)
            self.addCleanup(unix_srv.shutdown)
            threading.Thread(target=unix_srv.serve_forever, args=(.01,), daemon=True).start()
            uep = DirectEndpoint.parse(f"unix://{sock_path}", "demo-model-35b")
            ucaps = uep.probe_capabilities(timeout=5)
            self.assertEqual(ucaps["n_ctx"], 49152)
            ucon = uep.connect(timeout=5)
            try:
                self.assertTrue(uep.verify(ucon))
            finally:
                ucon.close()


if __name__=="__main__":
    unittest.main()

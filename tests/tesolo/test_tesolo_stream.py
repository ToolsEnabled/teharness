"""Loopback-only checks for short replies, transport failures and draft recovery."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

import tesolo_native as n


def chunk(content="",finish=None,**fields):
    delta=dict(content=content,**fields)
    return b"data: "+json.dumps(dict(choices=[dict(delta=delta,finish_reason=finish)])).encode()+b"\n\n"


def tool(path="created.txt",i=0):
    args=json.dumps(dict(path=path,content="written once"))
    return dict(id="call_"+str(i),type="function",
                function=dict(name="workspace_write_file",arguments=args))


def message(content="",finish="stop",**fields):
    choice=dict(message=dict(role="assistant",content=content,**fields),finish_reason=finish)
    return json.dumps(dict(choices=[choice],usage={"completion_tokens":2}),indent=2).encode()


class StreamTests(unittest.TestCase):
    def setUp(self):
        scratch=tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base=Path(scratch.name).resolve()
        self.root=self.base/"project"
        self.root.mkdir()
        self.responses=queue.Queue()
        self.posts=[]
        self.gets=[]
        self.post_ports=[]
        self.checks=queue.Queue()
        self.model_gate=None
        self.post_status=200
        self.model_waiting=threading.Event()
        self.threads=[]
        self.release=threading.Event()
        state=self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*_):pass
            def head(self,media,length,status=200):
                self.send_response(status)
                if media:self.send_header("Content-Type",media)
                if length is not None:self.send_header("Content-Length",str(length))
                self.end_headers()
            def send(self,data):
                try:
                    self.wfile.write(data)
                    self.wfile.flush()
                except OSError:pass
            def do_GET(self):
                state.gets.append(self.client_address[1])
                try:mode=state.checks.get_nowait()
                except queue.Empty:mode="ok"
                if mode=="drop":
                    self.close_connection=True
                    return
                if type(mode) is int:
                    self.send_error(mode)
                    return
                response=b'{"data":[{"id":"demo"}]}'
                if mode=="stale":
                    # Claims a persistent connection, but shuts down after the GET.
                    self.protocol_version="HTTP/1.1"
                    self.close_connection=True
                self.head("application/json",len(response)+(3 if mode=="short" else 0))
                if state.model_gate:
                    state.model_waiting.set()
                    state.model_gate.wait(30)
                self.send(response)
            def do_POST(self):
                if self.path=="/v1/auth/session":
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    self.send_error(404)
                    return
                state.post_ports.append(self.client_address[1])
                state.posts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                try:first,media,gate,last,length=state.responses.get_nowait()
                except queue.Empty:
                    self.send_error(503)
                    return
                self.head(media,None if gate else length,state.post_status)
                state.post_status=200
                self.send(first)
                if gate:
                    gate.set()
                    if last=="trickle":
                        # Keep one unfinished line alive without a single idle read.
                        for _ in range(600):
                            if state.release.wait(.03):break
                            self.send(b" ")
                    elif last=="pings":
                        for _ in range(500):
                            if state.release.wait(.04):break
                            self.send(b": ping\n\n")
                    else:
                        state.release.wait(30)
                        if last:self.send(last)
        server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.release.set)
        threading.Thread(target=server.serve_forever,args=(.01,),daemon=True).start()
        def launch(task,*args):
            th=threading.Thread(target=task,args=args,daemon=True)
            self.threads.append(th)
            th.start()
        contexts=(patch.dict(os.environ,dict(HOME=str(self.base),PATH="/usr/bin:/bin",LANG="C.UTF-8",
                      XDG_STATE_HOME=str(self.base/"state"),TESOLO_TEHARNESS_ROOT="off"),clear=True),
                  patch.object(n,"HOME",self.base/"state/tesolo"),patch.object(n,"later",launch),
                  patch.object(n.toolsets,"_standard",return_value={}))
        for p in contexts:
            p.start()
            self.addCleanup(p.stop)
        url=f"http://127.0.0.1:{server.server_port}/v1"
        self.app=n.App(n.parser().parse_args(["--endpoint",url,"--model","demo",
            "--workspace",str(self.root),"--timeout","0"]))
        self.app.enter_busy_mode="queue"
        self.addCleanup(self.close)

    def close(self):
        if self.app.turn:self.app.cancel()
        self.release.set()
        self.app.close_tools(True)
        for t in self.threads:t.join(10)

    def reply(self,data,*,media="text/event-stream",delay=None,last=None,extra=0):
        self.responses.put((data,media,delay,last,len(data)+extra))

    def drain(self,timeout=15):
        end=time.monotonic()+timeout
        while self.app.turn and time.monotonic()<end:
            self.app.drain()
            time.sleep(.005)
        self.assertIsNone(self.app.turn,str(self.app.transcript)[-200:])

    def history(self):
        return [row["content"] for row in self.app.book.messages]

    def test_fresh_generation_socket_after_proxy_closes_model_check(self):
        self.checks.put("stale")
        self.reply(chunk("done","stop"))
        self.app.command("test")
        self.drain()
        self.assertEqual(self.history(),["test","done"])
        self.assertEqual((len(self.gets),len(self.posts)),(1,1))
        self.assertNotEqual(self.gets,self.post_ports)

    def test_model_list_can_reconnect_but_generation_is_never_replayed(self):
        for i,mode in enumerate(("drop",503,"short"),1):
            with self.subTest(mode=mode):
                self.checks.put(mode)
                self.reply(chunk("partial"))
                self.app.command("attempt")
                self.drain()
                self.assertEqual((len(self.gets),len(self.posts)),(2*i,i))
                self.assertFalse(self.history())

    def test_model_list_permanent_failure_or_stop_does_not_send(self):
        self.checks.put(403)
        self.app.command("declined")
        self.drain()
        self.assertEqual(len(self.gets),1)
        with patch.object(n.Turn,"_wait_retry",lambda turn,delay:turn.cancelled.wait(max(delay,30))):
            self.checks.put(502)
            self.app.command("interrupted")
            deadline=time.monotonic()+10
            while self.app.phase!="Reconnecting" and time.monotonic()<deadline:
                self.app.drain()
                time.sleep(.002)
            self.assertEqual(self.app.phase,"Reconnecting")
            self.app.command("/stop")
            for th in self.threads:th.join(10)
        self.assertEqual(len(self.gets),2)
        self.assertFalse(self.posts)
        self.assertFalse(self.history())

    def test_short_json_reply_and_queue(self):
        self.reply(message("OK",reasoning_content="transient"),media="application/json; charset=utf-8")
        self.reply(chunk("!",finish="stop"))
        self.app.command("one")
        self.app.command("/queue two")
        self.drain()
        self.assertEqual(self.history(),["one","OK","two","!"])
        self.assertEqual(len(self.posts),2)
        self.assertNotIn("transient",self.app.book.path.read_text()+str(self.posts))

    def test_json_message_can_request_separate_tools(self):
        self.reply(message(None,"tool_calls",tool_calls=[tool("one",0),tool("two",1)]),
                   media="application/json")
        self.reply(message("done"),media="application/json")
        self.app.command("two files")
        self.drain()
        self.assertEqual(self.history(),["two files","done"])
        self.assertEqual(sorted(f.name for f in self.root.iterdir()),["one","two"])
        self.assertEqual([m.get("tool_call_id") for m in self.posts[-1]["messages"] if m["role"]=="tool"],
                         ["call_0","call_1"])

    def test_plain_json_and_explicit_visible_blocks(self):
        blocks=[dict(type="text",text="A"),dict(type="reasoning",text="hidden"),
                dict(type="output_text",text="B")]
        self.reply(message(blocks),media=None)
        self.app.command("hi")
        self.drain()
        self.assertEqual(self.history(),["hi","AB"])
        self.assertNotIn("hidden",self.app.book.path.read_text())

    def test_truncated_json_response_cannot_authorize_tools(self):
        self.reply(message(None,"tool_calls",tool_calls=[tool()]),media="application/json",extra=30)
        self.app.command("start")
        self.drain()
        self.assertEqual(len(self.posts),1)
        self.assertFalse(self.history())
        self.assertFalse(list(self.root.iterdir()))

    def test_complete_choice_does_not_wait_for_an_optional_trailer(self):
        stalled=threading.Event()
        self.reply(chunk("OK","stop"),delay=stalled)
        self.app.command("one")
        self.assertTrue(stalled.wait(10))
        self.drain(10)
        self.assertEqual(self.history(),["one","OK"])
        self.assertEqual(len(self.posts),1)

    def test_disconnect_after_explicit_finish_preserves_valid_response(self):
        self.reply(chunk("O")+chunk("K","stop")+b'data: {"usage":')
        self.app.command("first")
        self.drain()
        self.assertEqual(self.history(),["first","OK"])
        self.assertEqual(len(self.posts),1)

    def test_heartbeats_after_finish_do_not_stall_queue(self):
        ping=threading.Event()
        self.reply(chunk("1","stop"),delay=ping,last="pings")
        self.reply(chunk("2","stop"))
        self.app.command("first")
        self.app.command("second")
        self.assertTrue(ping.wait(10))
        self.drain(10)
        self.assertEqual(self.history(),["first","1","second","2"])

    def test_explicit_error_never_becomes_a_reply_or_a_tool_call(self):
        self.reply(chunk(tool_calls=[tool()])+b'data: {"error":{"message":"private details"}}\n\n')
        self.app.command("start")
        self.drain()
        self.assertFalse(list(self.root.iterdir()))
        self.assertFalse(self.history())
        self.assertNotIn("private details",str(self.app.transcript))

    def test_trace_is_a_local_toggle_with_separate_per_call_counts_and_correct_order(self):
        data=b'data: {"usage":{"completion_tokens":3,"prompt_tokens":114},"choices":[]}\n\n'
        self.reply(chunk(reasoning_content="first phase")+chunk(finish="tool_calls",tool_calls=[tool()])+data)
        data=b'data: {"usage":{"completion_tokens":5,"prompt_tokens":132},"choices":[]}\n\n'
        self.reply(chunk(reasoning_content="second phase")+chunk("all done","stop")+data)
        self.app.command("go")
        self.drain()
        self.assertIn("/trace",self.app.commands)
        self.assertFalse(self.app.trace_open)
        self.assertNotIn("Model call 1",str(self.app.visible_history()))
        self.assertIn("first phase",str(self.app.visible_history()))
        self.app.text="still editing"
        self.app.cursor=4
        self.app.key("\x0f")
        self.assertEqual((self.app.text,self.app.cursor),("still editing",4))
        history=self.app.visible_history()
        self.assertEqual([who for who,_ in history],
            ["You","Thinking","Model call 1","Tool","Tool result","Thinking","Model call 2","TESolo"])
        self.assertIn("114 input tokens",history[2][1])
        self.assertIn("3 output tokens",history[2][1])
        self.assertIn("5 output tokens",history[6][1])
        self.assertIn("8 tokens",self.app.stats)
        self.assertIn("characters returned",history[4][1])
        self.assertNotIn("written once",str(history))
        self.assertEqual(self.history(),["go","all done"])
        self.assertNotIn("Model call",self.app.book.path.read_text())
        self.app.key("PAGEUP")
        self.app.command("/thinking off")
        self.assertIsNone(self.app.scroll_history)
        self.assertNotIn("phase",str(self.app.visible_history()))
        self.assertIn("Model call 2",str(self.app.visible_history()))
        self.app.command("/trace off")
        self.assertFalse(self.app.trace_open)
        self.assertNotIn("Model call",str(self.app.visible_history()))
        self.app.command("/settings")
        self.assertIn("132 input tokens",str(self.app.transcript))
        self.assertEqual(len(self.posts),2)
        self.app.command("/clear")
        self.assertFalse(self.app.last_call)
        self.assertFalse(self.app.trace_events)
        self.assertEqual(self.app.visible_history(),[])

    def test_failed_tool_is_identified_without_showing_arguments(self):
        request=tool()
        request["function"]["name"]="missing_tool"
        self.reply(chunk(finish="tool_calls",tool_calls=[request]))
        self.reply(chunk("no tool","stop"))
        self.app.command("/trace on")
        self.app.command("try")
        self.drain()
        trace=str(self.app.visible_history())
        self.assertIn("Tool error",trace)
        self.assertNotIn("written once",trace)
        self.assertNotIn("Tool unavailable",trace)
        self.assertIn("Tool unavailable",self.posts[1]["messages"][-1]["content"])
        self.assertFalse(list(self.root.iterdir()))

    def test_post_error_reports_context_without_echoing_body_or_changing_budget(self):
        self.post_status=400
        data=dict(error=dict(type="exceed_context_size_error",message="private details",
                             n_prompt_tokens=8411,n_ctx=8192))
        self.reply(json.dumps(data).encode(),media="application/json")
        self.app.command("/limit 16K")
        requested=self.app.limit
        self.app.command("first")
        self.app.command("held")
        self.drain()
        note=str(self.app.transcript)
        for part in ("HTTP 400","8,411","8,192","context","/clear","Instance Manager"):
            self.assertIn(part,note)
        self.assertNotIn("private details",note)
        self.assertEqual(len(self.posts),1)
        self.assertEqual(self.app.waiting,["held"])
        self.assertEqual(self.app.limit,requested)
        self.assertFalse(self.history())

    def test_streamed_context_error_holds_tools_and_queued_drafts(self):
        error={"error":{"message":"This model's maximum context length is 16384 tokens. private details"}}
        self.reply(chunk("lead",tool_calls=[tool()])+b'data: '+json.dumps(error).encode()+b'\n\n')
        self.app.command("start")
        self.app.command("held")
        self.drain()
        note=str(self.app.transcript)
        self.assertIn("context",note)
        self.assertIn("/limit",note)
        self.assertNotIn("private details",note)
        self.assertEqual(self.app.waiting,["held"])
        self.assertFalse(list(self.root.iterdir()))
        self.assertFalse(self.history())

    def test_post_errors_distinguish_model_and_server_failures(self):
        for status,error,expected in (
            (400,"this model does not support tools","/tools off"),
            (500,{"message":"CUDA out of memory"},"memory"),
            (429,{},"busy"),(504,None,"timeout"),(413,"", "too large"),
            (422,{"type":"context_length_exceeded"},"/limit"),
            (400,{"message":"unrelated error about a file called context.py"},"HTTP 400"),
        ):
            with self.subTest(status=status,error=error):
                self.post_status=status
                self.reply(json.dumps({"error":error,"detail":"private details"}).encode(),media="application/json")
                self.app.command("start")
                self.drain()
                note=self.app.transcript[-1][1]
                self.assertIn(expected,note)
                self.assertNotIn("private details",note)
                if error and isinstance(error,dict) and "context.py" in error.get("message",""):
                    self.assertNotIn("/limit",note)
                self.assertFalse(self.history())

    def test_trickled_trailer_and_error_body_cannot_block_indefinitely(self):
        self.reply(chunk("one","stop")+b":",delay=threading.Event(),last="trickle")
        self.post_status=200
        self.app.command("first")
        self.drain(8)
        self.assertEqual(self.history(),["first","one"])
        self.post_status=400
        self.reply(b'{"error":',media="application/json",delay=threading.Event(),last="trickle")
        self.app.command("second")
        self.drain(8)
        self.assertIn("HTTP 400",self.app.transcript[-1][1])
        self.assertEqual(self.history(),["first","one"])

    def test_tool_finish_and_interrupted_followup_do_not_replay(self):
        stalled=threading.Event()
        self.reply(chunk(finish="tool_calls",tool_calls=[tool()]),delay=stalled)
        self.reply(chunk("partial"))
        self.app.command("first")
        self.app.command("later")
        self.assertTrue(stalled.wait(10))
        self.drain(10)
        self.assertEqual((self.root/"created.txt").read_text(),"written once")
        self.assertEqual(len(self.posts),2)
        self.assertFalse(self.history())
        self.assertEqual(self.app.waiting,["later"])
        self.assertIn("ended early",str(self.app.transcript))
        self.assertIsNotNone(self.app.retry_tools)
        self.reply(chunk("complete","stop"))
        self.reply(chunk("follow-up","stop"))
        self.app.command("/retry")
        self.drain()
        self.assertEqual(self.posts[2]["messages"],self.posts[1]["messages"])
        self.assertEqual(self.posts[2]["messages"][-1]["role"],"tool")
        self.assertNotIn("partial",str(self.posts[2]))
        self.assertNotIn("written once",str(self.posts[3]))
        self.assertEqual(self.history(),["first","complete","later","follow-up"])
        self.assertNotIn("written once",self.app.book.path.read_text())
        self.assertIsNone(self.app.retry_tools)

    def test_retry_after_followup_disconnect_reuses_completed_action(self):
        self.app.connect_tools()
        with patch.object(self.app.workspace,"run",wraps=self.app.workspace.run) as execute:
            self.reply(chunk(finish="tool_calls",tool_calls=[tool()]))
            self.reply(chunk("incomplete"))
            self.app.command("write once")
            self.drain()
            self.reply(chunk("partial again"))
            self.app.command("/retry")
            self.drain()
            replay=tool(i=4)
            replay["function"]["arguments"]='{"content":"written once","path":"created.txt"}'
            self.reply(chunk(finish="tool_calls",tool_calls=[replay]))
            self.reply(chunk("ok","stop"))
            self.app.command("/retry")
            self.drain()
            self.assertEqual(execute.call_count,1)
        self.assertEqual(self.posts[1]["messages"],self.posts[2]["messages"])
        self.assertEqual(self.posts[2]["messages"],self.posts[3]["messages"])
        self.assertEqual(self.posts[4]["messages"][-1]["tool_call_id"],"call_4")
        self.assertNotEqual(self.posts[4].get("tool_choice"),"none")
        self.assertIn("Reused workspace_write_file",str(self.app.transcript))
        self.assertEqual(self.history(),["write once","ok"])

    def test_tool_output_does_not_cross_chat_or_access_boundaries(self):
        for command in ("/clear","/tools off","/retry fresh","different task"):
            with self.subTest(command=command):
                self.app.command("/clear")
                self.app.command("/tools on")
                self.reply(chunk(finish="tool_calls",tool_calls=[tool()]))
                self.reply(chunk("incomplete"))
                self.app.command("write once")
                self.drain()
                self.assertIsNotNone(self.app.retry_tools)
                self.reply(chunk("ok","stop"))
                self.app.command(command)
                if command.startswith(("/tools","/clear")):
                    self.assertIsNone(self.app.retry_tools)
                    self.app.command("new request")
                self.drain()
                self.assertEqual([row["role"] for row in self.posts[-1]["messages"]],["system","user"])
                self.assertIsNone(self.app.retry_tools)

    def test_retry_refreshes_reads_but_does_not_repeat_a_write_after_a_read(self):
        self.app.connect_tools()
        file=self.root/"created.txt"
        read=dict(id="read_1",type="function",
            function=dict(name="workspace_read_file",arguments='{"path":"created.txt"}'))
        self.reply(chunk(finish="tool_calls",tool_calls=[tool()]))
        self.reply(chunk(finish="tool_calls",tool_calls=[read]))
        self.reply(chunk("partial"))
        self.app.command("verify the file")
        self.drain()
        self.assertEqual(file.read_text(),"written once")
        file.write_text("later edit")
        read["id"]="read_2"
        self.reply(chunk(finish="tool_calls",tool_calls=[read]))
        retry=tool(i=2)
        retry["function"]=dict(name="tesolo_call_tool",arguments=json.dumps({
            "name":"workspace_write_file","arguments":json.loads(retry["function"]["arguments"])}))
        self.reply(chunk(finish="tool_calls",tool_calls=[retry]))
        self.reply(chunk("finished","stop"))
        with patch.object(self.app.workspace,"run",wraps=self.app.workspace.run) as execute:
            self.app.command("/retry")
            self.drain()
            self.assertEqual([call.args[0] for call in execute.call_args_list],["workspace_read_file"])
        self.assertIn("later edit",self.posts[4]["messages"][-1]["content"])
        self.assertEqual(file.read_text(),"later edit")
        self.assertEqual(self.history(),["verify the file","finished"])

    def test_partial_batch_cannot_offer_complete_recovery(self):
        self.reply(chunk(finish="tool_calls",tool_calls=[tool()]))
        self.reply(chunk(finish="tool_calls",tool_calls=[tool("second",1),tool("third",2)]))
        self.app.connect_tools()
        with patch.object(self.app.workspace,"run",side_effect=["ok","ok",OSError()]):
            self.app.command("run batch")
            self.drain()
        self.assertEqual(len(self.posts),2)
        self.assertIsNone(self.app.retry_tools)
        self.assertFalse(self.history())

    def test_unfinished_call_is_not_run_or_replayed(self):
        self.reply(chunk(tool_calls=[tool()])+b"data: [DONE]\n\n")
        self.app.command("first")
        self.app.command("later")
        self.drain()
        self.assertFalse(list(self.root.iterdir()))
        self.assertEqual(len(self.posts),1)
        self.assertFalse(self.history())
        self.assertEqual(self.app.waiting,["later"])
        self.reply(chunk("ok","stop"))
        self.reply(chunk("restored","stop"))
        self.app.command("/retry")
        self.drain()
        self.assertEqual(self.history(),["first","ok","later","restored"])
        self.assertEqual(len(self.posts),3)

    def test_done_without_model_confirmation_keeps_visible_text_and_holds_queue(self):
        self.reply(chunk("short")+chunk(" reply")+b"data: [DONE]\r\n\r\n")
        self.reply(chunk("next","stop"))
        self.app.command("first")
        self.app.command("again")
        self.drain()
        self.assertIn("short reply",str(self.app.transcript))
        self.assertIn("Partial reply",str(self.app.transcript))
        self.assertFalse(self.history())
        self.assertEqual(self.app.waiting,["again"])
        self.assertEqual(len(self.posts),1)

    def test_done_is_not_a_finish_for_pending_actions_or_an_open_thinking_tag(self):
        for payload in (chunk("intro",tool_calls=[tool()]),chunk("intro<think>sample")):
            self.reply(payload+b"data: [DONE]\n\n")
            self.app.command("first")
            self.drain()
            self.assertFalse(self.history())
            self.assertFalse(list(self.root.iterdir()))
        self.assertEqual(len(self.posts),2)

    def test_multiline_sse_json_bom_comments_and_consecutive_frames(self):
        head=(b'\xef\xbb\xbfdata: {"choices": [\r\n'
              b': ping\r\ndata: {"delta":{"content":"multi"}}\r\n'
              b'data: ]}\r\n\r\n')
        self.reply(head+chunk(" line").rstrip(b"\n")+b"\n"+chunk(" ok","stop"))
        self.app.command("first")
        self.drain()
        self.assertEqual(self.history(),["first","multi line ok"])
        self.assertEqual(len(self.posts),1)

    def test_malformed_fragment_must_not_authorize_a_later_tool(self):
        for head in (b'data: {"choices":\n\n',b'data: {"choices":\ndata: [DONE]\n\n'):
            self.reply(head+chunk(finish="tool_calls",tool_calls=[tool()]))
            self.app.command("first")
            self.drain()
            self.assertFalse(self.history())
            self.assertFalse(list(self.root.iterdir()))
        self.assertEqual(len(self.posts),2)

    def test_filtered_or_length_limited_tools_do_not_run_or_request_correction(self):
        self.reply(chunk(finish="content_filter",tool_calls=[tool()]))
        self.app.command("start")
        self.drain()
        self.assertFalse(list(self.root.iterdir()))
        self.assertFalse(self.history())
        # When finish="length" cuts off a tool call, the incomplete batch MUST NOT run,
        # and the turn seamlessly auto-continues to the next hop!
        self.reply(chunk(finish="length",tool_calls=[tool()]))
        self.reply(chunk("continued without running truncated batch","stop"))
        self.app.command("start")
        self.drain()
        self.assertFalse(list(self.root.iterdir()))
        self.assertEqual(self.history(),["start","continued without running truncated batch"])
        self.assertEqual(len(self.posts),3)

    def test_structured_tool_arguments_round_trip_once(self):
        call=tool()
        args=json.loads(call["function"]["arguments"])
        args["content"]='line one\n"quoted" ☃'
        call["function"]["arguments"]=args
        self.reply(chunk(finish="tool_calls",tool_calls=[call]))
        self.reply(chunk("done","stop"))
        self.app.command("start")
        self.drain()
        self.assertEqual((self.root/"created.txt").read_text(),args["content"])
        replay=self.posts[-1]["messages"][-2]["tool_calls"][0]
        self.assertEqual(json.loads(replay["function"]["arguments"]),args)

    def test_spawn_accepts_object_and_fragmented_json_in_one_batch(self):
        from tesolo_chat import Delta
        d=Delta()
        name="qwen_fleet_spawn"
        first={"task":'review "A"\nthen B',"name":"one"}
        d.push({"choices":[{"delta":{"tool_calls":[
            dict(index=0,function=dict(name=name,arguments=first)),
            dict(index=1,function=dict(name=name,arguments='{"task":'))]}}]})
        d.push({"choices":[{"delta":{"tool_calls":[
            dict(index=1,function=dict(arguments='"second"}'))]},"finish_reason":"tool_calls"}]})
        calls,args,error=d.tool_batch()
        self.assertFalse(error)
        self.assertEqual(args,[first,{"task":"second"}])
        self.assertEqual([json.loads(c["function"]["arguments"]) for c in calls],args)
        for invalid in ([], 7, {"task":float("nan")}, '{"task":'):
            d=Delta()
            d.push({"choices":[{"delta":{"tool_calls":[dict(function=dict(name=name,arguments=invalid))]}}]})
            self.assertTrue(d.tool_batch()[2])

    def test_bad_tool_batch_returns_feedback_without_running_any_sibling(self):
        partial=tool("broken",1)
        partial["index"]=1
        partial["function"]["arguments"]='{"private-fragment":'
        for batch in ([tool(),partial],[tool(),tool("second")]):
            self.reply(chunk(finish="tool_calls",tool_calls=batch))
            self.reply(chunk("corrected","stop"))
            self.app.command("start")
            self.drain()
            self.assertFalse(list(self.root.iterdir()))
            self.assertEqual(self.history()[-2:],["start","corrected"])
            messages=self.posts[-1]["messages"]
            self.assertNotIn("private-fragment",str(messages)+str(self.app.transcript))
            feedback=[m for m in messages if m["role"]=="tool"]
            self.assertTrue(feedback)
            self.assertIn("No tool ran",feedback[-1]["content"])
            calls=messages[-1-len(feedback)]["tool_calls"]
            ids=[m["tool_call_id"] for m in feedback]
            self.assertEqual(len(set(ids)),len(ids))
            self.assertEqual([c["id"] for c in calls],ids)
            for call in calls:self.assertIsInstance(json.loads(call["function"]["arguments"]),dict)
            self.assertNotIn("/retry",str(self.app.transcript))
            self.app.command("/clear")
        self.assertEqual(len(self.posts),4)

    def test_correction_keeps_previous_result_and_queue_and_runs_only_repaired_call(self):
        wrong=tool("bad",1)
        wrong["function"]["arguments"]='{"path":"bad",'
        self.reply(chunk(finish="tool_calls",tool_calls=[tool("first")]))
        self.reply(chunk(finish="tool_calls",tool_calls=[wrong]))
        self.reply(chunk(finish="tool_calls",tool_calls=[tool("second",2)]))
        self.reply(chunk("finished","stop"))
        self.reply(chunk("next reply","stop"))
        self.app.connect_tools()
        with patch.object(self.app.workspace,"run",wraps=self.app.workspace.run) as execute:
            self.app.command("two actions")
            self.app.command("next")
            self.drain()
            self.assertEqual([c.args[1]["path"] for c in execute.call_args_list],["first","second"])
        self.assertEqual(len(self.posts),5)
        correction=self.posts[2]["messages"]
        self.assertEqual(correction[:-2],self.posts[1]["messages"])
        self.assertEqual(correction[-1]["tool_call_id"],"call_1")
        self.assertIn("JSON",correction[-1]["content"])
        self.assertIn("Tool error",str(self.app.transcript))
        self.assertNotIn("/retry",str(self.app.transcript))
        self.assertEqual(self.history(),["two actions","finished","next","next reply"])
        self.assertNotIn("No tool ran",self.app.book.path.read_text()+str(self.posts[-1]))

    def test_complete_bad_call_shapes_get_feedback_without_dispatch(self):
        for batch in ([],[None],{"bad":"shape"},[dict(index=64)], [dict(function={})],
                      [dict(id=42,function=tool()["function"])],
                      [dict(function=dict(name="bad",arguments="[]"))],
                      [dict(function=dict(name="bad",arguments=["wrong"]))],
                      [dict(function=dict(name="bad",arguments="x"*2_097_153))]):
            with self.subTest(batch_type=type(batch)):
                self.reply(message(None,"tool_calls",tool_calls=batch),media="application/json")
                self.reply(chunk("done","stop"))
                self.app.command("bad request")
                self.drain()
                self.assertEqual(self.history(),["bad request","done"])
                self.assertIn("No tool ran",self.posts[-1]["messages"][-1]["content"])
                self.assertFalse(list(self.root.iterdir()))
                self.app.command("/clear")

    def test_unconfirmed_bad_call_still_holds_the_queue(self):
        for ending in (b"",b"data: [DONE]\n\n"):
            self.reply(chunk(tool_calls=[dict(index=77)])+ending)
            self.app.command("start")
            self.app.command("later")
            self.drain()
            self.assertFalse(self.history())
            self.assertFalse(list(self.root.iterdir()))
            self.assertEqual(self.app.waiting,["later"])
            self.app.command("/clear")
        self.assertEqual(len(self.posts),2)

    def test_connector_argument_error_is_an_in_turn_result(self):
        self.reply(chunk(finish="tool_calls",tool_calls=[tool()]))
        self.reply(chunk("clarified","stop"))
        self.app.connect_tools()
        with patch.object(self.app.workspace,"call",side_effect=TypeError("private parameter")):
            self.app.command("original")
            self.drain()
        self.assertEqual(self.history(),["original","clarified"])
        self.assertIn("argument",self.posts[1]["messages"][-1]["content"])
        self.assertNotIn("private parameter",str(self.posts)+str(self.app.transcript))
        self.assertNotIn("/retry",str(self.app.transcript))

    def test_rejected_call_followed_by_disconnect_is_not_an_executed_action(self):
        self.reply(chunk(finish="tool_calls",tool_calls=[dict(index=77)]))
        self.reply(chunk("lost"))
        self.app.command("keep working")
        self.drain()
        self.assertEqual(len(self.posts),2)
        self.assertFalse(self.app.retry_needs_fresh)
        self.assertFalse(list(self.root.iterdir()))
        self.assertFalse(self.history())

    def test_correction_reuses_previously_completed_write(self):
        self.reply(chunk(finish="tool_calls",tool_calls=[tool()]))
        self.reply(chunk(finish="tool_calls",tool_calls=[dict(index=77)]))
        self.reply(chunk(finish="tool_calls",tool_calls=[tool(i=2)]))
        self.reply(chunk("finished","stop"))
        self.app.connect_tools()
        with patch.object(self.app.workspace,"run",wraps=self.app.workspace.run) as execute:
            self.app.command("write one file")
            self.drain()
            execute.assert_called_once()
        self.assertEqual(len(self.posts),4)
        self.assertEqual(self.history(),["write one file","finished"])

    def test_multiple_mistakes_stay_in_one_turn_and_do_not_resend_the_prompt(self):
        for event in (dict(function=dict(name="read",arguments='{"path":')),
                      dict(function=dict(name="read",arguments='["test"]')),
                      dict(function=dict(name="read",arguments='{"offset":NaN}'))):
            self.reply(chunk(finish="tool_calls",tool_calls=[event]))
        self.reply(chunk("recovered","stop"))
        self.app.command("original")
        self.drain()
        self.assertEqual(len(self.posts),4)
        for i,post in enumerate(self.posts):
            self.assertEqual([m["content"] for m in post["messages"] if m["role"]=="user"],["original"])
            self.assertEqual(sum(m["role"]=="tool" for m in post["messages"]),i)
        self.assertEqual(self.history(),["original","recovered"])
        self.assertNotIn("/retry",str(self.app.transcript))

    def test_reason_delimiters_and_usage_trailer(self):
        usage=b'data: {"choices":[],"usage":{"completion_tokens":19}}\n\n'
        self.reply(chunk("<thi")+chunk("nk>hidden")+chunk(" data</th")+chunk("ink>OK","stop")+usage)
        self.app.command("details")
        self.drain()
        self.assertEqual(self.history(),["details","OK"])
        self.assertIn("19 tokens",self.app.stats)
        self.assertNotIn("hidden",str(self.app.transcript)+self.app.book.path.read_text())
        self.reply(chunk(reasoning_content="suppressed")+chunk("\n")+chunk("</thi")+chunk("nk>yes","stop"))
        self.app.command("again")
        self.drain()
        self.assertEqual(self.history()[-1],"yes")
        self.assertNotIn("suppressed",self.app.book.path.read_text())

    def test_plain_rental_text_visible_before_final_chunk_and_on_interruption(self):
        arrived=threading.Event()
        self.reply(chunk("visible ")+chunk("text"),delay=arrived)
        self.app.command("first")
        self.assertTrue(arrived.wait(10))
        end=time.monotonic()+10
        while self.app.answer!="visible text" and time.monotonic()<end:
            self.app.drain()
            time.sleep(.002)
        self.assertEqual(self.app.answer,"visible text")
        self.assertIsNotNone(self.app.turn)
        line=self.app.activity(110,n.Snapshot({})).text
        self.assertIn("12 chars",line)
        self.assertNotIn("tok/s",line)
        self.release.set()
        self.drain()
        self.assertFalse(self.history())
        self.assertIn("visible text",str(self.app.transcript))
        self.assertIn("ended early",str(self.app.transcript))
        self.assertEqual(len(self.posts),1)

    def test_model_timings_render_live_without_dropping_usage_trailer(self):
        arrived=threading.Event()
        first=b'data: {"timings":{"predicted_per_second":35.5},"choices":[{"delta":{"content":"start"}}]}\n\n'
        last=chunk(" end","stop")+b'data: {"choices":[],"usage":{"completion_tokens":16}}\n\n'
        self.reply(first,delay=arrived,last=last)
        self.app.command("measure")
        self.assertTrue(arrived.wait(10))
        end=time.monotonic()+10
        while self.app.answer!="start" and time.monotonic()<end:
            self.app.drain()
            time.sleep(.002)
        self.assertIn("35.5 tok/s",self.app.activity(70,n.Snapshot({})).text)
        self.release.set()
        self.drain()
        self.assertIn("35.5 tok/s decode",self.app.stats)
        self.assertIn("16 tokens",self.app.stats)
        self.assertEqual(self.history(),["measure","start end"])

    def test_turn_speed_counts_only_known_output_across_steps(self):
        usage=b'data: {"usage":{"completion_tokens":12}}\n\n'
        with patch.object(n,"later",lambda task:None):
            self.reply(chunk(finish="tool_calls",tool_calls=[tool()])+usage)
            self.reply(chunk("ok","stop")+usage)
            self.app.command("write")
            self.app.turn.run()
            self.app.start=self.app.turn.finished_at-2.0
            self.app.drain()
            self.assertIn("24 tokens",self.app.stats)
            self.assertIn("12.0 tok/s avg",self.app.stats)
            self.reply(chunk(finish="tool_calls",tool_calls=[tool("extra")]))
            self.reply(chunk("yes","stop")+usage)
            self.app.command("second")
            self.app.turn.run()
            self.app.start=self.app.turn.finished_at-2.0
            self.app.drain()
            self.assertIn("12 tokens in final step",self.app.stats)
            self.assertNotIn("tok/s",self.app.stats)

    def test_malformed_timing_is_ignored(self):
        self.reply(b'data: {"timings":{"predicted_per_second":true},"usage":{"completion_tokens":"unknown"}}\n\n'
                   +b'data: {"timings":{"predicted_per_second":1e999}}\n\n'+chunk("ok","stop"))
        self.app.command("try")
        self.drain()
        self.assertEqual(self.history(),["try","ok"])
        self.assertNotIn("tok/s",self.app.stats)

    def test_timeout_after_complete_action_keeps_results_in_memory(self):
        silent=threading.Event()
        self.reply(chunk(finish="tool_calls",tool_calls=[tool()]))
        self.reply(chunk("delayed"),delay=silent)
        self.app.command("use a tool")
        self.assertTrue(silent.wait(10))
        self.app.command("/timeout 1")
        self.app.start-=2
        self.app.drain()
        self.assertIsNotNone(self.app.retry_tools)
        self.assertIsNone(self.app.turn)
        self.release.set()
        self.app.command("/timeout 0")
        self.reply(chunk("finished","stop"))
        self.app.command("/retry")
        self.drain()
        self.assertEqual(len(self.posts),3)
        self.assertEqual(self.posts[1]["messages"],self.posts[2]["messages"])
        self.assertEqual(self.history(),["use a tool","finished"])
        self.assertIsNone(self.app.retry_tools)

    def test_quiet_generation_remains_cancellable_and_resumes(self):
        waiting=threading.Event()
        self.reply(chunk(reasoning_content="thinking"),delay=waiting,last=chunk("Y","stop"))
        self.app.command("ask")
        self.assertTrue(waiting.wait(10))
        end=time.monotonic()+10
        while (self.app.turn is None or self.app.turn.stream_socket is None) and time.monotonic()<end:
            self.app.drain()
            time.sleep(.005)
        self.app.drain()
        self.assertIsNotNone(self.app.turn)
        self.assertIsNotNone(self.app.turn.stream_socket)
        self.assertIsNone(self.app.turn.stream_socket.gettimeout())
        self.app.start-=7200
        self.app.drain()
        self.assertIsNotNone(self.app.turn)
        self.release.set()
        self.drain()
        self.assertEqual(self.history(),["ask","Y"])

    def test_stop_while_checking_model_interrupts_the_response_body(self):
        self.model_gate=self.release
        self.app.command("ask")
        self.app.command("next")
        self.assertTrue(self.model_waiting.wait(10))
        end=time.monotonic()+10
        while (not getattr(self.app.turn,"conn",None) or self.app.turn.conn.sock is not None) and time.monotonic()<end:
            time.sleep(.005)
        current=self.threads[0]
        self.app.command("/stop")
        current.join(5)
        self.assertFalse(current.is_alive())
        self.assertEqual(self.app.command("/queue edit"),"next")
        self.assertEqual(self.posts,[])

    def test_late_ui_poll_keeps_reply_completed_before_timeout(self):
        self.app.command("/timeout 30")
        self.reply(chunk("yes","stop"))
        self.app.command("now")
        self.threads[0].join(10)
        self.assertFalse(self.threads[0].is_alive())
        with patch.object(n,"time",Mock(wraps=time)) as clock:
            clock.monotonic.return_value=self.app.start+35
            self.app.drain()
        self.assertEqual(self.history(),["now","yes"])

    def test_computer_exec_emits_basename_without_leaking_arguments(self):
        call=dict(id="c1",type="function",function=dict(
            name="computer_exec",
            arguments=json.dumps({"argv":["/usr/bin/false","--secret-arg","supersecret_value"]}),
        ))
        self.reply(chunk(finish="tool_calls",tool_calls=[call]))
        self.reply(chunk("checked","stop"))
        self.app.command("run check")
        self.drain()
        transcript_text=str(self.app.transcript)
        self.assertIn("false",transcript_text)
        self.assertNotIn("supersecret_value",transcript_text)
        self.assertNotIn("--secret-arg",transcript_text)


if __name__=="__main__":
    unittest.main()

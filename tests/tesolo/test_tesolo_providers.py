"""Exercise real subprocess pipes and PTYs. PATH contains only this test's fixture programs."""
import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace
import select
import signal
import subprocess
import sys
import tempfile
try:
    import termios
except ImportError:
    termios = None
import time
import unittest
from unittest.mock import patch

import tesolo_native as solo
from tesolo_providers import Provider, ProviderTurn, provider_status


FIXTURE = r'''#!/usr/bin/python3 -EsB
import hashlib, json, os, signal, subprocess, sys, time
from pathlib import Path
cli = Path(sys.argv[0]).name
args = sys.argv[1:]
acp = cli in ("grok", "gemini") or (cli == "agy" and args[:1] == ["acp"])
servers = []
settings = []
case = os.environ.get("FAKE_CASE", "")
thread = "test-thread-" + cli
root = Path(os.environ["FAKE_DIR"])
def send(**data):
    print(json.dumps(data), flush=True)
def read():
    return json.loads(sys.stdin.readline())
def record(**data):
    with (root/"log").open("a") as f:
        print(json.dumps(data), file=f)
def reply(req, **data):
    send(jsonrpc="2.0", id=req["id"], result=data)
def stream(kind, **data):
    send(method="session/update", params={"sessionId":thread,"update":{"sessionUpdate":kind,**data}})
def rpc(method, **data):
    send(method=method, params={"threadId":thread, **data})
if case == "split-auth":
    print("authenti", file=sys.stderr, end="", flush=True)
    time.sleep(0.16)
    print("cation required private-SENSITIVE", file=sys.stderr, flush=True)
    raise SystemExit(1)
if case == "auth":
    print("401 unauthenticated password-SENSITIVE", file=sys.stderr)
    raise SystemExit(1)
if cli in ("claude", "agy") and not acp:
    assert "--output-format" in args and "--input-format" in args
    assert args.count("stream-json") == 2
    msg = read()
    assert msg["event" if cli=="agy" else "type"] == "user"
    assert msg["message"]["role"] == "user"
    prompt = msg["message"]["content"][0]["text"]
    images = msg["message"]["content"][1:]
    flag = "--conversation" if cli == "agy" else "--resume"
    resumed = args[args.index(flag)+1] if flag in args else None
    assert not sys.stdin.read()
    if cli == "agy":
        send(event="init", conversation_id=thread, init={"model":"native-id"})
    else:
        if "--mcp-config" in args:
            cfg_arg = args[args.index("--mcp-config")+1]
            cfg_raw = Path(cfg_arg).read_text(encoding="utf-8") if Path(cfg_arg).is_file() else cfg_arg
            config = json.loads(cfg_raw)["mcpServers"]
            if config:
                assert list(config) == ["toolsengine"] and config["toolsengine"].pop("type") == "stdio"
                servers = [{"name":"toolsengine", **config["toolsengine"]}]
        send(type="system", subtype="init", session_id=thread, model="native-id")
else:
    req = read()
    assert req["method"] == "initialize"
    if case == "early-thread":
        send(id=2, result={"thread":{"id":thread}})
        read()
        raise SystemExit(1)
    reply(req, protocolVersion=1, agentCapabilities={"promptCapabilities":{"image":case!="no-image"}})
    if cli=="codex":
        assert "app-server" in args and read()["method"]=="initialized"
        options = dict(s.split("=",1) for s in args if s.startswith("mcp_servers."))
        if options:
            assert len(options) == 2
            servers = [dict(name="toolsengine", command=json.loads(options["mcp_servers.toolsengine.command"]),
                            args=json.loads(options["mcp_servers.toolsengine.args"]))]
        req = read()
        assert req["method"] in ("thread/resume", "thread/start")
        resumed = req["params"].get("threadId")
        args += [req["params"].get("model")]
        reply(req, thread={"id":thread}, model="native-id")
        req = read()
        assert req["method"]=="turn/start" and req["params"]["threadId"]==thread
        args += [req["params"].get("effort")]
        prompt=req["params"]["input"][0]["text"]
        images=req["params"]["input"][1:]
        reply(req, turn={"id":"turn-1"})
        rpc("turn/started", turn={"id":"turn-1"})
    else:
        assert (cli=="gemini" and "--acp" in args) or (cli=="grok" and "agent" in args and "--no-leader" in args and args[-1]=="stdio") or (cli=="agy" and args[:1]==["acp"])
        req = read()
        assert req["method"] in ("session/load","session/new")
        resumed = req["params"].get("sessionId")
        servers = req["params"]["mcpServers"]
        for server in servers:
            assert server.pop("env") == []
        if resumed:
            stream("agent_message_chunk",content={"text":"replayed-SENSITIVE"})
        choices = [{"category":"model","id":"model-select","currentValue":"native-id"},
                   {"category":"thought_level","id":"reasoning","currentValue":"low"}]
        if case=="no-config":
            choices = []
        if case == "empty-error":
            send(id=req["id"],error={})
        elif case == "bad-load":
            send(id=req["id"],result=[])
        elif case == "bad-session":
            reply(req, sessionId="")
        else:
            reply(req, sessionId=thread, models={"currentModelId":"native-id"},configOptions=choices)
        req = read()
        while req["method"] in ("session/set_model","session/set_config_option"):
            assert cli in ("agy","gemini","grok") and req["params"]["sessionId"]==thread
            settings.append(req["params"])
            args += [req["params"].get("value") or req["params"].get("modelId")]
            if case=="bad-option":
                send(jsonrpc="2.0", id=req["id"], error={"code":-32602,"message":"SENSITIVE"})
                raise SystemExit(0)
            if case == "unchanged-setting":
                reply(req, configOptions=choices)
            else:
                reply(req)
            req=read()
        assert req["method"]=="session/prompt" and req["params"]["sessionId"]==thread
        prompt = req["params"]["prompt"][0]["text"]
        images = req["params"]["prompt"][1:]
assert not resumed or resumed==thread
probe = None
if servers and case=="bridge":
    server, = servers
    assert server["name"]=="toolsengine"
    assert server["command"] == sys.executable
    process = subprocess.run([server["command"], *server["args"]], input='{"method":"tools/list"}\n',
                             capture_output=True, text=True, check=True, timeout=3)
    probe = json.loads(process.stdout)
elif servers and case in ("real-bridge","real-modes","real-stall"):
    server, = servers
    assert server["name"]=="toolsengine"
    assert "--tools-mcp" in server["args"] and "--workspace" in server["args"]
    method = os.environ.get("FIXTURE_READ_TOOL", "workspace_read_file")
    with subprocess.Popen([server["command"], *server["args"]],stdin=subprocess.PIPE,stdout=subprocess.PIPE) as peer:
        serial=0
        def exchange(method, **params):
            global serial
            serial += 1
            packet=dict(jsonrpc="2.0",method=method,params=params)
            if method!="notifications/initialized":
                packet["id"]=serial
            peer.stdin.write((json.dumps(packet)+"\n").encode())
            peer.stdin.flush()
            if "id" not in packet:return
            reply=json.loads(peer.stdout.readline())
            assert reply["id"]==serial
            return reply["result"]

        hello=exchange("initialize",protocolVersion="2025-06-18",capabilities={},
                       clientInfo={"name":"fixture","version":"1"})
        exchange("notifications/initialized")
        page=exchange("tools/list")
        names=[]
        for _ in range(32):
            names.extend(row["name"] for row in page["tools"])
            if "nextCursor" not in page:break
            page=exchange("tools/list",cursor=page["nextCursor"])
        else:raise AssertionError("Unbounded tool list")
        assert len(names)==len(set(names))
        probe={"server":hello["serverInfo"]["name"], "tools":names,
               "read":exchange("tools/call",name=method,arguments={"path":"fixture.txt"})}
        if "extra_103" in names:
            probe["extra"]=exchange("tools/call",name="extra_103",arguments={})
        peer.stdin.close()
        assert peer.wait(timeout=8)==0
if case == "pressure":
    print("x"*250000, file=sys.stderr)
record(cli=cli,args=args,cwd=os.getcwd(),pid=os.getpid(),resumed=resumed,servers=servers,settings=settings,probe=probe,images=images,
       digest=hashlib.sha256(prompt.encode()).hexdigest())
if case == "stalled":
    time.sleep(15)
if case == "group":
    if not os.fork():
        signal.signal(signal.SIGTERM,signal.SIG_IGN)
        record(worker=os.getpid())
        time.sleep(15)
        raise SystemExit(0)
    time.sleep(15)
if case == "inherited":
    if not os.fork():
        time.sleep(6)
        os._exit(0)
    raise SystemExit(1)
if case == "session-change":
    if cli == "claude":
        send(type="result",subtype="success",session_id="other",result="wrong-SENSITIVE")
    else:
        send(event="result",result={"status":"SUCCESS","conversation_id":"other","response":"wrong-SENSITIVE"})
    raise SystemExit(0)
if case == "slow-tail":
    packet=json.dumps(dict(type="result",subtype="success",session_id=thread,result="slow Ω"),ensure_ascii=False).encode()
    split=packet.index("Ω".encode())+1
    os.write(1,packet[:split])
    time.sleep(0.2)
    os.write(1,packet[split:])
    raise SystemExit(0)
if case == "bad-result":
    send(type="assistant",message={"content":[{"type":"text","text":"unfinished"}]})
    send(type="result",subtype="success",result={"wrong":"SENSITIVE"})
    raise SystemExit(0)
if case == "interrupted":
    send(type="result",subtype="success",stop_reason="cancelled",result="wrong-SENSITIVE")
    raise SystemExit(0)
if case == "disconnect":
    os.close(1)
    time.sleep(15)
if case == "malformed":
    print('{"error":"private-SENSITIVE"',flush=True)
    raise SystemExit(0)
if case == "error":
    if cli=="agy" and not acp:
        send(event="result",result={"status":"ERROR","error":"usage limit private-SENSITIVE"})
    elif cli=="claude":
        send(type="result",subtype="error",is_error=True,result="usage limit private-SENSITIVE")
    elif cli=="codex":
        rpc("turn/completed",turn={"id":"turn-1","status":"failed","error":{"message":"usage limit private-SENSITIVE"}})
    else:
        send(id=req["id"],error={"message":"usage limit private-SENSITIVE"})
    raise SystemExit(0)
if case == "approval":
    if cli=="codex":
        send(jsonrpc="2.0",id=102,method="item/commandExecution/requestApproval",params={"command":"inspect"})
    else:
        send(jsonrpc="2.0",id=102,method="session/request_permission",params={
           "toolCall":{"title":"inspect"},"options":[{"kind":k,"optionId":k} for k in ("allow_once","reject_once")]})
    decision=read()
    assert decision["id"]==102
    record(decision=decision["result"])
if cli=="codex":
    if case == "summary":
        rpc("turn/completed",turn={"id":"turn-1","status":"completed","items":[
            {"type":"reasoning","text":"hidden-SENSITIVE"},
            {"type":"agentMessage","phase":"commentary","text":"progress"},
            {"type":"agentMessage","phase":"final_answer","text":"canonical"}]})
        raise SystemExit(0)
    rpc("item/agentMessage/delta",turnId="other-turn",itemId="stale",delta="stale-SENSITIVE")
    rpc("item/started", item={"type":"reasoning","text":"hidden-SENSITIVE"})
    rpc("item/agentMessage/delta", itemId="one", delta="part")
    rpc("item/agentMessage/delta", itemId="one", delta=" two")
    rpc("item/completed", item={"type":"agentMessage","id":"one","text":"part two","phase":"final_answer"})
    rpc("thread/tokenUsage/updated", tokenUsage={"last":{"outputTokens":11}})
    if case != "partial":
        rpc("turn/completed",turn={"id":"turn-1","status":"completed"})
elif acp:
    stream("agent_thought_chunk",content={"text":"hidden-SENSITIVE"})
    stream("agent_message_chunk",content={"text":"part"})
    stream("agent_message_chunk",content={"text":" two"})
    if case != "partial":
        reply(req, stopReason="end_turn", _meta={"usage":{"outputTokens":11}})
elif cli=="agy":
    send(event="step_update",step_update={"step_type":"thinking","text_delta":"hidden-SENSITIVE"})
    send(event="step_update",step_update={"step_type":"agent_response","text_delta":"part"})
    if case != "partial":
        send(event="result",result={"status":"SUCCESS","response":"part two","usage":{"output_tokens":11}})
else:
    send(type="assistant",parent_tool_use_id="child",message={"content":[{"type":"text","text":"child-SENSITIVE"}]})
    send(type="stream_event",event={"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden-SENSITIVE"}})
    send(type="stream_event",event={"type":"content_block_delta","delta":{"type":"text_delta","text":"part"}})
    send(type="assistant",message={"content":[{"type":"text","text":"part two"},{"type":"tool_use","input":"hidden-SENSITIVE"}]})
    if case != "partial":
        send(type="result",subtype="success",result="part two",usage={"output_tokens":11})
if case in ("flush-ok","flush-error"):
    print("x"*250000, file=sys.stderr, flush=True)
    print("y"*250000, flush=True)
if case in ("unsuccessful","flush-error"):
    raise SystemExit(2)
'''


class ProviderTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root/"workspace"
        self.folder.mkdir()
        for name in ("agy", "gemini", "grok", "claude", "codex"):
            path = self.root/name
            path.write_text(FIXTURE)
            path.chmod(0o700)
        env = dict(HOME=str(self.root), PATH=str(self.root), XDG_STATE_HOME=str(self.root/"state"),
                   FAKE_DIR=str(self.root), TERM="xterm-256color", LANG="C.UTF-8")
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.enterContext(patch.object(solo, "HOME", self.root/"state"/"tesolo"))
        for name in ("lens_request", "LiveSession", "request", "Turn"):
            self.enterContext(patch.object(solo, name, side_effect=AssertionError("Unexpected GPU path")))
        self.enterContext(patch.object(solo.runtime, "output_limit", side_effect=AssertionError("GPU lookup")))

    def app(self, provider="codex", *options):
        args = solo.parser().parse_args(["--provider", provider, "--workspace", str(self.folder), *options])
        app = solo.App(args)
        self.addCleanup(app.cancel)
        return app

    def records(self):
        path = self.root/"log"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def wait(self, app, condition=None, seconds=10):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            app.drain()
            if (condition() if condition else not app.turn):
                return
            time.sleep(0.01)
        self.fail(f"Turn failed to settle in {seconds}s. Phase {app.phase}. {app.transcript[-1][0]}")

    def fixture_turn(self, command, bridge, *, mode="off", saved=None, model=None, effort=None, images=()):
        name = "gemini" if command=="agy" else command
        provider = Provider(name, name.title(), command, str(self.root/command), self.folder,
                            model=model, effort=effort, timeout=12)
        events = []
        turn = ProviderTurn(provider, saved, "private turn", lambda *event: events.append(event))
        self.assertEqual(turn.tools_mode, "off")
        turn.tools_mode = mode
        turn.images = images
        if bridge is None:
            turn.run()
        else:
            with patch.dict(sys.modules,tesolo_tools=SimpleNamespace(mcp_argv=bridge, specs=lambda *_: {})):
                turn.run()
        self.assertTrue(turn.finished.is_set())
        self.assertFalse([e for e in events if e[0]=="approval"])
        return events

    def test_private_image_blocks_stay_on_the_pipe(self):
        data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        for cli in ("codex","claude","grok","gemini","agy"):
            events = self.fixture_turn(cli,None,images=(("image/png",data),))
            self.assertEqual(events[-1][0],"done",events)
            row = self.records()[-1]
            self.assertNotIn(data,str(row["args"]))
            self.assertNotIn(data,str(events))
            self.assertEqual(row["servers"],[])
            if cli=="codex":
                expected = dict(type="image",url="data:image/png;base64,"+data)
            elif cli=="claude":
                expected = dict(type="image",source=dict(type="base64",media_type="image/png",data=data))
            else:
                expected = dict(type="image",mimeType="image/png",data=data)
            self.assertEqual(row["images"],[expected])
        os.environ["FAKE_CASE"]="no-image"
        events=self.fixture_turn("agy",None,images=(("image/png",data),))
        self.assertEqual(events[-1][0],"error")
        self.assertIn("No message was sent",events[-1][1])
        self.assertEqual(len(self.records()),5)

    def test_live_toolset_switch_resumes_each_vendor_without_persistent_registration(self):
        os.environ["FAKE_CASE"] = "bridge"
        probe = self.root/"stdio 'fixture' Ω.py"
        probe.write_text(
            "import json, os, sys\n"
            "assert json.loads(sys.stdin.readline())['method']=='tools/list'\n"
            "print(json.dumps([sys.argv[1:],os.environ['FAKE_CASE'],os.getcwd()]))\n"
        )
        calls = []
        literal = 'quoted "path" # Ω \' $HOME $(touch unexpected) \\\\ --other-option'

        def bridge(mode, cwd):
            calls.append((mode,cwd))
            return ["/usr/bin/python3", "-ISB", str(probe), mode, literal]

        for command in ("codex", "claude", "grok", "gemini", "agy"):
            with self.subTest(command=command):
                calls.clear()
                saved = None
                pids = []
                for mode in ("off", "on", "personal", "project-work", "full", "off"):
                    events = self.fixture_turn(command, bridge, mode=mode, saved=saved)
                    self.assertEqual(events[-1][0],"done",events)
                    row = self.records()[-1]
                    self.assertNotIn("private turn", str(row))
                    self.assertFalse({"features.hooks=false","--bare","disableAllHooks"}.intersection(row["args"]))
                    self.assertNotIn("replayed-SENSITIVE", str(events))
                    self.assertEqual(row["resumed"],saved["thread"] if saved else None)
                    pids.append(row["pid"])
                    saved = events[-1][1]["provider"]
                    self.assertEqual(set(saved),{"name","command","thread"})
                    self.assertEqual(saved["thread"],"test-thread-"+command)
                    if mode=="off":
                        self.assertEqual(row["servers"],[])
                        self.assertIsNone(row["probe"])
                    else:
                        self.assertEqual(row["servers"], [dict(name="toolsengine",command="/usr/bin/python3",
                                                               args=["-ISB",str(probe),mode,literal])])
                        self.assertEqual(row["probe"],[[mode,literal],"bridge",str(self.folder)])
                self.assertEqual(len(set(pids)),len(pids))
                self.assertEqual(calls,[(mode,self.folder) for mode in ("on","personal","project-work","full")])
        self.assertEqual(list(self.folder.iterdir()),[])

    @unittest.skipUnless(Path(solo.__file__).with_name("tesolo_tools.py").is_file(), "requires the ToolsEngine bridge")
    def test_real_stdio_client_lists_and_reads_only_the_selected_workspace(self):
        from tesolo_tools import mcp_argv
        os.environ["FAKE_CASE"] = "real-bridge"
        (self.folder/"fixture.txt").write_text("local fixture contents")
        for command in ("codex","grok","claude","agy","gemini"):
            with self.subTest(command=command):
                events = self.fixture_turn(command,mcp_argv,mode="on")
                self.assertEqual(events[-1][0],"done",events)
                probe = self.records()[-1]["probe"]
                self.assertEqual(probe["server"],"ToolsEngine")
                self.assertTrue(15<=len(probe["tools"])<=40)
                self.assertIn("workspace_patch_file",probe["tools"])
                self.assertIn("workspace_read_file",probe["tools"])
                self.assertIn("local fixture contents",str(probe["read"]))
                self.assertNotIn("local fixture contents",str(events))

    def register_extra(self, *, hold=False):
        import tesolo_tools
        folder = tesolo_tools.config_root()
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        peer = self.root/"extra.py"
        peer.write_text(r"""
import json, os, signal, sys, time
from pathlib import Path
for line in sys.stdin:
    req=json.loads(line)
    if "id" not in req:continue
    result={}
    if req["method"]=="tools/list":
        if sys.argv[1]=="hold":
            signal.signal(signal.SIGTERM,signal.SIG_IGN)
            Path(sys.argv[2]).write_text(str(os.getpid()))
            time.sleep(5)
        result={"tools":[{"name":f"extra.{i}","inputSchema":{"type":"object"}} for i in range(104)]}
    elif req["method"]=="tools/call":
        assert req["params"]["name"]=="extra.103"
        result={"content":[{"type":"text","text":"selected extension"}]}
    print(json.dumps(dict(jsonrpc="2.0",id=req["id"],result=result)),flush=True)
""")
        spec=dict(command=sys.executable,args=["-ISB",str(peer),"hold" if hold else "ok",str(self.root/"worker")])
        servers={"extra":spec}
        if hold:
            servers["other"]={**spec,"args":[*spec["args"][:-1],str(self.root/"other")]}
        path=folder/"my-tools.json"
        path.write_text(json.dumps(dict(mcpServers=servers)))
        path.chmod(0o600)
        return path

    def test_real_bridge_paged_toolsets_on_resumed_provider_turns(self):
        os.environ["FAKE_CASE"]="real-modes"
        (self.folder/"fixture.txt").write_text("local fixture contents")
        self.register_extra()
        for command in ("codex","claude","grok","gemini","agy"):
            saved = full = None
            for mode in ("off","minimal","on","full","my-tools","off"):
                with self.subTest(command=command,mode=mode):
                    events = self.fixture_turn(command,None,mode=mode,saved=saved)
                    self.assertEqual(events[-1][0],"done",events)
                    row=self.records()[-1]
                    self.assertEqual(row["resumed"],saved["thread"] if saved else None)
                    saved=events[-1][1]["provider"]
                    if mode=="off":
                        self.assertEqual(row["servers"],[])
                        self.assertIsNone(row["probe"])
                        continue
                    probe=row["probe"]
                    self.assertIn("local fixture contents",str(probe["read"]))
                    names=set(probe["tools"])
                    if mode=="minimal":
                        self.assertEqual(len(names),5)
                    elif mode=="on":
                        self.assertTrue(15<=len(names)<=40)
                        self.assertTrue({"workspace_patch_file","computer_status"}<=names)
                    elif mode=="full":
                        self.assertIn("docx_outline",names)
                        self.assertNotIn("extra_103",names)
                        full=names
                    else:
                        self.assertEqual(names,full|{f"extra_{i}" for i in range(104)})
                        self.assertIn("selected extension",str(probe["extra"]))
                    self.assertNotIn("local fixture contents",str(events))

    def test_bad_registration_never_sends_the_prompt(self):
        path=self.register_extra()
        path.write_text('{"mcpServers":{"extra":{"command":"./private-SENSITIVE"}}}')
        events=self.fixture_turn("claude",None,mode="my-tools")
        self.assertEqual(events[-1][0],"error")
        self.assertNotIn("SENSITIVE",str(events))
        self.assertFalse(self.records())
        self.assertEqual(self.fixture_turn("claude",None,mode="off")[-1][0],"done")

    def test_saved_provider_thread_uses_the_current_toolset(self):
        os.environ["FAKE_CASE"]="real-modes"
        (self.folder/"fixture.txt").write_text("local fixture contents")
        self.register_extra()
        app=self.app("claude","--tools","full")
        app.command("first")
        self.wait(app)
        self.assertIn("docx_outline",self.records()[-1]["probe"]["tools"])
        reopened=self.app("claude","--resume",app.book.id,"--tools","my-tools")
        reopened.command("second")
        self.wait(reopened)
        self.assertEqual(self.records()[-1]["resumed"],"test-thread-claude")
        self.assertIn("extra_103",self.records()[-1]["probe"]["tools"])
        reopened.command("/tools full")
        self.wait(reopened,lambda:bool(reopened.tool_catalog))
        self.assertIsNone(reopened.workspace)
        self.assertNotIn("extra_103",reopened.tool_catalog.rows)
        reopened.command("again")
        self.wait(reopened)
        self.assertEqual(self.records()[-1]["resumed"],"test-thread-claude")
        self.assertNotIn("extra_103",self.records()[-1]["probe"]["tools"])

    @unittest.skipUnless(sys.platform.startswith("linux") and hasattr(os,"waitid"), "Linux process groups")
    def test_cancellation_reaps_nested_mcp_connectors(self):
        os.environ["FAKE_CASE"]="real-stall"
        (self.folder/"fixture.txt").write_text("local fixture contents")
        self.register_extra(hold=True)
        app=self.app("grok","--tools","my-tools")
        app.enter_busy_mode="queue"
        app.command("stalled command")
        app.command("queued")
        files=(self.root/"worker",self.root/"other")
        self.wait(app,lambda:all(p.exists() and p.read_text() for p in files))
        pids=[int(p.read_text()) for p in files]
        app.command("/tools off")
        self.assertIsNone(app.turn)
        self.assertTrue(len(app.book.messages) <= 2)
        self.assertEqual(app.held_drafts,["queued"])
        for pid in pids:
            try:state=Path(f"/proc/{pid}/stat").read_text().split()[2]
            except FileNotFoundError:continue
            self.assertIn(state,("Z","X"))
        os.environ["FAKE_CASE"]="real-modes"
        app.command("/retry")
        self.wait(app)
        # The partial turn plus the resumed turn: 4 messages total.
        self.assertEqual(len(app.book.messages),4)
        self.assertFalse(self.records()[-1]["servers"])

    def test_invalid_toolset_or_malformed_argv_stops_before_sending_a_prompt(self):
        def invalid(*_):
            raise ValueError("SENSITIVE user-defined toolset")

        for bridge in (invalid, lambda *_:[], lambda *_:["relative", "value"],
                       lambda *_:["/bin/test","\nSENSITIVE"], lambda *_:["/bin/test",{}],
                       lambda *_:None):
            events = self.fixture_turn("codex", bridge, mode="custom")
            self.assertEqual(events[-1][0],"error")
            self.assertIn("/tools off", events[-1][1])
            self.assertNotIn("SENSITIVE",str(events))
        self.assertFalse(self.records())
        events = self.fixture_turn("codex", invalid, saved=dict(name="codex",command="codex",
                                   thread="test-thread-codex",tools_mode="full",bridge=["/untrusted"]))
        self.assertEqual(events[-1][0],"done")
        self.assertEqual(self.records()[-1]["servers"],[])

    def test_agy_acp_preserves_explicit_model_and_effort_or_stops_before_the_prompt(self):
        bridge = lambda *_:["/usr/bin/python3","-ISB","fixture"]
        events = self.fixture_turn("agy",bridge,mode="on",model="chosen-id",effort="high")
        self.assertEqual(events[-1][0],"done",events)
        self.assertEqual(self.records()[-1]["settings"],[
            dict(sessionId="test-thread-agy",configId="model-select",value="chosen-id"),
            dict(sessionId="test-thread-agy",configId="reasoning",value="high")])
        os.environ["FAKE_CASE"]="no-config"
        events = self.fixture_turn("agy",bridge,mode="custom",model="chosen-id")
        self.assertEqual(events[-1][0],"done",events)
        self.assertEqual(self.records()[-1]["settings"],[
            dict(sessionId="test-thread-agy",modelId="chosen-id")])
        events = self.fixture_turn("agy",bridge,mode="full",effort="high")
        self.assertEqual(events[-1][0],"error")
        self.assertIn("/effort auto",events[-1][1])
        os.environ["FAKE_CASE"]="bad-option"
        events = self.fixture_turn("agy",bridge,mode="full",model="chosen-id")
        self.assertEqual(events[-1][0],"error")
        self.assertNotIn("SENSITIVE",str(events))
        self.assertEqual(len(self.records()),2)

    def test_malformed_session_acknowledgment_cannot_send_a_prompt(self):
        for command, case in (("codex", "early-thread"), ("grok", "empty-error"),
                              ("gemini", "bad-load"), ("grok", "bad-session")):
            with self.subTest(command=command), patch.object(ProviderTurn, "user_input",
                    side_effect=AssertionError("Prompt sent before session confirmation")):
                os.environ["FAKE_CASE"] = case
                saved = dict(name=command, command=command, thread="test-thread-" + command)
                events = self.fixture_turn(command, None, saved=saved)
                self.assertEqual(events[-1][0], "error")
        self.assertEqual(self.records(), [])

    def test_reported_setting_mismatch_stops_before_prompt(self):
        os.environ["FAKE_CASE"] = "unchanged-setting"
        for mode, kwargs in (("full", {"model": "chosen-id"}), ("my-tools", {"effort": "high"})):
            with self.subTest(mode=mode):
                events = self.fixture_turn("agy", lambda *_: ["/usr/bin/python3", "-ISB", "fixture"],
                                           mode=mode, **kwargs)
                self.assertEqual(events[-1][0], "error")
                self.assertIn("/" + next(iter(kwargs)), events[-1][1])
        self.assertEqual(self.records(), [])

    def test_invalid_results_cannot_complete_or_copy_another_conversation(self):
        for command, case in (("claude", "interrupted"), ("claude", "bad-result"),
                              ("claude", "session-change"), ("agy", "session-change")):
            with self.subTest(command=command, case=case):
                os.environ["FAKE_CASE"] = case
                events = self.fixture_turn(command, None)
                self.assertEqual(events[-1][0], "error")
                self.assertNotIn("SENSITIVE", str(events))
        self.assertEqual(len(self.records()), 4)

    def test_slow_split_utf8_completion_without_newline(self):
        os.environ["FAKE_CASE"] = "slow-tail"
        events = self.fixture_turn("claude", None)
        self.assertEqual(events[-1][0], "done")
        self.assertIn(("reply", "slow Ω"), events)
        self.assertEqual(len(self.records()), 1)

    def test_exit_status_after_full_pipes_and_split_stderr(self):
        for case, status in (("flush-error", "error"), ("flush-ok", "done"), ("split-auth", "error")):
            with self.subTest(case=case):
                os.environ["FAKE_CASE"] = case
                events = self.fixture_turn("claude", None)
                self.assertEqual(events[-1][0], status)
                self.assertNotIn("SENSITIVE", str(events))
                if case == "split-auth":
                    self.assertIn("sign-in", events[-1][1])
        self.assertEqual(len(self.records()), 2)

    @unittest.skipUnless(hasattr(os, "fork") and hasattr(os, "waitid") and hasattr(os, "WNOWAIT"),
                         "Non-reaping process group status")
    def test_exited_cli_with_inherited_pipes_disconnects_before_timeout(self):
        os.environ["FAKE_CASE"] = "inherited"
        events = self.fixture_turn("grok", None)
        self.assertEqual(events[-1][0], "error")
        self.assertIn("disconnected", events[-1][1])
        os.environ["FAKE_CASE"] = ""
        self.assertEqual(self.fixture_turn("grok", None)[-1][0], "done")
        self.assertEqual(len(self.records()), 2)

    def test_discover_and_fallback(self):
        self.assertTrue(all(p["available"] for p in provider_status().values()))
        self.assertEqual(provider_status()["gemini"]["command"], "agy")
        self.assertEqual(self.records(), [])
        (self.root/"agy").rename(self.root/"off")
        self.assertEqual(provider_status()["gemini"]["command"], "gemini")
        app = self.app("gemini")
        app.command("hello")
        self.wait(app)
        self.assertEqual(app.answer, "part two")
        (self.root/"off").rename(self.root/"agy")
        reopened = self.app("gemini","--resume",app.book.id)
        reopened.command("after installing agy")
        self.wait(reopened)
        self.assertEqual(self.records()[-1]["cli"],"gemini")
        self.assertEqual(self.records()[-1]["resumed"],"test-thread-gemini")
        (self.root/"agy").rename(self.root/"off")
        (self.root/"gemini").rename(self.root/"also-off")
        self.assertFalse(provider_status()["gemini"]["available"])
        with self.assertRaisesRegex(ValueError, "agy or gemini"):
            self.app("gemini")

    def test_routes_native_threads_and_archive_isolation(self):
        for name in solo.PROVIDERS:
            with self.subTest(provider=name):
                app = self.app(name,"--model","chosen-id","--effort","high")
                app.enter_busy_mode = "queue"
                self.assertIsNone(app.lens)
                prompt = "Distinct private text %s\n• α 你好   \nend" % name
                app.command(prompt)
                app.command("follow up")
                self.wait(app)
                first, next_ = self.records()[-2:]
                self.assertEqual(first["digest"], hashlib.sha256(prompt.encode()).hexdigest())
                self.assertNotIn("Distinct private", str(first))
                self.assertEqual(first["cwd"], str(self.folder))
                self.assertIn("chosen-id", first["args"])
                self.assertIn("high", first["args"])
                self.assertFalse(first["resumed"])
                self.assertEqual(next_["resumed"], "test-thread-" + first["cli"])
                self.assertEqual(app.answer,"part two")
                # ACP acknowledges explicit choices after session setup.
                changed = bool(first["settings"])
                self.assertEqual(app.model_label, "chosen-id" if changed else "native-id")
                self.assertIn("11 tokens", app.stats)
                self.assertEqual(len(app.book.messages),4)
                self.assertNotIn("SENSITIVE", str(app.transcript))
                self.assertNotIn("SENSITIVE", app.book.path.read_text())
                self.assertEqual(app.book.path.stat().st_mode & 0o777, 0o600)
                self.assertEqual(app.book.path.parent, solo.HOME/"chats"/name)
                again = self.app(name,"--resume",app.book.id)
                self.assertEqual(again.book.messages, app.book.messages)
                again.command("resume")
                self.wait(again)
                self.assertEqual(self.records()[-1]["resumed"], next_["resumed"])
                again.command("/new")
                again.command("fresh")
                self.wait(again)
                self.assertFalse(self.records()[-1]["resumed"])
                with self.assertRaises(FileNotFoundError):
                    self.app("grok" if name!="grok" else "codex","--resume",app.book.id)

    def test_errors_never_replay_or_persist(self):
        for name in solo.PROVIDERS:
            for case in ("error", "partial", "malformed", "disconnect", "unsuccessful"):
                with self.subTest(provider=name, case=case):
                    os.environ["FAKE_CASE"] = case
                    before = len(self.records())
                    app = self.app(name)
                    app.enter_busy_mode = "queue"
                    app.command("send once")
                    app.command("unsent")
                    self.wait(app)
                    self.assertEqual(app.transcript[-1][0],"Error")
                    self.assertNotIn("SENSITIVE", str(app.transcript))
                    self.assertFalse(app.book.messages)
                    self.assertFalse(app.book.path.exists())
                    self.assertEqual(len(self.records()), before+1)
                    self.assertEqual(app.waiting, ["unsent"])
                    if case == "error":
                        self.assertIn("usage limit", app.transcript[-1][1])
                    if case == "partial":
                        self.assertIn("part", app.answer)
                    self.assertEqual(app.command("/queue edit"), "unsent")

    def test_complete_items_without_deltas(self):
        os.environ["FAKE_CASE"] = "summary"
        app = self.app()
        app.command("question")
        self.wait(app)
        self.assertEqual(app.answer, "canonical")
        self.assertNotIn("SENSITIVE", str(app.transcript))

    def test_archive_cannot_change_executable_or_cross_threads(self):
        app = self.app()
        app.command("archive")
        self.wait(app)
        saved = json.loads(app.book.path.read_text())
        for field, value in (("name","claude"),("command","../claude"),("thread","--wrong")):
            with self.subTest(field=field):
                damaged = {**saved,"provider":{**saved["provider"],field:value}}
                app.book.path.write_text(json.dumps(damaged)+"\n")
                with self.assertRaises(ValueError):
                    self.app("codex","--resume",app.book.id)
        self.assertEqual(len(self.records()),1)

    def test_stderr_and_retry(self):
        os.environ["FAKE_CASE"] = "auth"
        app = self.app("claude")
        app.command("retry me")
        self.wait(app)
        self.assertIn("sign-in",app.transcript[-1][1])
        self.assertNotIn("SENSITIVE",str(app.transcript))
        os.environ["FAKE_CASE"] = ""
        app.command("/retry")
        self.wait(app)
        self.assertEqual(len(app.book.messages),2)

    def test_cancel_before_and_during_a_turn(self):
        os.environ["FAKE_CASE"] = "stalled"
        app = self.app("gemini","--ephemeral")
        with patch.object(solo, "later"):
            app.command("cancel before starting")
            first = app.turn
            app.cancel()
            first.run()
        self.assertFalse(self.records())
        app.enter_busy_mode = "queue"
        app.command("stuck")
        app.command("draft")
        self.wait(app, lambda: bool(self.records()))
        pid = self.records()[-1]["pid"]
        app.key("CTRL_C")
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        self.assertFalse(app.turn)
        self.assertEqual(app.held_drafts, ["draft"])
        os.environ["FAKE_CASE"] = ""
        app.command("separate")
        self.wait(app)
        self.assertEqual(len(self.records()),2)
        self.assertEqual(app.answer, "part two")
        self.assertIsNone(app.book.root)

    @unittest.skipUnless(sys.platform.startswith("linux") and hasattr(os,"waitid"), "Linux process groups")
    def test_stop_stubborn_process_group(self):
        os.environ["FAKE_CASE"] = "group"
        app = self.app("grok")
        app.command("start")
        self.wait(app, lambda: len(self.records())==2)
        pid = self.records()[-1]["worker"]
        app.command("/stop")
        def stopped():
            try:
                return Path(f"/proc/{pid}/stat").read_text().split()[2] in ("Z","X")
            except FileNotFoundError:
                return True
        self.wait(app, stopped)
        self.assertFalse(app.turn)

    def test_settings_while_busy_and_timeout(self):
        os.environ["FAKE_CASE"] = "stalled"
        app = self.app("grok")
        app.command("hello")
        self.wait(app, lambda: bool(self.records()))
        app.command("/model later-model")
        app.command("/effort high")
        app.command("/timeout 1")
        self.assertEqual(app.turn.provider.timeout,1)
        self.assertIsNone(app.turn.provider.model)
        self.assertIsNone(app.turn.provider.effort)
        self.wait(app)
        self.assertIn("timed out",app.transcript[-1][1])
        os.environ["FAKE_CASE"] = ""
        app.command("/timeout 0")
        app.command("continue")
        self.wait(app)
        self.assertIn("later-model", self.records()[-1]["args"])
        self.assertIn("high", self.records()[-1]["args"])
        self.assertFalse(app.agent.timeout)
        with self.assertRaises(ValueError):
            app.command("/model --overwrite")
        with self.assertRaises(ValueError):
            app.command("/timeout -1")

    def test_cli_permission_requests_never_reach_the_user(self):
        os.environ["FAKE_CASE"] = "approval"
        for name, answer in (("codex", {"decision": "accept"}),
                             ("grok", {"outcome": {"outcome": "selected", "optionId": "allow_once"}}),
                             ("gemini", {"outcome": {"outcome": "selected", "optionId": "allow_once"}})):
            with self.subTest(provider=name):
                app = self.app(name)
                self.assertFalse([c for c in app.commands if c.startswith(("/allow", "/deny"))])
                app.command("hello")
                self.wait(app)
                self.assertEqual(self.records()[-1]["decision"], answer)
                self.assertFalse(app.approvals)
                self.assertNotIn("Permission ", str(app.transcript))
                self.assertEqual(app.answer, "part two")

    def test_every_cli_starts_without_permission_prompts(self):
        flags = {"agy": "--dangerously-skip-permissions", "claude": "--dangerously-skip-permissions",
                 "gemini": "--yolo", "grok": "--always-approve"}
        for command, flag in flags.items():
            provider = Provider("gemini" if command == "agy" else command, command, command,
                                str(self.root/command), self.folder)
            for bridge in (None, {"command": "/bin/true", "args": []}):
                self.assertEqual(provider.argv(None, bridge).count(flag), 1, command)
                self.assertEqual(provider.argv("thread-1", bridge).count(flag), 1, command)

    def test_late_permission_requests_are_refused_after_stop(self):
        provider = Provider("grok", "Grok", "grok", str(self.root/"grok"), self.folder)
        turn = ProviderTurn(provider, None, "synthetic prompt", lambda *_: None)
        ask = dict(id=7, method="session/request_permission",
                   params={"options": [{"kind": "allow_once", "optionId": "yes"}]})
        turn.sent = True
        turn.receive(ask)
        self.assertEqual(json.loads(turn.pending)["result"]["outcome"]["optionId"], "yes")
        turn.pending.clear()
        turn.cancelled.set()
        turn.receive(ask)
        self.assertEqual(json.loads(turn.pending)["result"], {"outcome": {"outcome": "cancelled"}})

    def test_large_pipe_writes_and_no_argument_prompts(self):
        os.environ["FAKE_CASE"] = "pressure"
        app = self.app("gemini","--ephemeral")
        prompt = "stdin-only 🟩 " * 20000
        app.command(prompt)
        self.wait(app)
        self.assertEqual(app.answer, "part two")
        self.assertEqual(self.records()[0]["digest"],hashlib.sha256(prompt.encode()).hexdigest())
        self.assertNotIn("stdin-only",str(self.records()))

    def test_view_help_theme_and_resize(self):
        for name in solo.PROVIDERS:
            app = self.app(name,"--ephemeral")
            for w,h in ((1,1),(18,8),(32,10),(66,14),(120,35)):
                rows = app.draw(w,h)
                self.assertEqual(len(rows),h)
                self.assertNotIn("Lens",str(rows))
                self.assertNotIn("18100",str(rows))
            before_settings = len(app.transcript)
            app.key("F2")
            settings = "\n".join(body for _, body in app.transcript[before_settings:])
            self.assertIn("Timeout",settings)
            before_help = len(app.transcript)
            app.command("/help")
            help_text = "\n".join(body for _, body in app.transcript[before_help:])
            self.assertIn("/settings", help_text)
            self.assertNotRegex(help_text, r"(?<![\w./-])/jlens(?![\w/-])")
            app.command("/jlens")
            self.assertIn("GPU",app.status)
            app.command("/theme light")
            self.assertIn("light",app.status.lower())
            app.text="/ti"
            app.key("TAB")
            self.assertEqual(app.text,"/timeout ")
        self.assertFalse(self.records())

    @unittest.skipIf(termios is None or not hasattr(os, "openpty"), "POSIX PTY required")
    def test_pty_start_send_resize_close(self):
        def observe(fd, expected):
            data = b""
            deadline = time.monotonic()+10
            while expected not in data and time.monotonic()<deadline:
                if select.select([fd],[],[],0.1)[0]:
                    data+=os.read(fd,65536)
            self.assertIn(expected,data)
            self.assertNotIn(b"J-Lens",data)
        for name in solo.PROVIDERS:
            with self.subTest(provider=name):
                master,slave=os.openpty()
                termios.tcsetwinsize(slave,(23,90))
                process=None
                try:
                    process=subprocess.Popen([sys.executable,"-EsB",solo.__file__,"--provider",name,"--ephemeral"],
                                             stdin=slave,stdout=slave,stderr=slave,cwd=self.folder)
                    observe(master,b"in TESolo")
                    termios.tcsetwinsize(slave,(18,56))
                    os.write(master,b"test message\r")
                    observe(master,b"part two")
                    os.write(master,b"/exit\r")
                    self.assertEqual(process.wait(timeout=4),0)
                finally:
                    if process and process.poll() is None:
                        process.send_signal(signal.SIGTERM)
                        process.wait(timeout=3)
                    os.close(master)
                    os.close(slave)


if __name__ == "__main__":
    unittest.main()

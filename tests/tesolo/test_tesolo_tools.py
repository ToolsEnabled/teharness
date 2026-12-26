"""Executable toolset checks with a loopback model and disposable workspace."""
import contextlib
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

import tesolo_native as solo
import tesolo_chat as chat
import tesolo_mcp as mcp
import tesolo_tools as tools
import tesolo_harness_tools as host

_PEER=r"""
import json,os,sys,time
for line in sys.stdin:
    q=json.loads(line)
    if 'id' not in q:continue
    method=q['method']
    p=q.get('params',{})
    if method=='initialize':
        r={'capabilities':{'tools':{}}}
    elif method=='tools/list':
        if os.environ.get('TEST_ALTERNATE'):
            r={'tools':[dict(name=n,inputSchema={'type':'object'}) for n in ('workspace_read_file','code_hover')]}
        elif 'cursor' not in p:
            r={'tools':[dict(name='detail.'+str(i),inputSchema={'type':'object'}) for i in range(103)],'nextCursor':'end'}
        else:r={'tools':[dict(name='test.echo',inputSchema={'type':'object'})]}
    elif method=='tools/call':
        if os.environ.get('TEST_PID'):
            import signal
            signal.signal(signal.SIGTERM,signal.SIG_IGN)
            with open(os.environ['TEST_PID'],'w') as f:f.write(str(os.getpid()))
            time.sleep(3)
        if p.get('arguments',{}).get('wait'):time.sleep(30)
        r={'content':[dict(type='text',text=os.environ.get('TEST_MODE','ok')+' '+os.environ.get('FIXTURE_SECRET','private'))]}
    print(json.dumps(dict(jsonrpc='2.0',id=q['id'],result=r)),flush=True)
"""


class ToolTests(unittest.TestCase):
    def setUp(self):
        folder=self.enterContext(tempfile.TemporaryDirectory(dir="/tmp" if os.name=="posix" else None))
        self.temp=Path(folder)
        self.work=self.temp/'workspace with spaces'
        self.work.mkdir()
        self.enterContext(patch.dict(os.environ, XDG_DATA_HOME=str(self.temp/'data'),
            XDG_CONFIG_HOME=str(self.temp/'config'), XDG_STATE_HOME=str(self.temp/'state'),
            FIXTURE_SECRET='cannot-leak'))
        self.enterContext(patch.object(solo,"HOME",self.temp/'state/tesolo'))
        self.config=tools.config_root()
        self.config.mkdir(parents=True,mode=0o700)
        self.peer=self.temp/'peer.py'
        self.peer.write_text(_PEER)
        self.spec=dict(command=sys.executable,args=['-ISB',str(self.peer)],env={'TEST_MODE':'explicit-connector-value'})

    def register(self,mode,connector,**kw):
        data={"mcpServers":{connector:{**self.spec,**kw}}}
        file=self.config/(mode+".json")
        file.write_text(json.dumps(data))
        file.chmod(0o600)
        return file

    def box(self,mode="on"):
        box=tools.ToolBox(self.work,mode)
        self.addCleanup(box.close)
        box.wait()
        return box

    def app(self,*args):
        app=solo.App(solo.parser().parse_args(["--workspace",str(self.work),"--ephemeral",*args]))
        self.addCleanup(app.close_tools,True)
        return app

    def drain(self,app):
        end=time.monotonic()+12
        while app.turn and time.monotonic()<end:
            app.drain()
            time.sleep(.01)
        self.assertIsNone(app.turn,str(app.transcript)[-240:])

    def test_list_does_not_discover_or_touch_gpu(self):
        self.register("custom","extra")
        from io import StringIO
        out=StringIO()
        with patch.object(solo.Window,"current",side_effect=AssertionError), \
             patch.object(tools,"ToolBox",side_effect=AssertionError), \
             patch.object(sys,"argv",["tesolo","--tools-list","--json"]),contextlib.redirect_stdout(out):
            solo.main()
        self.assertEqual(json.loads(out.getvalue())["modes"],["off","minimal","on","full","custom"])

    def test_real_stream_tool_calls_disable_and_archive_boundary(self):
        requests=[]
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*_):pass
            def send(self,data):
                self.send_response(200)
                self.send_header("Content-Length",str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            def do_GET(self):self.send(b'{"data":[{"id":"test"}]}')
            def do_POST(self):
                if self.path=="/v1/auth/session":
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    self.send_error(404)
                    return
                req=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(req)
                if len(requests)<=2:
                    key="workspace_write_file" if len(requests)==1 else "workspace_read_file"
                    args={"path":"example.txt"}
                    if len(requests)==1:args["content"]="unique-workspace-content"
                    call={"index":0,"type":"function","id":"call"+str(len(requests)),
                          "function":{"name":key,"arguments":json.dumps(args)}}
                    choice={"delta":{"tool_calls":[call]},"finish_reason":"tool_calls"}
                else:choice={"delta":{"content":"Verified."},"finish_reason":"stop"}
                self.send(b'data: '+json.dumps({"choices":[choice]}).encode()+b'\n\ndata: [DONE]\n\n')
        server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever,args=(.02,),daemon=True).start()
        app=self.app("--endpoint","http://127.0.0.1:%d/v1"%server.server_port,"--model","test")
        app.command("First test")
        self.drain(app)
        visible={t["function"]["name"] for t in requests[0]["tools"]}
        self.assertTrue(set(tools.CORE)<visible)
        self.assertLessEqual(len(visible),16)
        self.assertTrue({"workspace_patch_file","computer_status"}<=visible)
        if len(app.workspace.targets)>tools.DEFAULT_MAX_DIRECT:
            self.assertTrue({tools.FIND,tools.CALL}<=visible)
        else:
            self.assertEqual(visible,set(app.workspace.targets))
        self.assertEqual(len(requests),3,str(app.transcript))
        self.assertEqual((self.work/"example.txt").read_text(),"unique-workspace-content")
        self.assertIn("unique-workspace-content",requests[2]["messages"][-1]["content"])
        self.assertNotIn("unique-workspace-content",str(app.book.messages))
        self.assertEqual(app.answer,"Verified.")
        box=app.workspace
        self.assertNotIn("unique-workspace-content",box.run("workspace_read_file",{"path":"../example.txt"}))
        app.command("/tools off")
        self.assertTrue(box.closed.is_set())
        self.assertIsNone(app.workspace)
        with self.assertRaises(mcp.Unavailable):box.call("workspace_write_file",{"path":"no","content":"x"})
        app.command("Second test")
        self.drain(app)
        self.assertNotIn("tools",requests[3])
        self.assertNotIn("ToolsEngine",requests[3]["messages"][0]["content"])
        self.assertFalse((self.work/"no").exists())

    def test_custom_is_additive_and_paginated_and_scoped(self):
        self.register("full","shared",include=["test.echo"])
        self.register("custom","second")
        base=self.box("full")
        extra=self.box("custom")
        self.assertTrue(set(base.targets)<set(extra.targets))
        self.assertEqual(len(extra.targets),len(base.targets)+104)
        self.assertIn("test_echo",base.targets)
        self.assertEqual(extra.run("second_test_echo",{}),"explicit-connector-value private")
        self.assertNotIn("cannot-leak",str(extra.functions()))
        self.assertNotIn("extra",self.box("on").targets)
        self.assertFalse(self.box("off").targets)
        self.assertIn("unavailable",extra.run("unknown",{}))
        self.assertIn("unavailable",extra.run("test_echo",[]))
        self.assertNotIn("explicit-connector-value",str(extra.tools))
        visible=[f["function"]["name"] for f in extra.model_functions()]
        self.assertNotIn("detail_102",visible)
        self.assertEqual(visible.count(tools.FIND),1)
        self.assertEqual(visible.count(tools.CALL),1)
        exact=json.loads(extra.run(tools.FIND,dict(query="detail_102")))
        self.assertEqual(exact["total"],1)
        self.assertEqual(exact["tools"][0]["inputSchema"],dict(type="object"))
        page=json.loads(extra.run(tools.FIND,dict(query="detail")))
        self.assertEqual(len(page["tools"]),5)
        self.assertEqual(page["nextOffset"],5)
        seen=set()
        offset=0
        while True:
            page=json.loads(extra.run(tools.FIND,dict(offset=offset)))
            self.assertTrue(page["tools"])
            self.assertNotIn("inputSchema",page["tools"][0])
            seen.update(row["name"] for row in page["tools"])
            if "nextOffset" not in page:break
            self.assertGreater(page["nextOffset"],offset)
            offset=page["nextOffset"]
        self.assertEqual(seen,set(extra.targets))
        for name in ("test_echo","second_test_echo"):
            self.assertEqual(extra.run(tools.CALL,dict(name=name,arguments={})),extra.run(name,{}))
        for name in (tools.CALL,tools.FIND,"missing"):
            self.assertIn("unavailable",extra.run(tools.CALL,dict(name=name,arguments={})))
        self.assertIn("unavailable",extra.run(tools.FIND,dict(offset=-1)))

    def test_discovery_preserves_large_custom_schemas_as_json(self):
        schema={"type":"object","description":"「quote」\\\"\n"*6000}
        row=dict(name="long_schema",description="Large custom input",inputSchema=schema)
        box=tools.ToolBox(self.work,"full",connectors={"addon":{"installed":[row]}})
        self.addCleanup(box.close)
        box.wait()
        query={"query":"long_schema"}
        parts=[]
        for _ in range(24):
            raw=box.run(tools.FIND,query)
            self.assertLessEqual(len(raw),tools.TEXT_LIMIT)
            item,=json.loads(raw)["tools"]
            self.assertEqual(item["schemaOffset"],len("".join(parts)))
            parts.append(item["schemaText"])
            if "nextSchemaOffset" not in item:
                break
            query["schemaOffset"]=item["nextSchemaOffset"]
        self.assertEqual(json.loads("".join(parts)),schema)
        for args in ({"schemaOffset":20},{"schemaOffset":True},{"query":"long_schema","schemaOffset":999999}):
            self.assertIn("unavailable",box.run(tools.FIND,args))

    def test_toolset_paths_and_registrations(self):
        outside=self.temp/"elsewhere.json"
        outside.write_text("{}")
        (self.config/"unsafe.json").symlink_to(outside)
        (self.work/"local.json").write_text("{}")
        self.register("permissive","extra").chmod(0o666)
        for invalid in ("../other","unsafe","local","permissive","unknown","on full"):
            with self.assertRaises(ValueError):tools.checked(invalid)
        self.register("broken","extra",command="./workspace-command")
        with self.assertRaises(ValueError):tools.specs("broken",self.work)
        self.register("full","shared")
        self.register("conflict","shared")
        with self.assertRaises(ValueError):tools.specs("conflict",self.work)

    def test_relative_xdg_directories_cannot_select_workspace_tools(self):
        self.register("full","extra")
        relative=os.path.relpath(self.config.parent.parent)
        with patch.dict(os.environ,HOME=str(self.temp),XDG_CONFIG_HOME=relative,XDG_DATA_HOME=relative,
                        XDG_STATE_HOME=relative):
            self.assertEqual(tools.config_root(),self.temp/".config/tesolo/toolsets")
            self.assertEqual(tools.data_root(),self.temp/".local/share/tesolo")
            self.assertEqual(tools.state_root(),self.temp/".local/state/tesolo")
            self.assertNotIn("extra",tools.specs("full",self.work))

    def test_custom_engine_is_additive_on_portable_core(self):
        self.register("custom","toolsengine",env=dict(TEST_ALTERNATE="1"))
        with patch.object(host,"node_path",return_value=None):
            base=self.box("full")
            extra=self.box("custom")
        self.assertEqual(set(extra.targets)-set(base.targets),{"toolsengine_workspace_read_file","code_hover"})
        self.assertLess(set(base.targets),set(extra.targets))
        self.assertEqual(extra.targets["workspace_read_file"],(None,"workspace_read_file"))
        self.assertEqual(extra.run("toolsengine_workspace_read_file",{}),"ok private")
        self.assertFalse(extra.catalog.rows["code_hover"]["annotations"]["readOnlyHint"])

    def test_interrupted_bridge_reaps_connector_quietly(self):
        signals=[signal.SIGINT,signal.SIGTERM,signal.SIGHUP]
        if hasattr(select,"poll"):signals.append(None)
        for sig in signals:
            marker=self.temp/(sig.name if sig else "disconnect")
            self.register("custom","extra",env=dict(TEST_PID=str(marker)))
            env=dict(HOME=str(self.temp),PATH="",XDG_CONFIG_HOME=str(self.config.parent.parent))
            with self.subTest(sig=sig), subprocess.Popen(tools.mcp_argv("custom",self.work),
                    stdin=-1,stdout=-1,stderr=-1,env=env,cwd=self.work) as proc:
                try:
                    proc.stdin.write(mcp.wire(dict(jsonrpc="2.0",id=1,method="tools/call",
                        params=dict(name="test_echo",arguments={}))))
                    proc.stdin.flush()
                    deadline=time.monotonic()+5
                    while proc.poll() is None and time.monotonic()<deadline:
                        if marker.exists() and marker.read_text():break
                        time.sleep(.01)
                    self.assertTrue(marker.exists())
                    pid=int(marker.read_text())
                    if sig:proc.send_signal(sig)
                    else:
                        proc.stdin.close()
                        proc.stdout.close()
                    proc.wait(timeout=2)
                    self.assertEqual(proc.stderr.read(),b"")
                    self.assertEqual(proc.returncode,128+sig if sig else 0)
                    with self.assertRaises(ProcessLookupError):os.kill(pid,0)
                finally:
                    if proc.poll() is None:proc.kill()

    def test_closed_output_pipe_is_a_quiet_disconnect(self):
        argv=tools.mcp_argv("on",self.work)
        for method in ("--tools-mcp","--tools-list"):
            cmd=[method if arg=="--tools-mcp" else arg for arg in argv]
            with self.subTest(method=method), subprocess.Popen(cmd,stdin=-1,stdout=-1,stderr=-1,
                    cwd=self.work,env=dict(HOME=str(self.temp),PATH="")) as proc:
                proc.stdout.close()
                if method=="--tools-mcp":
                    proc.stdin.write(mcp.wire(dict(jsonrpc="2.0",id=1,method="initialize")))
                proc.stdin.close()
                proc.wait(timeout=4)
                self.assertEqual(proc.stderr.read(),b"")
                self.assertEqual(proc.returncode,0)

    def test_cancel_stops_pending_rpc(self):
        box=tools.ToolBox(self.work,connectors={"test":self.spec})
        self.addCleanup(box.close)
        box.wait()
        output=[]
        t=threading.Thread(target=lambda:output.append(box.run("test_echo",{"wait":True})))
        t.start()
        time.sleep(.06)
        box.close()
        t.join(2)
        self.assertFalse(t.is_alive())
        self.assertIn("unavailable",str(output))
        self.assertIsNone(box.clients["test"].child)

    def test_cli_bridge_paginates_and_off_has_no_calls(self):
        self.register("custom","also")
        for mode in ("custom","off"):
            if mode=="custom":argv=tools.mcp_argv(mode,self.work)
            else:
                self.assertFalse(tools.mcp_argv(mode,self.work))
                argv=[sys.executable,"-EsB",solo.__file__,"--tools-mcp","--tools","off","--workspace",str(self.work)]
            peer=mcp.Client("client",dict(command=argv[0],args=argv[1:]),self.work)
            self.addCleanup(peer.close)
            names=peer.list()
            if mode=="off":
                self.assertEqual(names,{})
                with self.assertRaises(mcp.Unavailable):peer.call("test_echo",{})
            else:
                self.assertGreater(len(names),100)
                self.assertIn("detail_102",names)
                self.assertEqual(tools.as_text(peer.call("test_echo",{})),"explicit-connector-value private")
            peer.close()

    def test_tool_menu_describes_each_level_at_small_widths(self):
        self.register("extras","local")
        app=self.app()
        app.text="/tools "
        self.assertEqual(app.menu_items(),["/tools list","/tools off","/tools minimal","/tools on","/tools full","/tools extras"])
        for width,height in ((12,5),(31,10),(40,14),(60,20),(110,38)):
            rows=app.draw(width,height)
            self.assertEqual(len(rows),height)
            self.assertTrue(all(solo.cell_len(row.text)<=width for row in rows))
            if height>=10:self.assertIn("/tools",str(rows))
        app.command("/tools")
        self.assertIn("/tools extras",str(app.transcript))
        with self.assertRaises(ValueError):app.command("/tools missing")
        self.assertEqual(app.tool_mode,"on")
        self.assertIsNone(app.workspace)

    def test_browse_tools_with_search_resize_details_and_no_invocation(self):
        with patch.object(tools,"specs",return_value={}), patch.object(tools.ToolBox,"call") as invoke:
            app=self.app("--tools","full")
            app.insert("/tools list")
            app.key("ENTER")
            self.assertEqual(app.text,"/tools list ")
            app.workspace.wait()
            app.drain()
            self.assertGreater(len(app.menu_items()),80)
            self.assertNotIn("file_digest",str(app.transcript))
            app.insert("markdown")
            hits=app.menu_items()
            self.assertIn("/tools list markdown_tables",hits)
            app.key("DOWN")
            selected=hits[1]
            for w,h in ((98,31),(22,8),(12,4),(33,10),(77,21)):
                rows=app.draw(w,h)
                self.assertEqual(len(rows),h)
                self.assertTrue(all(solo.cell_len(row.text)<=w for row in rows))
                self.assertIn(selected,app.menu_mouse.values())
            app.key("TAB")
            self.assertEqual(app.text,selected)
            app.key("ENTER")
            self.assertEqual(app.text,"")
            speaker,details=app.transcript[-1]
            self.assertEqual(speaker,"Tools")
            self.assertIn(selected.split()[-1],details)
            self.assertIn("path (string, required)",details)
            app.insert("/tools list compare file")
            self.assertEqual(app.menu_items()[0],"/tools list file_compare")
            app.key("ESC")
            self.assertEqual(app.text,"")
            app.insert("/tools list zz_unknown")
            self.assertFalse(app.menu_items())
            app.key("ENTER")
            self.assertIn("No matches",app.status)
            app.key("ESC")
            app.command("/tools off")
            self.assertIsNone(app.tool_catalog)
            self.assertIsNone(app.tool_results)
            invoke.assert_not_called()

    def test_fleet6_supersedes_toolsengine_fleet_tools(self):
        row=lambda name:dict(name=name,description=name,inputSchema={"type":"object","properties":{}})
        specs={
            "toolsengine":{"installed":[row("fleet_contract_submit"),row("fleet_graph_submit"),row("host_read_file")]},
            "fleet6":{"extension":True,"installed":[row("fleet_contract_submit"),row("fleet_graph_submit"),row("host_read_file")]},
        }
        box=tools.ToolBox(self.work,"full",connectors=specs)
        self.addCleanup(box.close)
        box.wait()
        self.assertEqual(box.targets["fleet_contract_submit"],("fleet6","fleet_contract_submit"))
        self.assertEqual(box.targets["fleet_graph_submit"],("fleet6","fleet_graph_submit"))
        self.assertEqual(box.targets["host_read_file"],("toolsengine","host_read_file"))

    def test_standard_toolsengine_enables_browser_screen_and_config(self):
        fake_te = self.temp / "data/tesolo/toolkits/current/toolsengine/bin/toolsengine.js"
        fake_te.parent.mkdir(parents=True, exist_ok=True)
        fake_te.write_text("// stub\n")
        with patch.object(host, "node_path", return_value=Path("/usr/bin/node")):
            minimal = tools._standard(self.work, self.temp / "store", False)["toolsengine"]["args"]
            self.assertIn("--no-browser", minimal)
            self.assertNotIn("--enable", minimal)

            # Browser defaults OFF even in expanded mode until explicitly opted in.
            expanded_default = tools._standard(self.work, self.temp / "store", True)["toolsengine"]["args"]
            self.assertIn("--no-browser", expanded_default)
            self.assertIn("--enable", expanded_default)
            en_val = expanded_default[expanded_default.index("--enable") + 1]
            self.assertIn("screen", en_val.split(","))
            self.assertIn("sandbox", en_val.split(","))

            expanded = tools._standard(self.work, self.temp / "store", True, browser=True)["toolsengine"]["args"]
            self.assertNotIn("--no-browser", expanded)

            cfg_file = self.temp / "config/tesolo/toolsengine.json"
            cfg_file.write_text(json.dumps({
                "browser": "firefox-hidden",
                "screen_display": ":91",
            }))
            cfg_file.chmod(0o600)
            ff_args = tools._standard(self.work, self.temp / "store", True, browser=True)["toolsengine"]["args"]
            self.assertIn("--firefox-hidden", ff_args)
            self.assertIn("--screen-display", ff_args)
            self.assertEqual(ff_args[ff_args.index("--screen-display") + 1], ":91")

            # Display :0 must never be accepted for --screen-display.
            cfg_file.write_text(json.dumps({"browser": "cdp", "cdp_endpoint": "http://127.0.0.1:9222", "screen_display": ":0"}))
            cdp_args = tools._standard(self.work, self.temp / "store", True, browser=True)["toolsengine"]["args"]
            self.assertIn("--cdp-endpoint", cdp_args)
            self.assertEqual(cdp_args[cdp_args.index("--cdp-endpoint") + 1], "http://127.0.0.1:9222")
            self.assertNotIn("--screen-display", cdp_args)

    def test_tool_output_preserves_images_for_vision_and_describes_for_text_only(self):
        import base64, struct, zlib
        def chunk(tag, body):
            return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(body, zlib.crc32(tag)))
        png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
               + chunk(b"IDAT", zlib.compress(b"\x00\x11\x22\x33\x44\x55\x66\x00\x77\x88\x99\xaa\xbb\xcc"))
               + chunk(b"IEND", b""))
        b64 = base64.b64encode(png).decode("ascii")
        mcp_res = {"content": [{"type": "text", "text": "Captured."}, {"type": "image", "mimeType": "image/png", "data": b64}]}
        vis = tools.as_text(mcp_res, include_images=True)
        self.assertIsInstance(vis, str)
        self.assertEqual(vis.images, (("image/png", b64),))
        self.assertIn("Captured.", vis)
        txt = tools.as_text(mcp_res, include_images=False)
        self.assertEqual(getattr(txt, "images", ()), ())
        self.assertIn("2x2", txt)
        self.assertIn("text-only", txt)

        # ToolBox.run(vision=True) delivers view_image's image block; vision=False omits raw image data.
        (self.work / "pic.png").write_bytes(png)
        box = tools.ToolBox(self.work, "on", connectors={})
        self.addCleanup(box.close)
        box.wait()
        out_vis = box.run("view_image", {"path": "pic.png"}, vision=True)
        self.assertEqual(len(out_vis.images), 1)
        self.assertEqual(out_vis.images[0][0], "image/png")
        out_txt = box.run("view_image", {"path": "pic.png"}, vision=False)
        self.assertEqual(getattr(out_txt, "images", ()), ())
        self.assertIn("2x2", out_txt)

if __name__=="__main__":unittest.main()

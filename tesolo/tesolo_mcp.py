"""A scoped stdio MCP client for TESolo. No shell, network listener or process-wide configuration."""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import select
import signal
import subprocess
import threading
import time

VERSION="2025-06-18"
MAX_FRAME=16*1024*1024


class Unavailable(ValueError):
    """Do not surface subprocess output, environment, arguments or connector error data."""


def wire(obj):
    return json.dumps(obj,ensure_ascii=True,separators=(",",":"),allow_nan=False).encode("ascii")+b"\n"


def _running(p):
    # Keep the group ID reserved until any workers left behind have been signalled.
    if p.returncode is not None:return False
    if hasattr(os,"waitid") and hasattr(os,"WNOWAIT"):
        try:return os.waitid(os.P_PID,p.pid,os.WEXITED|os.WNOHANG|os.WNOWAIT) is None
        except ChildProcessError:pass
    return p.poll() is None


def _finish(children):
    """Close independent connector groups in parallel under one shutdown deadline."""
    children=[p for p in children if p is not None]
    if not children:return
    for p in children:
        try:p.stdin.close()
        except OSError:pass
    for sig,grace in ((None,.08),(signal.SIGTERM,.14),(signal.SIGKILL,0)):
        if sig is not None:
            for p in children:
                if p.returncode is not None:continue
                try:os.killpg(p.pid,sig)
                except ProcessLookupError:pass
        if grace:
            end=time.monotonic()+grace
            if hasattr(os,"waitid") and hasattr(os,"WNOWAIT"):
                while time.monotonic()<end and any(_running(p) for p in children):
                    time.sleep(.005)
            else:
                # Reaping the leader before the final signal could recycle its ID.
                time.sleep(grace)
    end=time.monotonic()+1
    for p in children:
        try:p.wait(timeout=max(0,end-time.monotonic()))
        except subprocess.TimeoutExpired:pass
        p.stdout.close()


def _number(raw):
    value=float(raw)
    if not math.isfinite(value):raise ValueError
    return value


def _decode(data):
    # Non-finite values cannot cross the outer JSON bridge. Reject them here
    # so one malformed connector cannot discard every other tool.
    return json.loads(data,parse_constant=_number,parse_float=_number)


def read_message(stream):
    line=stream.readline(MAX_FRAME+1)
    if not line:raise EOFError
    if len(line)>MAX_FRAME:raise Unavailable("Message too large.")
    if line.lower().startswith(b"content-length:"):
        length=int(line.split(b":",1)[1].strip())
        if length<1 or length>MAX_FRAME:raise Unavailable("Invalid message length.")
        for _ in range(32):
            if stream.readline(8192) in (b"\r\n",b"\n"):break
        else:raise Unavailable("Invalid message headers.")
        line=stream.read(length)
        if len(line)!=length:raise Unavailable("Truncated message.")
    return _decode(line)


class Client:
    """Serial requests per connector, with independent cancellation from the terminal."""
    def __init__(self,name,spec,workspace):
        self.name=name
        self.spec=spec
        self.root=Path(workspace).resolve(strict=True)
        self.lock=threading.RLock()
        self.life=threading.Lock()
        self.serial=0
        self.child=None
        self.buffer=bytearray()
        self.closed=threading.Event()
        self.cancel=None
        self.framed=spec.get("framing")=="headers"
        self.functions={}

    def start(self):
        with self.life:
            if self.closed.is_set():raise Unavailable("Toolset closed.")
            if self.child and _running(self.child):return
            if self.child is not None:
                _finish([self.child])
                self.child=None
                self.functions={}
            argv=[self.spec["command"],*self.spec.get("args",[])]
            # Pass only ordinary session settings. Explicit connector environment
            # settings remain local to the registration and never enter a prompt.
            env={k:v for k,v in os.environ.items() if k in {
                "HOME","USER","LOGNAME","LANG","LC_ALL","PATH","TMPDIR","XDG_CONFIG_HOME",
                "XDG_STATE_HOME","XDG_DATA_HOME","XDG_CACHE_HOME","XDG_RUNTIME_DIR","TZ","TERM"}}
            env.update(PYTHONDONTWRITEBYTECODE="1",PWD=str(self.root))
            env.update(self.spec.get("env",{}))
            self.buffer.clear()
            self.child=subprocess.Popen(argv,cwd=self.root,env=env,close_fds=True,
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                start_new_session=True,bufsize=0)
            for stream in (self.child.stdin,self.child.stdout):
                os.set_blocking(stream.fileno(),False)

    def _detach(self):
        with self.life:
            p,self.child=self.child,None
            self.functions={}
            return p

    def _stop(self):
        _finish([self._detach()])

    @staticmethod
    def close_all(clients):
        clients=tuple(clients)
        for client in clients:client.closed.set()
        _finish([client._detach() for client in clients])

    def close(self):
        self.close_all([self])

    def _wait(self,fd,writing,until):
        while not self.closed.is_set():
            if self.cancel is not None and self.cancel.is_set():
                raise Unavailable("Tool call cancelled.")
            left=until-time.monotonic()
            if left<=0:raise TimeoutError
            r,w,_=select.select([] if writing else [fd],[fd] if writing else [],[],min(left,.1))
            if self.closed.is_set():break
            if self.cancel is not None and self.cancel.is_set():
                raise Unavailable("Tool call cancelled.")
            if r or w:return
            proc=self.child
            if proc is None or not _running(proc):
                # A worker can inherit stdout and keep EOF from arriving.
                if not writing and select.select([fd],[],[],0)[0]:return
                raise EOFError
        raise Unavailable("Toolset closed.")

    def _send(self,obj,until):
        proc=self.child
        if proc is None:raise Unavailable("Connector closed.")
        data=wire(obj)
        if len(data)>MAX_FRAME:raise Unavailable("Tool request too large.")
        if self.framed:data=b"Content-Length: %d\r\n\r\n"%(len(data)-1)+data[:-1]
        fd=proc.stdin.fileno()
        pending=memoryview(data)
        while pending:
            self._wait(fd,True,until)
            with self.life:
                if proc is not self.child:raise EOFError
                try:n=os.write(fd,pending)
                except BlockingIOError:continue
            if not n:raise EOFError
            pending=pending[n:]

    def _read(self,until):
        while True:
            if self.buffer[:15].lower().startswith(b"content-length:"):
                offset=self.buffer.find(b"\r\n\r\n")
                width=4
                lf=self.buffer.find(b"\n\n")
                if lf>=0 and (offset<0 or lf<offset):
                    offset=lf
                    width=2
                if offset>=0:
                    if offset>65536:raise ValueError
                    n=int(self.buffer[:offset].split(b"\n",1)[0].split(b":",1)[1])
                    if not 0<n<=MAX_FRAME:raise ValueError
                    start=offset+width
                    if len(self.buffer)>=start+n:
                        data=bytes(self.buffer[start:start+n])
                        del self.buffer[:start+n]
                        return _decode(data)
                elif len(self.buffer)>65536:raise ValueError
            else:
                n=self.buffer.find(b"\n")
                if n>=MAX_FRAME or (n<0 and len(self.buffer)>=MAX_FRAME):
                    raise Unavailable("Tool result exceeded the message limit.")
                if n>=0:
                    data=bytes(self.buffer[:n]).strip()
                    del self.buffer[:n+1]
                    if not data:continue
                    return _decode(data)
            proc=self.child
            if proc is None:raise EOFError
            fd=proc.stdout.fileno()
            self._wait(fd,False,until)
            with self.life:
                if proc is not self.child:raise EOFError
                try:chunk=os.read(fd,65536)
                except BlockingIOError:continue
            if not chunk:raise EOFError
            self.buffer.extend(chunk)

    def _rpc(self,method,params,timeout=15):
        self.serial+=1
        until=time.monotonic()+timeout
        self._send(dict(jsonrpc="2.0",id=self.serial,method=method,params=params),until)
        while True:
            if time.monotonic()>=until:raise TimeoutError
            doc=self._read(until)
            if not isinstance(doc,dict):raise ValueError
            if "method" in doc:
                if "id" in doc:
                    reply=dict(jsonrpc="2.0",id=doc["id"])
                    if doc["method"]=="ping":
                        reply["result"]={}
                    elif doc["method"]=="roots/list":
                        reply["result"]=dict(roots=[dict(uri=self.root.as_uri(),name=self.root.name)])
                    else:
                        reply["error"]=dict(code=-32601,message="Unsupported request.")
                    self._send(reply,until)
                continue
            if doc.get("id")!=self.serial:continue
            if type(doc.get("id")) is not int or doc.get("error") is not None or not isinstance(doc.get("result"),dict):
                raise Unavailable(f"{self.name} rejected {method}.")
            return doc["result"]

    def list(self):
        with self.lock:
            if self.closed.is_set():raise Unavailable("Toolset closed.")
            proc=self.child
            if proc and self.functions and _running(proc):return self.functions
            try:
                self.start()
                self._rpc("initialize",dict(protocolVersion=VERSION,capabilities={"roots":{}},
                    clientInfo=dict(name="TESolo",version="1.0")),timeout=self.spec.get("startup",20))
                self._send(dict(jsonrpc="2.0",method="notifications/initialized"),time.monotonic()+4)
                tools={}
                params={}
                seen=set()
                while True:
                    page=self._rpc("tools/list",params)
                    if not isinstance(page.get("tools"),list):raise ValueError
                    for tool in page["tools"]:
                        name=tool["name"]
                        if not isinstance(name,str) or not name or len(name)>256:raise ValueError
                        if name in tools or len(tools)>=4096:raise ValueError
                        if not isinstance(tool.get("inputSchema"),dict):raise ValueError
                        tools[name]=tool
                    cursor=page.get("nextCursor")
                    if not cursor:break
                    if not isinstance(cursor,str) or cursor in seen or len(seen)>63:raise ValueError
                    seen.add(cursor)
                    params=dict(cursor=cursor)
                self.functions=tools
                return tools
            except (TypeError,ValueError,EOFError,OSError,KeyError,RecursionError) as e:
                self._stop()
                reason="timed out" if isinstance(e,TimeoutError) else "could not connect"
                raise Unavailable(f"{self.name} {reason}.") from None

    def call(self,name,args):
        with self.lock:
            if name not in self.list():raise Unavailable("This tool is unavailable.")
            try:
                return self._rpc("tools/call",dict(name=name,arguments=args),self.spec.get("timeout",120))
            except Unavailable:
                self._stop()
                if self.cancel is not None and self.cancel.is_set():
                    raise
                raise Unavailable(f"{self.name} call failed. Verify its result before trying again.") from None
            except (ValueError,TypeError,OSError,EOFError,RecursionError):
                self._stop()
                # Never repeat a call with an unknown outcome.
                raise Unavailable(f"{self.name} call failed. Verify its result before trying again.") from None

"""Standalone and Connect-backed multi-computer FRA access for TESolo."""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import shlex
import signal
import stat
import subprocess
import threading
import time

from tesolo_core_tools import Refused, guard_instruction_write
from tesolo_execution import _check_automated_browser, _check_instruction_write

_PAIR = r"pair-[0-9a-f]{32}"
_COMP_ID = r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}"
_LIMIT = 131072
_DIRECT_READ_LIMIT = 1048576
_PREFIX = "connected_computer_"


class _Refused(Exception):
    pass


def _config_path():
    home = os.environ.get("XDG_CONFIG_HOME", "")
    parent = Path(home) if home.startswith("/") else Path.home()/".config"
    return parent/"tesolo"/"fra.json"


def _validate_computer(row):
    if not isinstance(row, dict):
        return False
    allowed = {"id", "pairId", "name", "sshHost", "local", "os", "root", "user"}
    if row.keys() - allowed:
        return False
    cid = row.get("id") or row.get("pairId") or ""
    if not isinstance(cid, str) or not re.fullmatch(_COMP_ID, cid):
        return False
    name = row.get("name", "")
    if not isinstance(name, str) or not 0 < len(name) <= 160 or not name.isprintable() or "/" in name or "\\" in name:
        return False
    local = row.get("local", False)
    if type(local) is not bool:
        return False
    host = row.get("sshHost")
    if local:
        if host is not None and (not isinstance(host, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,126}", host)):
            return False
    else:
        if not isinstance(host, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,126}", host):
            return False
    os_name = row.get("os", "linux")
    if os_name not in ("linux", "windows", "macos"):
        return False
    root = row.get("root")
    if root is not None and (not isinstance(root, str) or "\0" in root or len(root) > 1024):
        return False
    user = row.get("user")
    if user is not None and (not isinstance(user, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", user)):
        return False
    return True


def _configuration():
    path = _config_path()
    parent = path.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o022:
        raise _Refused("Choose a private TESolo configuration directory.")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_nlink != 1 or info.st_size > 16384):
            raise _Refused("Use a private FRA configuration file with mode 0600.")
        data = json.loads(file.read(16385))
    allowed = {"sshHost", "brokerService", "brokerPort", "workspaceId", "selectedPairId", "allowedPairIds", "computers"}
    if not isinstance(data, dict) or data.keys() - allowed:
        raise _Refused("Check the FRA configuration fields.")
    has_computers = "computers" in data
    has_broker = any(k in data for k in ("sshHost", "brokerService", "brokerPort"))
    if not has_computers and not has_broker:
        raise _Refused("Configure computers or a Connect broker in fra.json.")
    if has_computers:
        comps = data["computers"]
        if not isinstance(comps, list) or not 1 <= len(comps) <= 64 or not all(_validate_computer(c) for c in comps):
            raise _Refused("Check the computers list in fra.json.")
        ids = [c.get("id") or c.get("pairId") for c in comps]
        if len(set(ids)) != len(ids):
            raise _Refused("Duplicate computer IDs in fra.json.")
    ws = data.get("workspaceId")
    if ws is not None and ws != "" and (not isinstance(ws, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", ws)):
        raise _Refused("Check the FRA workspaceId.")
    if has_broker:
        if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,126}", data.get("sshHost", ""))
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,100}[.]service", data.get("brokerService", ""))
                or type(data.get("brokerPort")) is not int or not 1 <= data["brokerPort"] <= 65535):
            raise _Refused("Check the FRA host and broker configuration.")
    if ("selectedPairId" in data and not re.fullmatch(_PAIR, data["selectedPairId"])
            or ("allowedPairIds" in data and (not isinstance(data["allowedPairIds"], list)
                or not all(re.fullmatch(_PAIR, p) for p in data["allowedPairIds"])
                or ("selectedPairId" in data and data["selectedPairId"] not in data["allowedPairIds"])))):
        raise _Refused("Check the FRA computer selection.")
    return data


# The capability stays inside the configured host. The fixed program receives
# only JSON on stdin. Never send a grant or unfiltered service output back.
_REMOTE = r"""
import http.client, json, os, re, shlex, stat, subprocess, sys

def refuse(reason):
    if reason not in ("broker_not_configured","invalid_inventory","response_bound","device_unavailable",
                      "device_workspace_not_attached","device_offline","device_paused","file_too_large",
                      "path_missing","path_denied","path_unreadable","path_symlink","not_a_file","not_a_folder",
                      "device_revoked","device_rate_limit","device_busy"):
        reason="device_unavailable"
    print(json.dumps({"ok":False,"error":reason}))
    raise SystemExit

def connect(a):
    unit = a["brokerService"]
    raw = subprocess.check_output(["/usr/bin/systemctl","--user","show","-p","Environment","--value",unit],
        stderr=subprocess.DEVNULL, timeout=3, text=True)
    cfg = dict(row.split("=",1) for row in shlex.split(raw) if row.startswith("TEHARNESS_CONNECT_"))
    port = a["brokerPort"]
    if cfg.get("TEHARNESS_CONNECT_BROKER_URL") != "http://127.0.0.1:"+str(port):
        refuse("broker_not_configured")
    ws = a.get("workspaceId") or ""
    if ws and cfg.get("TEHARNESS_CONNECT_WORKSPACE_ID") not in (None, ws):
        refuse("device_workspace_not_attached")
    if not ws and cfg.get("TEHARNESS_CONNECT_WORKSPACE_ID") is not None:
        refuse("device_workspace_not_attached")
    path = cfg.get("TEHARNESS_CONNECT_TOKEN_FILE","")
    if not os.path.isabs(path):
        refuse("broker_not_configured")
    fd = os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,"rb") as f:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077
                or st.st_nlink != 1 or st.st_size > 4096):
            refuse("broker_not_configured")
        token = f.read(4097).strip().decode("ascii")
    if not re.fullmatch(r"[!-~]{1,4096}",token):
        refuse("broker_not_configured")

    def call(op, **kw):
        req_body = dict(op=op, **kw)
        if ws:
            req_body["spaceId"] = ws
        body = json.dumps(req_body)
        conn = http.client.HTTPConnection("127.0.0.1",port,timeout=4 if op=="status" else 34)
        try:
            conn.request("POST","/v1/device/call",body,{"Authorization":"Bearer "+token,"Content-Type":"application/json"})
            response = conn.getresponse()
            data = response.read(1048577)
            if len(data)>1048576: refuse("response_bound")
            payload = json.loads(data)
            if response.status != 200 or payload.get("ok") is not True:
                refuse(payload.get("error","device_unavailable"))
            return payload["value"]
        finally:
            conn.close()

    rows = []
    seen = set()
    for row in call("status")["computers"]:
        key = row["pairId"]
        if not re.fullmatch("pair-[a-f0-9]{32}",key) or key in seen: refuse("invalid_inventory")
        seen.add(key)
        if "allowedPairIds" in a and key not in a["allowedPairIds"]: continue
        name,state = row["name"],row["state"]
        if (not isinstance(name,str) or not 0<len(name)<=160 or not name.isprintable() or "/" in name or "\\" in name
                or state not in ("connected","paused","offline")): refuse("invalid_inventory")
        if len(rows)>=128: refuse("response_bound")
        rows.append(dict(pairId=key, name=name, state=state, folderShared=isinstance(row.get("folder"),str) and bool(row["folder"].strip()),
                         allowWorkers=row.get("allowWorkers") is True, workAllowed=row.get("workAllowed") is True))
    if a["op"]=="status": return {"computers":rows}
    if a["op"] not in ("list","read"): refuse("device_unavailable")
    peer = next((r for r in rows if r["pairId"]==a["pairId"]),None)
    if not peer or a.get("selectedPairId",a["pairId"])!=a["pairId"]: refuse("device_workspace_not_attached")
    if peer["state"]!="connected": refuse("device_"+peer["state"])
    if not peer["folderShared"]: refuse("device_unavailable")
    params = {"path":a["path"]}
    if a["op"]=="read": params["maxBytes"]=a["maxBytes"]
    data = call(a["op"],pairId=peer["pairId"],params=params)
    if data.get("path") != params["path"]: refuse("device_unavailable")
    if a["op"]=="read":
        return dict(computer=peer, size=data["size"], sha256=data["sha256"], base64=data["base64"])
    if not isinstance(data.get("entries"),list) or not isinstance(data.get("truncated"),bool):
        refuse("device_unavailable")
    return dict(computer=peer, truncated=data["truncated"],
                entries=[{k:item.get(k) for k in ("name","type","size","modifiedMs")} for item in data["entries"]])

try:
    result = connect(json.load(sys.stdin))
    print(json.dumps({"ok":True,"value":result},ensure_ascii=True))
except Exception:
    refuse("device_unavailable")
"""

_DIRECT_REMOTE = r"""
import base64, hashlib, json, os, pathlib, re, stat, subprocess, sys, time

PROTECTED = {"agents.md", "global.md"}

def check_protected(p):
    cleaned = str(p).rstrip("/\\")
    if not cleaned:
        return
    name = re.split(r"[/\\]", cleaned)[-1].casefold()
    if name in PROTECTED:
        raise ValueError(f"{name} is owner-managed and cannot be written.")

def fail(msg):
    print(json.dumps({"ok": False, "error": str(msg)[:400]}, ensure_ascii=True))
    raise SystemExit

try:
    req = json.load(sys.stdin)
    op = req["op"]
    if op == "ping":
        print(json.dumps({"ok": True, "value": {"alive": True, "home": str(pathlib.Path.home())}}, ensure_ascii=True))
        raise SystemExit
    root = pathlib.Path(os.path.expanduser(req.get("root") or "~")).resolve()
    def resolve_path(raw):
        if not raw or raw == ".":
            return root
        p = pathlib.Path(os.path.expanduser(raw))
        return p if p.is_absolute() else (root / p)
    if op == "list":
        target = resolve_path(req.get("path", ""))
        if not target.is_dir():
            fail("not_a_folder")
        entries = []
        names = sorted(os.listdir(target))
        for name in names[:1000]:
            child = target / name
            try:
                st = child.lstat()
            except OSError:
                continue
            kind = "folder" if stat.S_ISDIR(st.st_mode) else ("file" if stat.S_ISREG(st.st_mode) else "link")
            entries.append({"name": name, "type": kind, "size": st.st_size if kind == "file" else None,
                            "modifiedMs": int(st.st_mtime * 1000)})
        print(json.dumps({"ok": True, "value": {"path": str(target), "entries": entries, "truncated": len(names) > 1000}}, ensure_ascii=True))
    elif op == "read":
        target = resolve_path(req.get("path", ""))
        if not target.is_file():
            fail("not_a_file")
        limit = int(req.get("maxBytes", 1048576))
        st = target.stat()
        if st.st_size > limit:
            fail("file_too_large")
        data = target.read_bytes()
        print(json.dumps({"ok": True, "value": {
            "path": str(target), "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "base64": base64.b64encode(data).decode("ascii"),
        }}, ensure_ascii=True))
    elif op == "write":
        raw_p = req.get("path", "")
        check_protected(raw_p)
        target = resolve_path(raw_p)
        check_protected(target.name)
        check_protected(target.resolve().name)
        target.parent.mkdir(parents=True, exist_ok=True)
        data = req["content"].encode("utf-8")
        if len(data) > 1048576:
            fail("file_too_large")
        tmp = target.parent / (f".tesolo-fra-{os.getpid()}-{time.time_ns()}.tmp")
        try:
            tmp.write_bytes(data)
            os.replace(tmp, target)
        finally:
            try:
                tmp.unlink()
            except OSError:
                pass
        print(json.dumps({"ok": True, "value": {
            "path": str(target), "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
        }}, ensure_ascii=True))
    elif op == "exec":
        argv = req["argv"]
        cwd = resolve_path(req.get("cwd", ""))
        timeout = (req.get("timeoutMs") or 30000) / 1000.0
        start = time.monotonic()
        proc = subprocess.run(argv, cwd=str(cwd), stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              timeout=timeout if timeout > 0 else None)
        out = proc.stdout or b""
        truncated = len(out) > 65536
        if truncated:
            out = out[:32768] + b"\n[output omitted]\n" + out[-32768:]
        print(json.dumps({"ok": True, "value": {
            "exitCode": proc.returncode, "output": out.decode("utf-8", "replace"),
            "truncated": truncated, "durationMs": round((time.monotonic() - start) * 1000),
        }}, ensure_ascii=True))
    else:
        fail("device_unavailable")
except Exception as exc:
    fail(str(exc))
"""

_ERRORS = {
    "device_unavailable":"FRA is unavailable. Check the connection to the remote computer.",
    "device_offline":"That computer is offline.",
    "device_paused":"That computer is paused.",
    "device_workspace_not_attached":"That computer is not attached to this workspace.",
    "broker_not_configured":"Check the Connect service and its private configuration.",
    "invalid_inventory":"Connect returned an invalid computer list.",
    "response_bound":"The remote computer returned too much data. Choose a smaller folder.",
    "device_revoked":"This computer is no longer paired.",
    "device_rate_limit":"Connect is busy. Wait before trying again.",
    "device_busy":"This computer is busy. Try again shortly.",
    "file_too_large":"The file is larger than maxBytes.",
    "path_missing":"That path does not exist.",
    "path_denied":"Choose an accessible path.",
    "path_symlink":"Choose a regular file or folder, without symbolic links.",
    "path_unreadable":"The computer could not read that path.",
    "not_a_file":"Choose a regular file.",
    "not_a_folder":"Choose a directory.",
}


def _exchange(proc, data, closed, timeout):
    deadline = time.monotonic()+timeout
    output = bytearray()
    with selectors.DefaultSelector() as poll:
        for pipe, mode in ((proc.stdin,selectors.EVENT_WRITE),(proc.stdout,selectors.EVENT_READ)):
            os.set_blocking(pipe.fileno(),False)
            poll.register(pipe,mode)
        while poll.get_map() or proc.poll() is None:
            if closed is not None and closed.is_set():
                raise _Refused("FRA was closed.")
            if time.monotonic()>=deadline:
                raise _Refused("The computer connection timed out.")
            for key, _ in poll.select(.10):
                if key.fileobj is proc.stdin:
                    count=os.write(key.fd,data)
                    data=data[count:]
                    if not data:
                        poll.unregister(proc.stdin)
                        proc.stdin.close()
                else:
                    part=os.read(key.fd,65536)
                    if not part:
                        poll.unregister(proc.stdout)
                    elif len(output)+len(part)>1048576:
                        raise _Refused(_ERRORS["response_bound"])
                    else:
                        output.extend(part)
    return output


def _request(config, op, closed=None, **fields):
    args = ["/usr/bin/ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
            "-oUpdateHostKeys=no", "-oConnectTimeout=4", "-oControlMaster=no", "-oControlPath=none",
            "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oForwardX11=no", "-oPermitLocalCommand=no",
            "-oCanonicalizeHostname=no", "-oProxyJump=none", "-oProxyCommand=none", "--", config["sshHost"],
            "/usr/bin/python3 -ISB -c " + shlex.quote(_REMOTE)]
    data = json.dumps({k:v for k,v in config.items() if k!="sshHost"} | {"op":op} | fields).encode()
    env = {k:os.environ[k] for k in ("HOME","SSH_AUTH_SOCK") if k in os.environ}
    env.update(PATH="/usr/bin:/bin", LC_ALL="C")
    if closed is not None and closed.is_set():
        raise _Refused("FRA was closed.")
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          cwd="/", env=env, start_new_session=True) as proc:
        try:
            out = _exchange(proc, data, closed, 10 if op=="status" else 46)
        finally:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        if proc.returncode != 0:
            raise _Refused(_ERRORS["device_unavailable"])
    message = json.loads(out)
    if not isinstance(message,dict) or message.get("ok") is not True:
        error = message.get("error") if isinstance(message,dict) else None
        raise _Refused(_ERRORS.get(error, _ERRORS["device_unavailable"]) if isinstance(error,str)
                       else _ERRORS["device_unavailable"])
    return message["value"]


def _label(value, length):
    if not isinstance(value, str) or not value or len(value)>length or not value.isprintable():
        raise _Refused(_ERRORS["invalid_inventory"])
    return value


def _peer(raw, config):
    key = raw["pairId"]
    state = raw["state"]
    if (not re.fullmatch(_PAIR,key) or state not in {"connected","offline","paused"}
            or "allowedPairIds" in config and key not in config["allowedPairIds"]):
        raise _Refused(_ERRORS["invalid_inventory"])
    name = _label(raw["name"],160)
    if "/" in name or "\\" in name:
        raise _Refused(_ERRORS["invalid_inventory"])
    return dict(pairId=key, name=name, state=state, connected=state=="connected",
        folderShared=raw.get("folderShared") is True, allowWorkers=raw.get("allowWorkers") is True,
        workAllowed=raw.get("workAllowed") is True, selected=key==config.get("selectedPairId"))


def _ssh_base_args(host, connect_timeout=4):
    return ["/usr/bin/ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
            "-oUpdateHostKeys=no", f"-oConnectTimeout={connect_timeout}", "-oControlMaster=no", "-oControlPath=none",
            "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oForwardX11=no", "-oPermitLocalCommand=no",
            "-oCanonicalizeHostname=no", "-oProxyJump=none", "-oProxyCommand=none", "--", host]


def _ssh_env():
    env = {k:os.environ[k] for k in ("HOME","SSH_AUTH_SOCK") if k in os.environ}
    env.update(PATH="/usr/bin:/bin", LC_ALL="C")
    return env


def _direct_local_call(entry, op, fields):
    root = Path(os.path.expanduser(entry.get("root") or "~")).resolve()
    def resolve_path(raw):
        if not raw or raw == ".":
            return root
        p = Path(os.path.expanduser(raw))
        return p if p.is_absolute() else (root / p)
    if op == "ping":
        return dict(alive=True, home=str(Path.home()))
    if op == "list":
        target = resolve_path(fields.get("path", ""))
        if not target.is_dir():
            raise _Refused(_ERRORS["not_a_folder"])
        names = sorted(os.listdir(target))
        entries = []
        for name in names[:1000]:
            child = target / name
            try:
                st = child.lstat()
            except OSError:
                continue
            kind = "folder" if stat.S_ISDIR(st.st_mode) else ("file" if stat.S_ISREG(st.st_mode) else "link")
            entries.append(dict(name=name, type=kind, size=st.st_size if kind == "file" else None,
                                modifiedMs=int(st.st_mtime * 1000)))
        return dict(path=str(target), entries=entries, truncated=len(names) > 1000)
    if op == "read":
        target = resolve_path(fields.get("path", ""))
        if not target.is_file():
            raise _Refused(_ERRORS["not_a_file"])
        limit = int(fields.get("maxBytes", _DIRECT_READ_LIMIT))
        if target.stat().st_size > limit:
            raise _Refused(_ERRORS["file_too_large"])
        data = target.read_bytes()
        return dict(path=str(target), size=len(data), sha256=hashlib.sha256(data).hexdigest(),
                    base64=base64.b64encode(data).decode("ascii"))
    if op == "write":
        raw_p = fields.get("path", "")
        guard_instruction_write(raw_p)
        target = resolve_path(raw_p)
        guard_instruction_write(target.name)
        guard_instruction_write(target.resolve().name)
        target.parent.mkdir(parents=True, exist_ok=True)
        data = fields["content"].encode("utf-8")
        if len(data) > _DIRECT_READ_LIMIT:
            raise _Refused(_ERRORS["file_too_large"])
        tmp = target.parent / f".tesolo-fra-{os.getpid()}-{time.time_ns()}.tmp"
        try:
            tmp.write_bytes(data)
            os.replace(tmp, target)
        finally:
            tmp.unlink(missing_ok=True)
        return dict(path=str(target), bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    if op == "exec":
        argv = fields["argv"]
        cwd = resolve_path(fields.get("cwd", ""))
        timeout = (fields.get("timeoutMs") or 30000) / 1000.0
        start = time.monotonic()
        proc = subprocess.run(argv, cwd=str(cwd), stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              timeout=timeout if timeout > 0 else None)
        out = proc.stdout or b""
        truncated = len(out) > 65536
        if truncated:
            out = out[:32768] + b"\n[output omitted]\n" + out[-32768:]
        return dict(exitCode=proc.returncode, output=out.decode("utf-8", "replace"),
                    truncated=truncated, durationMs=round((time.monotonic() - start) * 1000))
    raise _Refused(_ERRORS["device_unavailable"])


def _direct_windows_ssh(entry, op, fields, closed=None):
    host = entry["sshHost"]
    if op == "ping":
        args = [*_ssh_base_args(host, connect_timeout=3), "echo ok"]
        with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              cwd="/", env=_ssh_env(), start_new_session=True) as proc:
            try:
                out = proc.communicate(timeout=4)[0]
            except subprocess.TimeoutExpired:
                try: os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError: pass
                raise _Refused(_ERRORS["device_offline"])
            if proc.returncode != 0 or b"ok" not in (out or b"").lower():
                raise _Refused(_ERRORS["device_offline"])
            return dict(alive=True)
    if op == "exec":
        argv = fields["argv"]
        cwd = fields.get("cwd") or entry.get("root") or ""
        timeout = max(5, int((fields.get("timeoutMs") or 30000) / 1000) + 5)
        cmd_line = subprocess.list2cmdline(argv)
        if cwd:
            ps_cmd = f"Set-Location -LiteralPath {json.dumps(cwd)}; & {cmd_line}"
        else:
            ps_cmd = f"& {cmd_line}"
        encoded = base64.b64encode(ps_cmd.encode("utf-16-le")).decode("ascii")
        args = [*_ssh_base_args(host, connect_timeout=4), "powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]
        start = time.monotonic()
        with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              cwd="/", env=_ssh_env(), start_new_session=True) as proc:
            try:
                out = proc.communicate(timeout=timeout)[0] or b""
            except subprocess.TimeoutExpired:
                try: os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError: pass
                raise _Refused("The remote Windows command timed out.")
            truncated = len(out) > 65536
            if truncated:
                out = out[:32768] + b"\n[output omitted]\n" + out[-32768:]
            return dict(exitCode=proc.returncode, output=out.decode("utf-8", "replace"),
                        truncated=truncated, durationMs=round((time.monotonic() - start) * 1000))
    if op == "list":
        target = fields.get("path") or entry.get("root") or "$HOME"
        ps = (f"$p={json.dumps(target)}; if($p -eq '$HOME'){{$p=$HOME}}; "
              "$items = Get-ChildItem -LiteralPath $p -Force | Select-Object -First 1000 | ForEach-Object { "
              "[pscustomobject]@{name=$_.Name; type=$(if($_.PSIsContainer){'folder'}else{'file'}); "
              "size=$(if($_.PSIsContainer){$null}else{[int64]$_.Length}); "
              "modifiedMs=[int64]([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeMilliseconds()} }; "
              "@{path=(Resolve-Path -LiteralPath $p).Path; entries=@($items); truncated=$false} | ConvertTo-Json -Compress -Depth 4")
    elif op == "read":
        target = fields["path"]
        limit = int(fields.get("maxBytes", _DIRECT_READ_LIMIT))
        ps = (f"$p={json.dumps(target)}; $f=Get-Item -LiteralPath $p; "
              f"if($f.Length -gt {limit}){{throw 'file_too_large'}}; "
              "$b=[IO.File]::ReadAllBytes($f.FullName); "
              "$h=([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b))-replace'-','').ToLower(); "
              "@{path=$f.FullName; size=$b.Length; sha256=$h; base64=[Convert]::ToBase64String($b)} | ConvertTo-Json -Compress")
    elif op == "write":
        target = fields["path"]
        guard_instruction_write(target)
        b64 = base64.b64encode(fields["content"].encode("utf-8")).decode("ascii")
        ps = (f"$p={json.dumps(target)}; $b=[Convert]::FromBase64String({json.dumps(b64)}); "
              "[IO.File]::WriteAllBytes($p, $b); "
              "$h=([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b))-replace'-','').ToLower(); "
              "@{path=$p; bytes=$b.Length; sha256=$h} | ConvertTo-Json -Compress")
    else:
        raise _Refused(_ERRORS["device_unavailable"])
    encoded = base64.b64encode(ps.encode("utf-16-le")).decode("ascii")
    args = [*_ssh_base_args(host, connect_timeout=4), "powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          cwd="/", env=_ssh_env(), start_new_session=True) as proc:
        try:
            out = proc.communicate(timeout=20)[0] or b""
        except subprocess.TimeoutExpired:
            try: os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError: pass
            raise _Refused("The remote computer timed out.")
        if proc.returncode != 0:
            raise _Refused(_ERRORS["device_unavailable"])
    return json.loads(out.decode("utf-8", "replace"))


def _direct_request(entry, op, closed=None, **fields):
    if entry.get("local"):
        return _direct_local_call(entry, op, fields)
    if entry.get("os") == "windows":
        return _direct_windows_ssh(entry, op, fields, closed)
    host = entry["sshHost"]
    args = [*_ssh_base_args(host, connect_timeout=3 if op == "ping" else 4),
            "/usr/bin/python3 -ISB -c " + shlex.quote(_DIRECT_REMOTE)]
    payload = dict(op=op, root=entry.get("root") or "", **fields)
    data = json.dumps(payload).encode("utf-8")
    if closed is not None and closed.is_set():
        raise _Refused("FRA was closed.")
    timeout = 5 if op == "ping" else max(15, int((fields.get("timeoutMs") or 30000) / 1000) + 10)
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          cwd="/", env=_ssh_env(), start_new_session=True) as proc:
        try:
            out = _exchange(proc, data, closed, timeout)
        finally:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        if proc.returncode != 0:
            raise _Refused(_ERRORS["device_offline"] if op == "ping" else _ERRORS["device_unavailable"])
    message = json.loads(out)
    if not isinstance(message, dict) or message.get("ok") is not True:
        error = message.get("error") if isinstance(message, dict) else None
        raise _Refused(_ERRORS.get(error, error) if isinstance(error, str) and error else _ERRORS["device_unavailable"])
    return message["value"]


def _direct_inventory(config, closed=None):
    entries = config["computers"]
    def probe(entry):
        cid = entry.get("id") or entry.get("pairId")
        if entry.get("local"):
            state = "connected"
        else:
            try:
                _direct_request(entry, "ping", closed)
                state = "connected"
            except (_Refused, OSError, ValueError, subprocess.SubprocessError):
                state = "offline"
        return dict(
            id=cid, pairId=cid, name=entry["name"], state=state,
            connected=state == "connected", local=bool(entry.get("local")),
            os=entry.get("os", "linux"), folderShared=True,
            allowWorkers=True, workAllowed=True, selected=False,
        )
    if len(entries) <= 1:
        computers = [probe(e) for e in entries]
    else:
        with ThreadPoolExecutor(max_workers=min(8, len(entries))) as pool:
            computers = list(pool.map(probe, entries))
    return dict(ok=True, configured=True, mode="standalone", workspaceId=None,
                computers=computers, selectedPairId=None,
                scope="Unworkspaced multi-computer FRA access (active with /sandbox off).")


def _inventory(config, closed=None):
    if "computers" in config:
        return _direct_inventory(config, closed)
    result = _request(config, "status", closed)
    computers = []
    seen = set()
    selection = config.get("selectedPairId")
    for raw in result["computers"]:
        key = raw["pairId"]
        if (not re.fullmatch(_PAIR,key) or key in seen
                or raw["state"] not in {"connected","paused","offline"}):
            raise _Refused(_ERRORS["invalid_inventory"])
        if "allowedPairIds" in config and key not in config["allowedPairIds"]:
            continue
        seen.add(key)
        computers.append(_peer(raw,config))
    return dict(ok=True,configured=True,workspaceId=config.get("workspaceId"),computers=computers,selectedPairId=selection,
                scope="Remote pairing only. Worker flags do not govern TESolo local commands.")


def status():
    config = {}
    try:
        config = _configuration()
        return _inventory(config)
    except _Refused as exc:
        reason = str(exc)
    except (OSError,TypeError,KeyError,ValueError,RecursionError,subprocess.SubprocessError):
        reason = _ERRORS["device_unavailable"] if config else "FRA needs a private configuration in ~/.config/tesolo/fra.json."
    return dict(ok=False,configured=bool(config),error=reason,workspaceId=config.get("workspaceId"),
                selectedPairId=config.get("selectedPairId"),computers=[])


def _row(op,desc,props,required,*,readonly=True):
    return dict(name=_PREFIX+op, description=desc, annotations=dict(readOnlyHint=readonly,
        destructiveHint=not readonly, idempotentHint=readonly, openWorldHint=True), inputSchema=dict(
            type="object", properties=props, required=required, additionalProperties=False))


def _tools(fixed, *, standalone=False):
    if standalone:
        target = {"computer": dict(type="string", minLength=1, maxLength=160,
                                   description="Computer id or name from connected_computer_status."),
                  "pairId": dict(type="string", minLength=1, maxLength=160,
                                 description="Alias for computer id.")}
        path_prop = dict(type="string", maxLength=2048, description="Absolute, ~/ or relative path on that computer.")
        offset_prop = dict(type="integer", minimum=0, maximum=1048576, default=0)
        return [
            _row("status", "Check status of all configured FRA computers (local and remote).", target, [], readonly=True),
            _row("list", "List files in a directory on any configured computer.",
                 dict(target, path=path_prop, offset=offset_prop), [], readonly=True),
            _row("read", "Read a UTF-8 or binary file on any configured computer (up to 1 MiB, paged).",
                 dict(target, path=path_prop, offset=offset_prop,
                      maxBytes=dict(type="integer", minimum=1, maximum=_DIRECT_READ_LIMIT, default=_DIRECT_READ_LIMIT)),
                 ["path"], readonly=True),
            _row("write", "Write a UTF-8 file on any configured computer. Owner-managed AGENTS.md and GLOBAL.md are blocked.",
                 dict(target, path=path_prop, content=dict(type="string", maxLength=_DIRECT_READ_LIMIT)),
                 ["path", "content"], readonly=False),
            _row("exec", "Run a program on any configured computer using argv (or command). Blocked for AGENTS.md/GLOBAL.md writes and automated Firefox.",
                 dict(target,
                      argv=dict(type="array", items=dict(type="string"), minItems=1),
                      command=dict(type="string", minLength=1, maxLength=16384),
                      cwd=path_prop,
                      timeoutMs=dict(type="integer", minimum=0, maximum=600000, default=30000)),
                 [], readonly=False),
        ]
    pair = {"pairId":dict(type="string",pattern="^"+_PAIR+"$",description="Exact ID from connected_computer_status.")}
    fields = dict(pair,path=dict(type="string",maxLength=1024,description="Relative to the computer’s shared folder."),
        offset=dict(type="integer",minimum=0,maximum=174764,default=0))
    required=[] if fixed else ["pairId"]
    return [
        _row("status","Remote Connect pairings only. Worker flags describe remote scheduling, never local shell or file access.",pair,[]),
        _row("list","List a connected computer’s shared folder. Omit path for its root. Continue with nextOffset.",
             fields,required),
        _row("read","Read a UTF-8 or binary file up to 128 KiB. Continue with nextOffset in the same encoding.",
            dict(fields,maxBytes=dict(type="integer",minimum=1,maximum=_LIMIT,default=_LIMIT)),required+["path"]),
    ]


_PRIVATE = frozenset((".ssh .gnupg .gpg .aws .azure .docker .kube .pki .mozilla .thunderbird "
    ".password-store .netrc .npmrc .pypirc .git-credentials .pgpass .htpasswd .git "
    "id_rsa id_ed25519 id_ecdsa credentials.json secrets.json .env identity.json device.json vault.json").split())


def _part(part):
    return (isinstance(part,str) and part and part not in (".","..") and part.isprintable()
            and not part.endswith((" ",".")) and not any(c in part for c in '/\\:*?"<>|')
            and not re.match(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)",part,re.I)
            and part.casefold() not in _PRIVATE and not part.casefold().startswith(".env."))


def _path(path, listing):
    if listing and path in ("","."):
        return ""
    if (not isinstance(path,str) or len(path.encode())>1024
            or not all(_part(p) for p in path.split("/"))):
        raise _Refused("Use a relative path in the shared folder. Private files and parent paths are excluded.")
    return path


def _encode(value):
    return json.dumps(value,ensure_ascii=False,separators=(",",":"),allow_nan=False)


def _page(result,field,all_items,offset):
    if offset > len(all_items):
        raise _Refused("Offset is past the end. Start from offset 0.")
    end=min(len(all_items),offset+(200 if field=="entries" else 20000))
    while True:
        page=dict(result,offset=offset,nextOffset=end if end<len(all_items) else None)
        page[field]=all_items[offset:end]
        if len(_encode(page))<=23000:
            return page
        if end-offset<=1:
            raise _Refused("Connect returned an oversized record.")
        end=offset+(end-offset)//2


def _listing(reply,result,offset):
    entries=reply["entries"]
    if not isinstance(entries,list) or len(entries)>1000 or type(reply["truncated"]) is not bool:
        raise _Refused("Invalid Connect folder response.")
    items=[]
    for row in entries:
        name=row["name"]
        if not _part(name):
            continue
        if row["type"] not in ("folder","file") or type(row["modifiedMs"]) is not int:
            raise _Refused("Invalid Connect folder entry.")
        if row["type"]=="file" and (type(row["size"]) is not int or row["size"]<0):
            raise _Refused("Invalid Connect file size.")
        items.append(dict(name=name,type=row["type"],size=row["size"] if row["type"]=="file" else None,
                          modifiedMs=row["modifiedMs"]))
    return _page(dict(result,truncated=reply["truncated"]),"entries",items,offset)


def _reading(reply,result,offset,limit):
    encoded=reply["base64"]
    if (not isinstance(encoded,str) or len(encoded)>174764
            or type(reply["size"]) is not int or not 0<=reply["size"]<=limit):
        raise _Refused("Invalid Connect file size.")
    data=base64.b64decode(encoded,validate=True)
    digest=hashlib.sha256(data).hexdigest()
    if (len(data)!=reply["size"] or reply["sha256"]!=digest or base64.b64encode(data).decode()!=encoded):
        raise _Refused("The file failed its size or digest check.")
    result.update(size=len(data),sha256=digest)
    if b"\0" not in data:
        try:
            return _page(result,"text",data.decode("utf-8"),offset)
        except UnicodeDecodeError:
            pass
    return _page(result,"base64",encoded,offset)


class FraTools:
    def __init__(self,root,closed=None):
        self.root=Path(root).resolve(strict=True)
        identity=self.root.stat()
        self.identity=(identity.st_dev,identity.st_ino)
        self.closed=closed or threading.Event()
        self.cancel=None
        try:
            self.config=_configuration()
        except (_Refused,OSError,KeyError,ValueError,TypeError,RecursionError):
            self.config=None
        standalone = bool(self.config and "computers" in self.config)
        self.tools=_tools(self.config and self.config.get("selectedPairId"), standalone=standalone) if self.config else []

    def _effective_closed(self):
        if self.cancel is None:
            return self.closed
        combined = threading.Event()
        if self.closed.is_set() or self.cancel.is_set():
            combined.set()
        return combined

    def _select_computer(self, config, selector):
        comps = config.get("computers") or []
        if not selector:
            if len(comps) == 1:
                return comps[0]
            raise _Refused("Supply computer (or pairId) from connected_computer_status.")
        needle = selector.strip().casefold()
        for entry in comps:
            cid = (entry.get("id") or entry.get("pairId") or "").casefold()
            cname = (entry.get("name") or "").casefold()
            chost = (entry.get("sshHost") or "").casefold()
            if needle in (cid, cname, chost) and needle:
                return entry
        raise _Refused("Unknown computer. Check connected_computer_status.")

    def _run_standalone(self, config, op, args):
        selector = args.get("computer") or args.get("pairId") or ""
        if op == "status":
            value = _direct_inventory(config, self.closed)
            if selector:
                needle = selector.strip().casefold()
                value["computers"] = [
                    c for c in value["computers"]
                    if needle in (c["id"].casefold(), c["name"].casefold())
                ]
                if not value["computers"]:
                    raise _Refused("Unknown computer. Check connected_computer_status.")
            return value
        entry = self._select_computer(config, selector)
        cid = entry.get("id") or entry.get("pairId")
        meta = dict(id=cid, pairId=cid, name=entry["name"], os=entry.get("os", "linux"), local=bool(entry.get("local")))
        if op == "list":
            path = args.get("path", "")
            offset = args.get("offset", 0)
            if type(offset) is not int or offset < 0:
                raise _Refused("Check offset.")
            reply = _direct_request(entry, "list", self.closed, path=path)
            return _page(dict(computer=meta, path=reply["path"], truncated=bool(reply.get("truncated"))),
                         "entries", reply.get("entries", []), offset)
        if op == "read":
            path = args.get("path", "")
            offset = args.get("offset", 0)
            limit = args.get("maxBytes", _DIRECT_READ_LIMIT)
            if not path or type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= _DIRECT_READ_LIMIT:
                raise _Refused("Check path, offset and maxBytes.")
            reply = _direct_request(entry, "read", self.closed, path=path, maxBytes=limit)
            data = base64.b64decode(reply["base64"], validate=True)
            digest = hashlib.sha256(data).hexdigest()
            if len(data) != reply["size"] or reply["sha256"] != digest:
                raise _Refused("The file failed its size or digest check.")
            result = dict(computer=meta, path=reply["path"], size=len(data), sha256=digest)
            if b"\0" not in data:
                try:
                    return _page(result, "text", data.decode("utf-8"), offset)
                except UnicodeDecodeError:
                    pass
            return _page(result, "base64", reply["base64"], offset)
        if op == "write":
            path = args.get("path", "")
            content = args.get("content", "")
            if not path or not isinstance(content, str):
                raise _Refused("Supply path and UTF-8 content.")
            try:
                guard_instruction_write(path)
            except Refused as exc:
                raise _Refused(str(exc)) from None
            reply = _direct_request(entry, "write", self.closed, path=path, content=content)
            return dict(computer=meta, **reply)
        if op == "exec":
            argv = args.get("argv")
            if "command" in args and "argv" not in args and isinstance(args["command"], str):
                argv = ["/bin/sh", "-c", args["command"]] if entry.get("os", "linux") != "windows" else shlex.split(args["command"])
            elif "command" in args:
                raise _Refused("Supply either argv or command, not both.")
            if not isinstance(argv, list) or not argv or not all(isinstance(v, str) and "\0" not in v for v in argv):
                raise _Refused("Provide argv (list of strings) or command.")
            try:
                _check_automated_browser(argv)
                _check_instruction_write(argv)
            except Refused as exc:
                raise _Refused(str(exc)) from None
            cwd = args.get("cwd", "")
            timeout_ms = args.get("timeoutMs", 30000)
            if type(timeout_ms) is not int or timeout_ms < 0:
                raise _Refused("Check timeoutMs.")
            reply = _direct_request(entry, "exec", self.closed, argv=argv, cwd=cwd, timeoutMs=timeout_ms)
            return dict(computer=meta, **reply)
        raise _Refused(_ERRORS["device_unavailable"])

    def _run(self,name,args):
        schema=next((tool["inputSchema"] for tool in self.tools if tool["name"]==name),None)
        if (schema is None or not isinstance(args,dict) or args.keys()-schema["properties"].keys()
                or set(schema["required"])-args.keys()):
            raise _Refused("Select an available connected computer tool and supply its required arguments.")
        if self.closed.is_set() or (self.cancel is not None and self.cancel.is_set()):
            raise _Refused("FRA was closed.")
        identity=self.root.lstat()
        if (self.identity!=(identity.st_dev,identity.st_ino) or not stat.S_ISDIR(identity.st_mode)
                or _configuration()!=self.config):
            raise _Refused("The workspace or FRA settings changed. Reopen the toolset.")
        config=self.config
        op=name[len(_PREFIX):]
        if "computers" in config:
            return self._run_standalone(config, op, args)
        pair=args.get("pairId",config.get("selectedPairId"))
        if "pairId" in args and (not isinstance(pair,str) or not re.fullmatch(_PAIR,pair)):
            raise _Refused("Choose an exact pairId from connected_computer_status.")
        if op=="status":
            value=_inventory(config,self.closed)
            if "pairId" in args:
                value["computers"]=[c for c in value["computers"] if c["pairId"]==pair]
                if not value["computers"]:
                    raise _Refused(_ERRORS["device_workspace_not_attached"])
            return value
        if not pair or pair!=config.get("selectedPairId",pair) or pair not in config.get("allowedPairIds",[pair]):
            raise _Refused("Choose a computer authorized for this configuration.")
        path=_path(args.get("path",""),op=="list")
        offset=args.get("offset",0)
        limit=args.get("maxBytes",_LIMIT)
        if type(offset) is not int or not 0<=offset<=174764 or type(limit) is not int or not 1<=limit<=_LIMIT:
            raise _Refused("Check offset and maxBytes.")
        reply=_request(config,op,self.closed,pairId=pair,path=path,maxBytes=limit)
        peer=_peer(reply["computer"],config)
        if peer["pairId"]!=pair or not peer["connected"] or not peer["folderShared"]:
            raise _Refused("The computer or shared folder changed.")
        result=dict(workspaceId=config.get("workspaceId"),computer=peer,path=path)
        if op=="list":
            return _listing(reply,result,offset)
        return _reading(reply,result,offset,limit)

    def call(self,name,args):
        try:
            text=_encode(self._run(name,args))
            if self.closed.is_set():
                raise _Refused("FRA was closed.")
            return dict(isError=False,content=[dict(type="text",text=text)])
        except _Refused as exc:
            message=str(exc)
        except (OSError,TypeError,KeyError,ValueError,RecursionError,subprocess.SubprocessError):
            message=_ERRORS["device_unavailable"]
        return dict(isError=True,content=[dict(type="text",text=message)])

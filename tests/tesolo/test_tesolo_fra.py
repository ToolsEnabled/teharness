"""Offline tests for the private Connect tool bridge. No actual SSH or device calls."""
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"tesolo"))
import tesolo_fra as fra


PAIR="pair-"+"1"*32
OTHER="pair-"+"2"*32
FAKE_CAP="synthetic-capability-never-return"
REMOTE_FOLDER="/not/a/public/path"
REAL_POPEN=subprocess.Popen
UNIT="fixture.service"
PORT=41877
SPACE="workspace_synthetic"
LABEL="Desk #1"


def peer(key=PAIR, state="connected", **updates):
    item=dict(pairId=key, name=LABEL, state=state, folder=REMOTE_FOLDER, allowWorkers=False, workAllowed=False,
              samplePrivate="private-row-field")
    item.update(updates)
    return item


def sample(data):
    return dict(size=len(data), sha256=hashlib.sha256(data).hexdigest(), base64=base64.b64encode(data).decode())


def fixture():
    # Run the real fixed remote program inside a separate Python process. All
    # systemd and HTTP calls here are in-memory fakes; no socket is opened.
    root=Path(sys.argv[2])
    mode=sys.argv[3]
    source=sys.argv[4]
    if mode=="large":
        os.write(1,b"x"*(1024*1024+4096))
        return
    if mode=="hang":
        (root/"started").write_text("yes")
        time.sleep(10)
        return
    if mode=="broken":
        print("not JSON "+FAKE_CAP)
        return
    if mode=="stderr":
        sys.stderr.write(FAKE_CAP)
        raise SystemExit(1)
    def fake_systemctl(argv,**kwargs):
        assert argv==["/usr/bin/systemctl","--user","show","-p","Environment","--value",UNIT]
        port=PORT+(mode=="other-port")
        grant=root/"grant"
        parts=["TEHARNESS_CONNECT_BROKER_URL=http://127.0.0.1:"+str(port),
               "TEHARNESS_CONNECT_TOKEN_FILE="+shlex.quote(str(grant)), "PRIVATE="+FAKE_CAP]
        if mode!="unworkspaced":
            parts.append("TEHARNESS_CONNECT_WORKSPACE_ID="+("elsewhere" if mode=="other-space" else SPACE))
        return " ".join(parts)
    class HTTP:
        def __init__(self,host,port,**kwargs):
            assert (host,port)==("127.0.0.1",PORT)
            self.status=200
        def request(self,method,path,body,headers):
            assert method=="POST" and path=="/v1/device/call"
            assert headers=={"Authorization":"Bearer "+FAKE_CAP,"Content-Type":"application/json"}
            query=json.loads(body)
            if mode=="unworkspaced":
                assert "spaceId" not in query and "accountId" not in query
            else:
                assert query["spaceId"]==SPACE and "accountId" not in query
            with (root/"calls").open("a") as f: f.write(body+"\n")
            if mode=="error":
                self.status=401
                self.payload={"error":"sensitive "+FAKE_CAP}
                return
            if mode=="redirect":
                self.status=302
                self.payload={"error":"redirect","location":"rejected"}
                return
            if query["op"]=="status":
                assert query==(dict(op="status") if mode=="unworkspaced" else dict(op="status",spaceId=SPACE))
                row=peer()
                if mode in ("offline","paused"): row["state"]=mode
                if mode=="no-share": row["folder"]=None
                if mode=="bad-name": row["name"]="device\x1b[2K"
                if mode=="bad-path": row["name"]=REMOTE_FOLDER
                if mode=="removed": row["pairId"]="pair-"+"3"*32
                if mode=="duplicate": row["pairId"]=OTHER
                value={"computers":[row,peer(OTHER,"offline",name="Second",allowWorkers=True,workAllowed=True)]}
            else:
                assert query["pairId"]==PAIR
                p=query["params"]
                if query["op"]=="list":
                    entries=[dict(name="notes.txt",type="file",size=7,modifiedMs=35,internal=FAKE_CAP),
                        dict(name="folder",type="folder",size=None,modifiedMs=23),
                        dict(name=".env",type="file",size=0,modifiedMs=4),
                        dict(name="/abs",type="file",size=0,modifiedMs=4)]
                    if mode=="large-list":
                        entries=[dict(name="n"*200+str(i),type="file",size=1,modifiedMs=30) for i in range(600)]
                    value=dict(path=p["path"],entries=entries,truncated=False,sensitive=FAKE_CAP)
                else:
                    assert query["op"]=="read" and set(p)=={"path","maxBytes"}
                    data={"binary":b"\x00\xff\x01","long":("é🙂\n"*9500).encode(),"empty":b""}.get(mode,b"Hello!\n")
                    value=dict(path=p["path"],**sample(data))
                    if mode=="digest":value["sha256"]="0"*64
                    if mode=="bad-size":value["size"]+=1
                    if mode=="bad-base64":value["base64"]+="@"
                    if mode=="replay":value["path"]="another-file"
                    if mode=="missing":
                        self.status=404
                        self.payload=dict(error="path_missing",detail=FAKE_CAP)
                        return
            self.payload={"ok":True,"value":value}
        def getresponse(self):return self
        def read(self,n):
            if mode=="too-large":return b"x"*n
            return json.dumps(self.payload).encode()
        def close(self):pass
    with patch.object(subprocess,"check_output",fake_systemctl),patch.object(http.client,"HTTPConnection",HTTP):
        exec(compile(source,"<remote>","exec"),{})


class Bridge(unittest.TestCase):
    def setUp(self):
        temporary=TemporaryDirectory(prefix="connect fixture ")
        self.addCleanup(temporary.cleanup)
        self.root=Path(temporary.name)
        self.repo=self.root/"repo"
        self.repo.mkdir()
        self.home=self.root/"conf"
        self.path=self.home/"tesolo"/"fra.json"
        self.path.parent.mkdir(parents=True,mode=0o700)
        self.grant=self.root/"grant"
        self.grant.write_text(FAKE_CAP)
        self.grant.chmod(0o600)
        self.cfg=dict(sshHost="fixture-host",brokerPort=PORT,workspaceId=SPACE,brokerService=UNIT)
        self.save()
        self.mode="normal"
        self.children=[]
        self.closed=threading.Event()
        env=patch.dict(os.environ,{"XDG_CONFIG_HOME":str(self.home),"SSH_ASKPASS":"must-not-use","HTTP_PROXY":"must-not-use"})
        env.start();self.addCleanup(env.stop)
        runner=patch.object(fra.subprocess,"Popen",self.launch)
        runner.start();self.addCleanup(runner.stop)
        self.box=fra.FraTools(self.repo,self.closed)

    def save(self,**updates):
        self.path.write_text(json.dumps(self.cfg|updates))
        self.path.chmod(0o600)

    def launch(self,argv,**kwargs):
        self.assertEqual(argv[0],"/usr/bin/ssh")
        self.assertEqual(argv[-3:-1],["--","fixture-host"])
        for opt in ("-oStrictHostKeyChecking=yes","-oUpdateHostKeys=no","-oBatchMode=yes","-oForwardAgent=no",
                    "-oClearAllForwardings=yes","-oPermitLocalCommand=no","-oProxyCommand=none"):
            self.assertIn(opt,argv)
        command=shlex.split(argv[-1])
        self.assertEqual(command,["/usr/bin/python3","-ISB","-c",fra._REMOTE])
        self.assertEqual(kwargs["cwd"],"/")
        self.assertNotIn("HTTP_PROXY",kwargs["env"])
        self.assertNotIn("SSH_ASKPASS",kwargs["env"])
        for value in (FAKE_CAP,PAIR,SPACE,"notes.txt"):
            self.assertNotIn(value,str(argv))
        child=REAL_POPEN([sys.executable,"-ISB",str(Path(__file__).resolve()),"--fixture",str(self.root),self.mode,command[-1]],**kwargs)
        self.children.append(child)
        return child

    def calls(self):
        file=self.root/"calls"
        return [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []

    def call(self,op,error=False,**kwargs):
        reply=self.box.call("connected_computer_"+op,kwargs)
        text=reply["content"][0]["text"]
        for secret in (FAKE_CAP,REMOTE_FOLDER,"private-row-field","fixture-host",UNIT):
            self.assertNotIn(secret,text)
        self.assertEqual(reply["isError"],error,text)
        return text if error else json.loads(text)

    def test_real_status_code_and_tools(self):
        self.assertEqual([t["name"] for t in self.box.tools],["connected_computer_"+op for op in ("status","list","read")])
        self.assertTrue(all(t["annotations"]["readOnlyHint"] for t in self.box.tools))
        value=fra.status()
        self.assertTrue(value["ok"])
        self.assertEqual(value,self.call("status"))
        self.assertEqual([c["connected"] for c in value["computers"]],[True,False])
        self.assertEqual(value["computers"][0]["name"],LABEL)
        self.assertEqual(value["workspaceId"],SPACE)
        self.assertEqual([p["pairId"] for p in self.call("status",pairId=OTHER)["computers"]],[OTHER])
        self.assertTrue(all(c==dict(op="status",spaceId=SPACE) for c in self.calls()))

    def test_allowed_files_even_if_worker_placement_is_disabled(self):
        listed=self.call("list",pairId=PAIR)
        self.assertEqual([e["name"] for e in listed["entries"]],["notes.txt","folder"])
        data=self.call("read",pairId=PAIR,path="notes.txt",maxBytes=512)
        self.assertEqual(data["text"],"Hello!\n")
        self.assertTrue(data["computer"]["connected"])
        self.assertFalse(data["computer"]["allowWorkers"])
        self.assertEqual(self.calls(),[{"op":"status","spaceId":SPACE},
            {"op":"list","params":{"path":""},"spaceId":SPACE,"pairId":PAIR},
            {"op":"status","spaceId":SPACE},
            {"op":"read","params":{"path":"notes.txt","maxBytes":512},"spaceId":SPACE,"pairId":PAIR}])

    def test_bound_selection(self):
        self.save(allowedPairIds=[PAIR],selectedPairId=PAIR)
        self.call("status",error=True)
        self.box=fra.FraTools(self.repo)
        value=self.call("status")
        self.assertEqual(len(value["computers"]),1)
        self.assertTrue(value["computers"][0]["selected"])
        self.call("list",pairId=OTHER,error=True)
        self.assertEqual(self.call("read",path="notes.txt")["text"],"Hello!\n")
        self.assertEqual([c["op"] for c in self.calls()],["status","status","read"])

    def test_invalid_arguments_do_not_start_ssh(self):
        self.call("write",path="notes.txt",pairId=PAIR,base64="",error=True)
        self.call("list",error=True)
        self.call("list",pairId=PAIR,spaceId=SPACE,error=True)
        self.call("status",accountId="other",error=True)
        for pair in (None,True,"local",PAIR.upper(),PAIR+"\n","pair-xxx"):
            self.call("list",pairId=pair,error=True)
        for path in ("../", "/absolute","a\\b","c:drive","../a","a/../b",".","foo./file","aux.txt","a//b","a\nb",
                     "a/COM5.md","a/.env",".git/HEAD","a/.ssh/key","vault.json","雪"*400,"",None):
            self.call("read",pairId=PAIR,path=path,error=True)
        for n in (0,False,True,131073,-1,1.2,"1"):
            self.call("read",pairId=PAIR,path="read",maxBytes=n,error=True)
        self.assertFalse(self.children)

    def test_no_peer_action_on_paused_offline_revoked_or_stale(self):
        for self.mode in ("offline","paused","removed","no-share","duplicate","bad-name","bad-path"):
            with self.subTest(mode=self.mode):
                self.call("read",pairId=PAIR,path="notes.txt",error=True)
        self.assertEqual([c["op"] for c in self.calls()],["status"]*7)

    def test_config_cannot_be_substituted(self):
        for change in ({"sshHost":"-V"},{"sshHost":"a b"},{"brokerPort":False},{"workspaceId":"outside/.."},
                       {"brokerService":"unit;exec"},{"allowedPairIds":[[]]},{"selectedPairId":OTHER,"allowedPairIds":[PAIR]},
                       {"rawGrant":"fake"}):
            self.save(**change)
            self.assertFalse(fra.status()["ok"])
            self.assertFalse(fra.FraTools(self.repo).tools)
        self.save()
        self.path.chmod(0o644)
        self.assertFalse(fra.status()["ok"])
        self.path.rename(self.root/"original")
        self.path.symlink_to(self.root/"original")
        self.assertFalse(fra.status()["ok"])
        self.assertFalse(self.children)

    def test_bad_grant_and_wrong_broker_cannot_contact_peer(self):
        for self.mode in ("other-port","other-space"):
            self.assertFalse(fra.status()["ok"])
        self.mode="normal"
        self.grant.chmod(0o644)
        self.assertFalse(fra.status()["ok"])
        self.grant.rename(self.root/"previous")
        self.grant.symlink_to(self.root/"previous")
        self.assertFalse(fra.status()["ok"])
        self.assertFalse(self.calls())

    def test_errors_do_not_leak_server_details_or_follow_redirects(self):
        for self.mode in ("error","redirect","broken","stderr","too-large","large"):
            with self.subTest(mode=self.mode):
                result=fra.status()
                self.assertFalse(result["ok"])
                self.assertFalse(result["computers"])
                self.assertNotIn(FAKE_CAP,str(result))
        self.assertEqual([c["op"] for c in self.calls()],["status"]*3)

    def test_digest_size_path_and_read_limit(self):
        for self.mode in ("digest","bad-size","bad-base64","replay","missing"):
            with self.subTest(mode=self.mode):
                self.call("read",pairId=PAIR,path="notes.txt",error=True)
        self.mode="normal"
        self.call("read",pairId=PAIR,path="notes.txt",maxBytes=2,error=True)
        self.mode="binary"
        self.assertEqual(self.call("read",pairId=PAIR,path="b")["base64"],"AP8B")
        self.mode="empty"
        self.assertEqual(self.call("read",pairId=PAIR,path="z")["text"],"")

    def test_larger_responses_are_paged(self):
        self.mode="long"
        offset=0
        parts=[]
        while offset is not None:
            item=self.call("read",pairId=PAIR,path="notes.txt",offset=offset)
            self.assertLessEqual(len(fra._encode(item)),23000)
            parts.append(item["text"])
            offset=item["nextOffset"]
        self.assertEqual("".join(parts),"é🙂\n"*9500)
        self.mode="large-list"
        offset=0
        entries=[]
        while offset is not None:
            item=self.call("list",pairId=PAIR,offset=offset)
            self.assertLessEqual(len(fra._encode(item)),23000)
            entries.extend(item["entries"])
            offset=item["nextOffset"]
        self.assertEqual(len(entries),600)
        self.assertEqual(len({item["name"] for item in entries}),600)

    def test_replaced_workspace_and_closed_service(self):
        self.repo.rename(self.root/"orig-repo")
        self.repo.mkdir()
        self.call("status",error=True)
        self.closed.set()
        self.call("status",error=True)
        self.assertFalse(self.children)

    def test_active_cancel_reaps_ssh(self):
        self.mode="hang"
        timer=threading.Timer(.35,self.closed.set)
        timer.start()
        try:
            before=time.monotonic()
            self.call("status",error=True)
            self.assertLess(time.monotonic()-before,2)
            self.assertIsNotNone(self.children[0].poll())
        finally:
            timer.cancel()

    def test_unworkspaced_config_validation(self):
        unworkspaced={k:v for k,v in self.cfg.items() if k!="workspaceId"}
        self.path.write_text(json.dumps(unworkspaced))
        self.path.chmod(0o600)
        parsed=fra._configuration()
        self.assertNotIn("workspaceId",parsed)
        self.assertEqual(parsed["sshHost"],"fixture-host")
        self.box=fra.FraTools(self.repo,self.closed)
        self.assertIn("not attached to this workspace",self.call("status",error=True))
        self.mode="unworkspaced"
        value=self.call("status")
        self.assertTrue(value["ok"])
        self.assertIsNone(value["workspaceId"])
        self.assertEqual(len(value["computers"]),2)
        self.assertEqual(self.calls(),[{"op":"status"}])


if __name__=="__main__":
    if sys.argv[1:2]==["--fixture"]:fixture()
    else:unittest.main()

"""Personal uploads. Synthetic tensors and local in-memory services only."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
from contextlib import redirect_stdout
import base64
from email.message import Message
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from cli import tegpu_host as host, tegpu_rent as rental
if __package__:
    from test_rental import personal_gguf
else:
    from test_rental import personal_gguf


class PersonalUpload(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root/"chosen.gguf"
        self.data = personal_gguf()
        self.digest = hashlib.sha256(self.data).hexdigest()
        self.path.write_bytes(self.data)
        self.file = dict(name=self.path.name,bytes=len(self.data),
                         sample=hashlib.sha256(self.data[:65536]+self.data[-65536:]).hexdigest())
        self.plan = dict(version=1,model="personal-gguf",gpu="H100",region="eu-north1",ram=200,
                         vram=80,minutes=30,rate=4,vcpu=16,file=self.file)
        silence = redirect_stdout(io.StringIO())
        silence.__enter__()
        self.addCleanup(silence.__exit__,None,None,None)

    def verified(self):
        result = rental.checked_model(self.plan,self.root,None)
        self.addCleanup(result[0].close)
        return result

    def setup_with(self, file):
        raw = base64.b64encode(json.dumps(dict(self.plan,file=file)).encode()).decode()
        with patch.object(rental,"SETUP_B64",raw):
            return rental.get_setup()

    def test_explicit_source_and_full_hash(self):
        self.assertEqual(self.setup_with(self.file),self.plan)
        self.assertEqual(self.setup_with(dict(self.file,sha256=self.digest))["file"]["sha256"],self.digest)
        self.plan = self.setup_with(dict(self.file,sha256="0"*64))
        with self.assertRaisesRegex(ValueError,"changed"):
            self.verified()
        self.plan.update(file=self.file,model="local-gguf")
        with self.assertRaisesRegex(ValueError,"Unrecognized GGUF"):
            self.verified()
        self.plan.update(model="personal-gguf")
        weights = self.verified()
        self.assertEqual(weights[2],"sha256:"+self.digest)
        self.assertEqual(self.plan["model"],"personal-gguf")
        self.assertNotIn("personal-gguf",rental.MODELS)
        with self.assertRaises(ValueError):
            rental.model_tag("personal-gguf")
        args = SimpleNamespace(model=None,model_file=None,personal_gguf=self.path)
        self.assertEqual(rental.pick_weights(None,args),("personal-gguf",self.path))
        args.model_file = self.path
        with self.assertRaises(ValueError):
            rental.pick_weights(None,args)

    def test_setup_rejects_untrusted_location_and_size(self):
        for name in ("../wrong.gguf","/tmp/a.gguf","https://host/other.gguf","a\\b.gguf","a\n.gguf",
                     "a\u202e.gguf","A"*260+".gguf"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.setup_with(dict(self.file,name=name))
        for fields in ({"sample":None},{"sha256":"not-a-digest"},{"url":"file:///sample.gguf"},
                       {"bytes":True},{"bytes":0},{"bytes":73*1024**3}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                self.setup_with(dict(self.file,**fields))
        for vram, gib in ((48,40),(80,72),(141,80)):
            rental.personal_fit(gib*1024**3,vram)
            with self.assertRaises(ValueError):
                rental.personal_fit(gib*1024**3+1,vram)

    def test_refuse_direct_symlinks_and_named_pipes(self):
        link = self.root/"link.gguf"
        link.symlink_to(self.path)
        fifo = self.root/"fifo.gguf"
        os.mkfifo(fifo)
        for item in (link,fifo,Path("https://host/a.gguf"),self.root/"missing.gguf"):
            with self.subTest(item=item), self.assertRaises(ValueError):
                rental.checked_model(self.plan,self.root,item)

    def test_container_bounds_and_malformed_headers(self):
        for version in (2,3):
            data = personal_gguf(version=version)
            rental.check_personal_gguf(io.BytesIO(data),len(data))
        for data in (b"GGUF"+bytes(20), personal_gguf(version=4), personal_gguf(shards=2),
                     personal_gguf(offset=1), personal_gguf(offset=32), self.data[:-1],
                     self.data.replace(b"general.architecture",b"general.architecturz"),
                     self.data.replace(b"model",b"other"), self.data[:24]+b"\xff"*8+self.data[32:]):
            with self.assertRaises(ValueError):
                rental.check_personal_gguf(io.BytesIO(data),len(data))

    def test_model_changed_during_confirmation_never_reaches_cloud(self):
        weights = self.verified()
        with self.path.open("r+b") as f:
            f.seek(len(self.data)//2)
            f.write(b"x")
        with patch.object(rental.provider,"cloud") as cloud, patch.object(rental,"ROOT",self.root):
            with self.assertRaisesRegex(ValueError,"changed"):
                rental.rent(self.plan,SimpleNamespace(vram=80,disk_gib=100),None,weights)
            cloud.assert_not_called()

    def test_remote_rejects_bad_digest_and_size(self):
        spec = rental.personal_spec(self.plan,self.verified())
        def post(data, size, status):
            req = SimpleNamespace(server=SimpleNamespace(spec=spec,state={"stage":"upload"}),
                                  path="/api/blobs/sha256:"+self.digest,headers=Message(),
                                  connection=Mock(),rfile=io.BytesIO(data),send_error=Mock(),
                                  send_response=Mock(),end_headers=Mock())
            req.headers["Content-Length"] = str(size)
            host.Setup.do_POST(req)
            if status == 201:
                req.send_response.assert_called_once_with(201)
            else:
                req.send_error.assert_called_once_with(status)
            return req.server.state["stage"]

        with patch.object(host,"ROOT",self.root/"vm"):
            path = host.personal_blob(spec)
            path.parent.parent.mkdir()
            self.assertEqual(post(self.data,len(self.data)-1,400),"upload")
            self.assertEqual(post(self.data[:-1]+b"x",len(self.data),400),"failed")
            self.assertFalse(path.exists())
            self.assertEqual(post(self.data,len(self.data),201),"starting")
            self.assertEqual(path.read_bytes(),self.data)
            self.assertEqual(path.stat().st_mode & 0o222,0)

    def test_import_allows_outbound_network_and_keeps_weights_read_only(self):
        spec = rental.personal_spec(self.plan,self.verified())
        self.assertNotIn("pin",spec)
        self.assertNotIn(self.path.name,json.dumps(spec))
        cmd = host.command(spec)
        self.assertIn("--network=bridge",cmd)
        self.assertNotIn("OLLAMA_NO_CLOUD=1",cmd)
        self.assertIn("OLLAMA_HOST=127.0.0.1:11434",cmd)
        self.assertFalse(any(arg in ("-p","-P") or arg.startswith("--publish") for arg in cmd))
        self.assertIn("OLLAMA_MODELS=/models",cmd)
        self.assertEqual(cmd[-1],rental.IMAGE)
        mounts = [x for x in cmd if x.startswith("type=bind")]
        self.assertEqual(len(mounts),2)
        self.assertTrue(all(x.endswith(",readonly") for x in mounts))
        for changed in ({"tag":"bad"},{"sha256":"../file"},{"bytes":0},{"upload":False},
                        {"revision":"remote"},{"pin":[]},{"image":"untrusted"}):
            with self.subTest(changed=changed),self.assertRaises(ValueError):
                host.command(dict(spec,**changed))
        with patch.object(host.http.client,"HTTPConnection") as driver, patch.object(host,"download") as download:
            response = driver.return_value.getresponse.return_value.__enter__.return_value
            response.status = 200
            response.read.return_value = b'{"status":"success"}'
            host.import_personal(spec)
            self.assertEqual(driver.call_args.args,host.ADDRESS)
            method, path, data, _ = driver.return_value.request.call_args.args
            self.assertEqual((method,path),("POST","/api/create"))
            self.assertEqual(json.loads(data),dict(model=spec["tag"],stream=False,
                             files={"weights.gguf":"sha256:"+self.digest}))
            download.assert_not_called()

    def test_client_handoff_requires_chat_and_suppresses_unsupported_tools(self):
        weights = self.verified()
        name = rental.personal_spec(self.plan,weights)["tag"]
        record = dict(name="rental-id",expires=100)
        for behavior in ("supported","wrong","unsupported","server-error","no-chat"):
            events = []
            def request(port, route, body=None, **kwargs):
                if route == "/v1/models":
                    return {"data":[{"id":name}]}
                if route == "/api/tags":
                    return {"models":[{"name":name,"digest":"a"*64}]}
                if route == "/api/ps":
                    return {"models":[{"name":name,"size_vram":1}]}
                self.assertEqual(body["model"],name)
                if route == "/api/show":
                    return {"modelfile":"FROM /models/blobs/sha256-"+self.digest}
                if route == "/api/generate":
                    return {"done":True}
                self.assertEqual(route,"/v1/chat/completions")
                events.append("tools" if "tools" in body else "chat")
                if "tools" not in body:
                    return {"choices":[{"message":{"content":"" if behavior == "no-chat" else "ok"}}]}
                if behavior in ("unsupported","server-error"):
                    raise rental.ModelServiceError(400 if behavior=="unsupported" else 500,route)
                tool = dict(type="function",function=dict(name="wrong" if behavior=="wrong" else "read_project",
                            arguments='{"folder":"demo"}'))
                return {"choices":[{"message":{"tool_calls":[tool]}}]}
            def prepare(_folder,_record,_guard,port,plan,weights):
                return Mock(),rental.install_model(port,plan,weights)
            start = Mock()
            start.return_value.poll.return_value = 0
            start.return_value.returncode = 0
            with (self.subTest(behavior=behavior),patch.object(rental,"call",request),
                  patch.object(rental,"prepare_endpoint",prepare),patch.object(rental,"still_running"),
                  patch.object(rental,"remaining",return_value=5),patch.object(rental,"close_tunnel")):
                if behavior in ("server-error","no-chat"):
                    with self.assertRaises(ValueError):
                        rental.serve(self.root,record,None,self.plan,weights,start)
                    start.assert_not_called()
                else:
                    rental.serve(self.root,record,None,self.plan,weights,start)
                    self.assertEqual(start.call_args.args[1],name)
                    self.assertEqual(start.call_args.kwargs.get("tools",True),behavior=="supported")
                    self.assertEqual(events,["chat","tools"])


if __name__ == "__main__":
    unittest.main()

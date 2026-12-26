"""Offline conformance and safety checks for TESolo's portable core tools."""
from email.message import Message
import hashlib
import io
import json
import os
from pathlib import Path
import socket
import ssl
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import tesolo_core_tools as core
import tesolo_full_tools as full
import tesolo_tools as tools


class Response(io.BytesIO):
    def __init__(self, payload=b"", status=200, mime="text/plain", headers=()):
        super().__init__(payload)
        self.status = status
        self.headers = Message()
        if mime:
            self.headers["Content-Type"] = mime
        for k, v in headers:
            self.headers[k] = v

    def getheaders(self):
        return self.headers.items()


class CoreTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)
        self.root = self.base/"project folder"
        self.root.mkdir()
        self.engine = core.CoreTools(self.root)
        self.replace(core.socket, "getaddrinfo", side_effect=AssertionError("Unexpected name lookup"))
        self.replace(core.socket, "socket", side_effect=AssertionError("Unexpected connection"))

    def replace(self, target, name, **kw):
        p = patch.object(target, name, **kw)
        self.addCleanup(p.stop)
        return p.start()

    def query(self, tool, **args):
        value = self.engine.call(tool, args)
        self.assertFalse(value.get("isError"), value)
        return json.loads(value["content"][0]["text"])

    def refused(self, tool, **args):
        value = self.engine.call(tool, args)
        self.assertTrue(value.get("isError"), str(value)[:160])
        self.assertNotIn(str(self.base), str(value))
        return value["content"][0]["text"]

    def test_modes_and_capability_discovery(self):
        for mode in ("minimal", "on", "full", "off"):
            box = tools.ToolBox(self.root, mode, connectors={})
            self.addCleanup(box.close)
            names = [t["name"] for t in box.wait()]
            expected = [] if mode == "off" else list(tools.CORE)
            if mode in ("minimal","off"):
                self.assertEqual(set(names), set(expected))
                self.assertEqual(len(names), len(expected))
            else:
                self.assertTrue(set(expected)<set(names))
                self.assertTrue({"workspace_patch_file","computer_status"}<=set(names))
                if mode=="full":
                    self.assertTrue(set(full.INDEX)<set(names))
                else:
                    self.assertLessEqual(len(box.model_functions()), 16)
                self.assertEqual(len(set(names)),len(names))
            self.assertEqual(len(box.functions()), len(names))
            self.assertEqual("portable core" in box.status, mode != "off")
            if mode not in ("off", "minimal"):
                status = json.loads(box.run("system_status", {}))
                self.assertFalse(status["browserEnabled"])
                self.assertEqual(status["tools"], names)
                self.assertEqual(status["version"], core.VERSION)
                rows = json.loads(box.run("capability_find", {"query":"workspace read"}))["tools"]
                self.assertIn("workspace_read_file", [r["name"] for r in rows])
                self.assertNotIn(str(self.root), str(status))
                writes = [t["name"] for t in box.tools if not t["annotations"]["readOnlyHint"]]
                self.assertIn("workspace_patch_file",writes)
                self.assertFalse(set(writes)&set(full.INDEX))
            elif mode == "minimal":
                writes = [t["name"] for t in box.tools if not t["annotations"]["readOnlyHint"]]
                self.assertEqual(set(writes), {"workspace_write_file", "workspace_patch_file"})
            box.close()
            with self.assertRaises(tools.Unavailable):
                box.call("workspace_write_file", {"path":"outside","content":"stop"})
        self.assertFalse((self.root/"outside").exists())

    def test_installed_toolsets_and_name_collisions(self):
        connector = self.replace(tools, "Client").return_value
        rows = {t["name"]:t for t in (*core.TOOLS, core.PATCH_TOOL)}
        rows.update({f"feature_{i}":dict(name=f"feature_{i}", inputSchema={"type":"object"}) for i in range(23)})
        connector.list.return_value = rows
        for mode, count in (("minimal",5),("full",32+len(full.INDEX))):
            box = tools.ToolBox(self.root, mode, connectors={"toolsengine":{}})
            self.addCleanup(box.close)
            self.assertEqual(len(box.wait()),count+len(box.services))
            self.assertIsNone(box.local)
            if mode == "full":
                box.call("system_status", {})
                connector.call.assert_called_with("system_status", {})
        connector.list.side_effect = tools.Unavailable("unavailable")
        for spec,count in (({},9),({"include":["one"]},0),({"exclude":["workspace_write_file"]},0)):
            box = tools.ToolBox(self.root,"full",connectors={"toolsengine":spec})
            self.addCleanup(box.close)
            self.assertEqual(len(box.wait()),count+len(full.INDEX)+len(box.services))
            self.assertIn("unavailable",box.status)
        connector.list.side_effect = None
        connector.list.return_value = {"workspace_read_file":rows["workspace_read_file"]}
        box = tools.ToolBox(self.root, "full", connectors={"extra":{}})
        self.addCleanup(box.close)
        self.assertEqual(len(box.wait()),10+len(full.INDEX)+len(box.services))
        self.assertIn("extra_workspace_read_file",box.targets)
        self.assertEqual(box.targets["workspace_read_file"],(None,"workspace_read_file"))

    def test_document_reader_checks_file_identity_size_and_visibility(self):
        payload = b"A\0B"
        (self.root/"book.bin").write_bytes(payload)
        (self.root/".hidden.bin").write_bytes(payload)
        (self.root/"secret.pem").write_bytes(payload)
        (self.base/"other.bin").write_bytes(payload)
        (self.root/"link.bin").symlink_to(self.base/"other.bin")
        (self.root/"soft").symlink_to(self.base, target_is_directory=True)
        os.link(self.base/"other.bin", self.root/"hard.bin")
        self.assertEqual(self.engine.read_bytes("book.bin", limit=3), payload)
        self.refused("workspace_read_file", path="book.bin")
        for path in ("..", ".hidden.bin", "../other.bin", "link.bin", "soft/other.bin", "hard.bin", "secret.pem"):
            with self.assertRaises((core.Refused, OSError)):
                self.engine.read_bytes(path)
        for limit in (-1, True, 2, 33*core.MIB):
            with self.assertRaises(core.Refused):
                self.engine.read_bytes("book.bin", limit=limit)
        self.engine.closed.set()
        with self.assertRaises(core.Refused):
            self.engine.read_bytes("book.bin")

    def test_parameters_and_invalid_requests(self):
        for name, args in (
            ("unknown",{}), ("workspace_list",dict(limit=True)),
            ("workspace_list",dict(limit=1001)), ("workspace_read_file",{}),
            ("workspace_write_file",dict(path="doc",content="text",expectedSha256="missing")),
            ("workspace_search",dict(query="",maxResults=1)),
            ("workspace_search",dict(query="x",caseSensitive="false")),
            ("workspace_search",dict(query="x"*1025)), ("workspace_search",dict(query="x",maxResults=201)),
            ("web_fetch",dict(url="bad",timeoutMs=99)), ("web_fetch",dict(url="bad",maxBytes=core.MIB+1)),
            ("web_extract",dict(html="",maxLinks=-1)), ("capability_find",dict(query=" ")),
            ("system_status",dict(detail=True)),
        ):
            with self.subTest(name=name):
                self.refused(name, **args)
        self.assertEqual(list(self.root.iterdir()),[])

    def test_digest_guarded_create_replace_and_access_modes(self):
        (self.root/"dir").mkdir()
        name = "dir/sample.md"
        doc = self.root/name
        result = self.query("workspace_write_file",path=name,content="café\n")
        self.assertTrue(result["created"])
        self.assertEqual(result["bytes"],6)
        self.assertEqual(result["sha256"],hashlib.sha256(doc.read_bytes()).hexdigest())
        self.assertEqual(doc.stat().st_mode & 0o777,0o600)
        read = self.query("workspace_read_file",path=name)
        self.assertEqual(read["content"],"café\n")
        self.assertEqual(read["sha256"],result["sha256"])
        for extra in ({},{"expectedSha256":"0"*64}):
            self.refused("workspace_write_file",path=name,content="updated",**extra)
        self.assertEqual(doc.read_text(),"café\n")
        doc.chmod(0o400)
        self.refused("workspace_write_file",path=name,content="updated",expectedSha256=read["sha256"])
        doc.chmod(0o740)
        update = self.query("workspace_write_file",path=name,content="updated",expectedSha256=read["sha256"])
        self.assertFalse(update["created"])
        self.assertEqual(doc.stat().st_mode & 0o777,0o740)
        self.refused("workspace_write_file",path=name,content="late",expectedSha256=read["sha256"])
        self.assertEqual(doc.read_text(),"updated")
        self.refused("workspace_write_file",path="missing",content="late",expectedSha256=update["sha256"])
        self.refused("workspace_write_file",path="missing/file",content="late")
        self.assertFalse((self.root/"missing").exists())
        self.assertEqual(list((self.root/"dir").iterdir()),[doc])

    def test_binary_or_large_inputs(self):
        for data in (b"\xff",b"\0",b"x"*(core.MIB+1)):
            (self.root/"doc").write_bytes(data)
            self.refused("workspace_read_file",path="doc")
            self.refused("workspace_write_file",path="doc",content="updated",
                         expectedSha256=hashlib.sha256(data).hexdigest())
            self.assertEqual((self.root/"doc").read_bytes(),data)
        for value in ("a\0b","é"*(core.MIB//2+1)):
            self.refused("workspace_write_file",path="new",content=value)
            self.refused("web_extract",html=value)
        self.assertFalse((self.root/"new").exists())

    def test_path_and_link_guards(self):
        target = self.base/"outside"
        target.write_text("reserved marker")
        (self.root/"parent").symlink_to(self.base, target_is_directory=True)
        (self.root/"linked").symlink_to(target)
        (self.root/"hard").hardlink_to(target)
        (self.root/".hidden").write_text("reserved marker")
        os.mkfifo(self.root/"pipe")
        for name in ("", ".", "..", "../outside", "parent/outside", "linked", "hard", "pipe",
                     "folder//name", "x\\y", "/outside", ".hidden", "token.pem", "credentials",
                     "trailing.", "nul.txt", "x:y", "x\ty", ".git/config", "z"*256):
            with self.subTest(path=name):
                self.refused("workspace_read_file",path=name)
                self.refused("workspace_write_file",path=name,content="edit")
        self.assertEqual(target.read_text(),"reserved marker")
        self.assertEqual(self.query("workspace_list")["entries"],[])
        self.assertEqual(self.query("workspace_search",query="marker")["matches"],[])
        self.refused("workspace_list",path="parent")
        self.refused("workspace_search",path="parent",query="marker")

    def test_batched_patches_from_one_read_apply_in_order(self):
        (self.root/"notes.txt").write_text("alpha\nbeta\ngamma\n")
        first = self.query("workspace_read_file", path="notes.txt")["sha256"]
        self.query("workspace_patch_file", path="notes.txt", oldText="alpha", newText="ALPHA", expectedSha256=first)
        # The second patch was planned from the same read and still names the first digest.
        self.query("workspace_patch_file", path="notes.txt", oldText="gamma", newText="GAMMA", expectedSha256=first)
        self.assertEqual((self.root/"notes.txt").read_text(), "ALPHA\nbeta\nGAMMA\n")
        # An outside change still refuses, even after this session reads the file again.
        (self.root/"notes.txt").write_text("changed elsewhere\n")
        self.refused("workspace_patch_file", path="notes.txt", oldText="changed", newText="x", expectedSha256=first)
        self.query("workspace_read_file", path="notes.txt")
        self.refused("workspace_patch_file", path="notes.txt", oldText="changed", newText="x", expectedSha256=first)
        self.refused("workspace_write_file", path="notes.txt", content="stale plan", expectedSha256=first)
        self.query("workspace_patch_file", path="notes.txt", oldText="elsewhere", newText="here")
        self.refused("workspace_write_file", path="notes.txt", content="stale plan", expectedSha256=first)
        self.assertEqual((self.root/"notes.txt").read_text(), "changed here\n")

    def test_absolute_paths_inside_the_workspace_are_accepted(self):
        (self.root/"sub").mkdir()
        (self.root/"sub/a.txt").write_text("hello\n")
        inside = str(self.root/"sub/a.txt")
        self.assertEqual(self.query("workspace_read_file", path=inside)["content"], "hello\n")
        self.query("workspace_write_file", path=str(self.root/"sub/new.txt"), content="x")
        self.assertEqual((self.root/"sub/new.txt").read_text(), "x")
        self.assertTrue(self.query("workspace_list", path=str(self.root))["entries"])
        (self.base/"outside.txt").write_text("secret\n")
        for bad in (str(self.base/"outside.txt"), str(self.root)+"/../outside.txt", str(self.root)+"/sub/../../outside.txt"):
            self.refused("workspace_read_file", path=bad)

    def test_racing_writer_cannot_replace_new_content(self):
        dest = self.root/"changed"
        for initial in (None, "old"):
            if initial:
                dest.write_text(initial)
                extra = dict(expectedSha256=self.query("workspace_read_file",path="changed")["sha256"])
            else:
                extra = {}
            with patch.object(core.os,"fsync",side_effect=lambda _:dest.write_text("someone else")):
                self.refused("workspace_write_file",path="changed",content="new",**extra)
            self.assertEqual(dest.read_text(),"someone else")
            self.assertEqual(list(self.root.iterdir()),[dest])

    def test_changed_directory_and_interrupted_write(self):
        def moved(_):
            self.root.rename(self.base/"former")
            self.root.mkdir()
        with patch.object(core.os,"fsync",side_effect=moved):
            self.refused("workspace_write_file",path="doc",content="new")
        self.refused("workspace_list")
        self.assertEqual(list(self.root.iterdir()),[])
        self.assertEqual(list((self.base/"former").iterdir()),[])
        self.engine = core.CoreTools(self.root)
        with patch.object(core.os,"fsync",side_effect=lambda _:self.engine.closed.set()):
            self.refused("workspace_write_file",path="doc",content="new")
        self.assertEqual(list(self.root.iterdir()),[])

    def test_search_limits_and_literal_text(self):
        sub = self.root/"sub"
        sub.mkdir()
        (sub/"doc").write_text("xYz\n.* before\nstuff after .*\nxyz\n")
        (sub/"invalid").write_bytes(b"\xff")
        listed = self.query("workspace_list",path="sub",limit=1)
        self.assertTrue(listed["truncated"])
        self.assertEqual(listed["entries"][0]["name"],"doc")
        result = self.query("workspace_search",path="sub",query=".*")
        self.assertEqual([(r["line"],r["column"]) for r in result["matches"]],[(2,1),(3,13)])
        self.assertEqual(self.query("workspace_search",query="xyz")["matches"][0]["line"],4)
        result = self.query("workspace_search",query="xyz",caseSensitive=False,maxResults=1)
        self.assertEqual(result["matches"][0]["path"],"sub/doc")
        self.assertTrue(result["truncated"])
        self.assertEqual(result["matches"][0]["line"],1)
        self.assertEqual(self.query("workspace_search",query="xyz",maxFileBytes=1)["matches"],[])

    def test_extract_has_no_network_or_active_content(self):
        html = ('<p>First &amp; last</p><style>style</style><script>script</script>'
                '<iframe>frame</iframe><a href="javascript:bad">ignored</a>'
                '<a href="doc">Read <b>more</b></a><a href="/another">Another</a>')
        result = self.query("web_extract",html=html,baseUrl="https://example.org/docs/",maxLinks=1)
        self.assertIn("First & last",result["text"])
        for omitted in ("script","style","frame"):
            self.assertNotIn(omitted,result["text"])
        self.assertEqual(result["links"],[{"href":"https://example.org/docs/doc","text":"Read more"}])
        self.assertTrue(result["truncated"]["links"])
        result = self.query("web_extract",html=html,maxLinks=0,maxTextCharacters=4)
        self.assertEqual(result["text"],"Firs")
        self.assertTrue(result["truncated"]["text"])
        self.assertEqual(result["links"],[])
        self.refused("web_extract",html=html,baseUrl="file:///doc")
        self.engine.call("web_extract",dict(html="<![bad]>"))

    def test_url_checks_precede_connection(self):
        with patch.object(core,"_HTTPS") as connection:
            for value in ("file:///etc/file","http://example.org","https://user:pass@example.org",
                          "https://localhost","https://127.1","https://127.0.0.1","https://169.254.1.1",
                          "https://[::1]","https://[::ffff:7f00:1]","https://[2002::1]",
                          "https://[2001:db8::1]","https://[3fff::1]","https://[2001:2::1]",
                          "https://test.local","https://test.internal","https://example.org:0/path",
                          "https://example.org:65536","https://example.org/\nheader",
                          "https://example.org\\path","https://example.org/"+"x"*4096):
                with self.subTest(value=value[:70]):
                    self.refused("web_fetch",url=value)
            connection.assert_not_called()

    def test_resolved_peers_and_tls_identity(self):
        addr = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP,"",("93.184.216.34",443))
        for ip in ("127.0.0.1", ".".join(("100","64","0","1")), ".".join(("10","1","2","3")), "192.0.0.9", "192.88.99.9", "224.0.0.1"):
            mixed = [addr,(*addr[:4],(ip,443))]
            with patch.object(core.socket,"getaddrinfo",return_value=mixed):
                self.refused("web_fetch",url="https://example.org")
        core.socket.socket.assert_not_called()
        conn = core._HTTPS("example.org",443,time.monotonic()+2,threading.Event())
        self.assertEqual(conn._context.verify_mode,ssl.CERT_REQUIRED)
        self.assertTrue(conn._context.check_hostname)
        with patch.object(core.socket,"getaddrinfo",return_value=[addr]) as lookup, \
             patch.object(core.socket,"socket") as network, \
             patch.object(conn._context,"wrap_socket") as wrap:
            conn.connect()
            lookup.assert_called_once()
            network.return_value.connect.assert_called_once_with(addr[-1])
            wrap.assert_called_once_with(network.return_value,server_hostname="example.org")
            conn.close()

    def test_redirects_rechecked_and_payloads_bounded(self):
        origin = "https://example.org/path#frag"
        for redirection in ("http://example.org","https://127.0.0.1","/path","https://user@example.org"):
            with patch.object(core,"_HTTPS") as conn:
                conn.return_value.getresponse.return_value = Response(status=302,headers=[("Location",redirection)])
                self.refused("web_fetch",url=origin)
                conn.assert_called_once()
                conn.return_value.close.assert_called_once()
        for response in (
            Response(b"12345"),
            Response(b"12345",headers=[("Content-Length","5")]),
            Response(b"12",headers=[("Content-Length","3")]),
            Response(b"12",headers=[("Content-Length","2"),("Content-Length","2")]),
            Response(b"1",headers=[("Content-Encoding","gzip")]),
            Response(b"1",headers=[("Transfer-Encoding","chunked"),("Content-Length","1")]),
            Response(b"1",mime="image/png"), Response(b"\xff"),
            Response(b"{",mime="application/json"),
        ):
            with patch.object(core,"_HTTPS") as conn:
                conn.return_value.getresponse.return_value = response
                self.refused("web_fetch",url=origin,maxBytes=4)
                self.assertTrue(response.closed)
        with patch.object(core,"_HTTPS") as conn:
            conn.return_value.getresponse.side_effect = [
                Response(status=301,headers=[("Location","https://www.example.org/doc?q=x")]),
                Response(b'{"example":1}',mime="application/example+json; charset=UTF-8")]
            result = self.query("web_fetch",url=origin)
            self.assertEqual(result["json"],dict(example=1))
            self.assertEqual(result["bytes"],13)
            self.assertEqual(len(result["redirects"]),1)
            self.assertEqual([c.args[0] for c in conn.call_args_list],["example.org","www.example.org"])
            calls = conn.return_value.request.call_args_list
            self.assertEqual([c.args for c in calls],[("GET","/path"),("GET","/doc?q=x")])
            self.assertFalse({"Cookie","Authorization"} & calls[-1].kwargs["headers"].keys())

    def test_timeout_prevents_late_connection(self):
        gate = threading.Event()
        finished = threading.Event()
        def late(*_args,**_kwargs):
            gate.wait(3)
            return [(socket.AF_INET,socket.SOCK_STREAM,socket.IPPROTO_TCP,"",("93.184.216.34",443))]
        fetch = core._fetch
        def run(*args):
            try:
                return fetch(*args)
            finally:
                finished.set()
        with patch.object(core.socket,"getaddrinfo",side_effect=late),patch.object(core,"_fetch",side_effect=run):
            try:
                start = time.monotonic()
                result = self.refused("web_fetch",url="https://example.org",timeoutMs=100)
                self.assertIn("timed out",result)
                self.assertLess(time.monotonic()-start,1.5)
            finally:
                gate.set()
                self.assertTrue(finished.wait(2))
        core.socket.socket.assert_not_called()


if __name__ == "__main__":
    unittest.main()

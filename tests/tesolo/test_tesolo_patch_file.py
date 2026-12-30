"""Patch parity and guarded edits in disposable workspaces, with no external services."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import tesolo_core_tools as core


def digest(data):
    return hashlib.sha256(data).hexdigest()


class PatchFile(unittest.TestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home=Path(folder.name)
        self.root=self.home/"project"
        self.root.mkdir()
        self.file=self.root/"sample.txt"
        self.client=core.CoreTools(self.root)

    def call(self,name,*,refuse=False,client=None,**args):
        reply=(client or self.client).call("workspace_"+name,args)
        self.assertEqual(bool(reply.get("isError")),refuse,str(reply)[:120])
        text=reply["content"][0]["text"]
        if refuse:
            self.assertNotIn(str(self.home),text)
            return text
        return json.loads(text)

    def edit(self,old,new,**options):
        return self.call("patch_file",path=self.file.name,oldText=old,newText=new,**options)

    def test_patch_is_separate_from_minimal_and_matches_the_mutation_contract(self):
        self.assertEqual(len(core.TOOLS),8)
        tool=core.PATCH_TOOL
        self.assertNotIn(tool,core.TOOLS)
        self.assertEqual(tool["name"],"workspace_patch_file")
        self.assertEqual(tool["annotations"],dict(title="Patch a workspace file",
            readOnlyHint=False,destructiveHint=True,idempotentHint=False,openWorldHint=False))
        schema=tool["inputSchema"]
        self.assertFalse(schema["additionalProperties"])
        self.assertEqual(schema["required"],["path","oldText","newText"])
        self.assertEqual(set(schema["properties"]),{"path","oldText","newText","expectedSha256"})
        self.assertEqual(schema["properties"]["oldText"]["minLength"],1)
        self.assertEqual(schema["properties"]["expectedSha256"]["pattern"],"^[0-9a-f]{64}$")

    def test_exact_unicode_positions_preserve_line_endings_permissions_and_bytes(self):
        original="abc\r\n😀Xold 🚀\rend"
        expected="abc\r\n😀XΔ\rend"
        self.file.write_bytes(original.encode())
        self.file.chmod(0o740)
        before=self.call("read_file",path=self.file.name)
        result=self.edit("old 🚀","Δ",expectedSha256=before["sha256"])
        self.assertEqual(result,dict(path=self.file.name,bytes=len(expected.encode()),
            previousSha256=digest(original.encode()),sha256=digest(expected.encode()),
            replaced=dict(line=2,column=4,removedCharacters=6,insertedCharacters=1)))
        self.assertEqual(self.file.read_bytes(),expected.encode())
        self.assertEqual(self.file.stat().st_mode&0o777,0o740)
        removed=self.edit("Δ","")
        self.assertEqual(removed["previousSha256"],result["sha256"])
        self.assertEqual(removed["replaced"]["insertedCharacters"],0)
        inserted=self.edit("end","😀")
        self.assertEqual(inserted["replaced"],dict(line=3,column=1,removedCharacters=3,insertedCharacters=2))
        self.assertEqual(self.file.read_bytes(),"abc\r\n😀X\r😀".encode())
        self.assertEqual(list(self.root.iterdir()),[self.file])

    def test_session_receipts_are_scoped_to_explicit_successful_calls(self):
        self.file.write_bytes(b"match")
        other=core.CoreTools(self.root)
        self.call("search",query="match")
        self.client._read_file(self.file.name)
        self.client.read_bytes(self.file.name)
        for _ in range(2):
            message=self.edit("match","replacement",expectedSha256=digest(b"match"),refuse=True)
            self.assertIn("workspace_read_file",message)
        self.call("read_file",path=self.file.name)
        self.edit("match","replacement",client=other,refuse=True)
        self.file.write_bytes(b"match again")
        for options in ({},{"expectedSha256":digest(b"match again")}):
            self.edit("match","changed",refuse=True,**options)
        self.assertEqual(self.file.read_bytes(),b"match again")
        self.call("read_file",path=self.file.name)
        self.edit("match","changed",expectedSha256="0"*64,refuse=True)
        self.edit("match","changed")
        self.assertEqual(self.file.read_bytes(),b"changed again")

    def test_create_receipt_and_overlapping_replacements(self):
        self.assertIn("workspace_write_file",self.edit("a","b",refuse=True))
        info=self.call("write_file",path=self.file.name,content="aaa")
        for old in ("unknown","aa","a"):
            self.edit(old,"new",refuse=True)
        self.assertEqual(self.file.read_bytes(),b"aaa")
        result=self.edit("aaa","",expectedSha256=info["sha256"])
        self.assertEqual(result["bytes"],0)
        self.assertEqual(self.file.read_bytes(),b"")
        self.assertEqual(result["sha256"],digest(b""))

    def test_unsafe_or_malformed_edits_never_mutate(self):
        content=b"\xef\xbb\xbfexample"
        self.file.write_bytes(content)
        self.call("read_file",path=self.file.name)
        for old,new in (("","new"),(1,"new"),("example",None),("example","a\0b"),
                        ("example","\ud800"),("\udfff","edit"),("example","é"*(core.MIB//2))):
            self.edit(old,new,refuse=True)
        for kwargs in ({"unknown":True},{"expectedSha256":"F"*64},{"expectedSha256":None}):
            self.edit("example","updated",refuse=True,**kwargs)
        self.call("patch_file",path=self.file.name,oldText="example",refuse=True)
        self.assertEqual(self.file.read_bytes(),content)
        self.file.chmod(0o400)
        self.edit("example","updated",refuse=True)
        self.file.chmod(0o600)
        self.edit("example","updated")
        self.assertEqual(self.file.read_bytes(),b"\xef\xbb\xbfupdated")
        for data in (b"\xff",b"a\0b",b"x"*(core.MIB+1)):
            self.file.write_bytes(data)
            self.edit("x","y",refuse=True)
            self.assertEqual(self.file.read_bytes(),data)

    def test_reject_links_private_paths_and_workspace_replacement(self):
        outside=self.home/"outside"
        outside.write_bytes(b"text")
        self.file.write_bytes(b"text")
        self.call("read_file",path=self.file.name)
        for name in ("../outside",str(outside),".hidden","file.pem","./sample.txt","folder//file"):
            self.call("patch_file",path=name,oldText="text",newText="change",refuse=True)
        self.file.rename(self.root/"saved")
        self.file.symlink_to(outside)
        self.edit("text","changed",refuse=True)
        self.file.rename(self.root/"link")
        self.file.hardlink_to(outside)
        self.edit("text","changed",refuse=True)
        self.assertEqual(outside.read_bytes(),b"text")
        self.root.rename(self.home/"old")
        self.root.mkdir()
        self.file.write_bytes(b"text")
        self.edit("text","changed",refuse=True)
        self.assertEqual(self.file.read_bytes(),b"text")

    def test_final_validation_and_cancel_clean_up_staged_edits(self):
        self.file.write_bytes(b"first")
        self.call("read_file",path=self.file.name)
        with patch.object(core.os,"fsync",side_effect=lambda _:self.file.write_bytes(b"other")):
            self.edit("first","updated",refuse=True)
        self.assertEqual(self.file.read_bytes(),b"other")
        self.call("read_file",path=self.file.name)
        with patch.object(core.os,"fsync",side_effect=lambda _:self.client.closed.set()):
            self.edit("other","updated",refuse=True)
        self.assertEqual(self.file.read_bytes(),b"other")
        self.assertEqual(list(self.root.iterdir()),[self.file])

    def test_competing_sessions_do_not_overwrite_a_newer_edit(self):
        self.file.write_bytes(b"original")
        clients=[self.client,core.CoreTools(self.root)]
        barrier=threading.Barrier(2,timeout=5)
        def change(index):
            client=clients[index]
            self.call("read_file",client=client,path=self.file.name)
            barrier.wait()
            return client.call("workspace_patch_file",dict(
                path=self.file.name,oldText="original",newText="edit "+str(index)))
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes=list(pool.map(change,range(2)))
        winners=[i for i,res in enumerate(outcomes) if not res.get("isError")]
        self.assertEqual(len(winners),1)
        self.assertEqual(self.file.read_text(),"edit "+str(winners[0]))
        self.assertEqual(list(self.root.iterdir()),[self.file])


if __name__=="__main__":
    unittest.main()

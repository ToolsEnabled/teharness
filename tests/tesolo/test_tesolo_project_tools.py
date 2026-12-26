"""Exercise the portable inspection tools through ToolsEngine without a model."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import tesolo_full_tools as full
import tesolo_tools as tools


class Projects(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)
        self.root = self.base/"book"
        self.root.mkdir()
        self.box = tools.ToolBox(self.root, mode="full", connectors={})
        self.addCleanup(self.box.close)
        self.box.wait()

    def query(self, name, **args):
        response = self.box.call(name,args)
        self.assertFalse(response.get("isError"), str(response)[:100])
        text = self.box.run(tools.CALL, dict(name=name,arguments=args))
        self.assertLessEqual(len(text), tools.TEXT_LIMIT)
        self.assertEqual(text,response["content"][0]["text"])
        return json.loads(text)

    def test_catalog_resolves_every_public_reader(self):
        self.assertEqual(set(full.INDEX), self.box.reader_names)
        for name,item in full.INDEX.items():
            self.assertRegex(name, r"^[a-z][a-z0-9_]{1,39}$")
            self.assertTrue(item["annotations"]["readOnlyHint"])
            self.assertFalse(item["annotations"]["openWorldHint"])
            found = json.loads(self.box.run(tools.FIND,dict(query=name)))
            self.assertEqual(found["total"],1)
            self.assertEqual(found["tools"][0]["inputSchema"],item["inputSchema"])
            self.assertTrue(self.box.call(name, {"unknown":0})["isError"])
        for mode in ("minimal", "off"):
            alt = tools.ToolBox(self.root, mode=mode, connectors={})
            self.addCleanup(alt.close)
            self.assertFalse(alt.reader_names)
            self.assertFalse(set(full.INDEX) & {r["name"] for r in alt.wait()})
            with self.assertRaises(tools.Unavailable):
                alt.call("project_tree",{})

    def test_tree_storage_duplicates_and_digest_skip_unavailable_files(self):
        body = b"Binary\0data"
        (self.root/"assets").mkdir()
        (self.root/"assets/book.bin").write_bytes(body)
        (self.root/"assets/other.bin").write_bytes(b"x"*len(body))
        (self.root/"copy.bin").write_bytes(body)
        (self.root/"notes.txt").write_text("hi")
        (self.root/".notes").write_bytes(body)
        (self.base/"outside").write_bytes(body)
        os.link(self.base/"outside",self.root/"linked")
        (self.root/"pointer").symlink_to(self.base)
        first = self.query("project_tree",depth=1,limit=2)
        self.assertEqual(first["total"],3)
        self.assertEqual(first["nextOffset"],2)
        self.assertEqual(first["atDepthLimit"],1)
        second = self.query("project_tree",depth=1,limit=2,offset=2)
        self.assertEqual([r["path"] for r in first["items"]+second["items"]],["assets","copy.bin","notes.txt"])
        total = self.query("project_storage")
        self.assertEqual(total["bytes"],3*len(body)+2)
        self.assertEqual(total["topFoldersBytes"]["assets/"],2*len(body))
        self.assertEqual(total["topExtensionsBytes"][".bin"],3*len(body))
        self.assertEqual(self.query("project_storage",path="assets")["files"],2)
        self.assertEqual(total["hiddenOrSkipped"],3)
        info = self.query("project_duplicates")
        self.assertEqual(info["hashed"],3)
        self.assertEqual(info["duplicateBytes"],len(body))
        row, = info["items"]
        self.assertEqual({row["path"],row["identicalTo"]},{"copy.bin","assets/book.bin"})
        self.assertEqual(row["sha256"],hashlib.sha256(body).hexdigest())
        self.assertTrue(self.query("file_digest",path="copy.bin",expectedSha256=row["sha256"].upper())["matches"])
        self.assertFalse(self.query("file_digest",path="assets/other.bin",expectedSha256=row["sha256"])["matches"])
        for bad in ("linked","pointer/outside",".notes","../outside","unknown"):
            result = self.box.call("file_digest",dict(path=bad))
            self.assertTrue(result["isError"])
            self.assertNotIn(str(self.base),str(result))

    def test_file_checks_keep_correct_line_numbers_and_page_long_unicode(self):
        content = "\ufeffOne \r\n二\u200b\n"+"🦝"*26_000
        (self.root/"a").write_bytes(content.encode())
        (self.root/"b").write_text("One\nTwo\nThree\n")
        (self.root/"c").write_bytes(b"\xff")
        self.assertFalse(self.query("file_text_health",path="c")["utf8"])
        result = self.query("file_text_health",path="a")
        self.assertTrue(result["mixed"] and result["bom"])
        self.assertFalse(result["finalNewline"])
        self.assertIn("U+200B",[v.get("code") for v in result["items"]])
        x = self.query("file_excerpt",path="a",start=-1)
        y = self.query("file_excerpt",path="a",start=x["nextStart"],column=x["nextColumn"])
        self.assertEqual(x["lines"][0]["line"],3)
        self.assertEqual(x["lines"][0]["text"]+y["lines"][0]["text"],"🦝"*26_000)
        self.assertNotIn("nextStart",y)
        line = '🦝"\\\x01'*5011
        (self.root/"escaped").write_text(line)
        pieces = []
        cursor = 1
        for _ in range(10):
            chunk = self.query("file_excerpt",path="escaped",column=cursor)
            pieces.append(chunk["lines"][0]["text"])
            if "nextColumn" not in chunk:
                break
            self.assertGreater(chunk["nextColumn"],cursor)
            cursor = chunk["nextColumn"]
        self.assertEqual("".join(pieces),line)
        self.assertTrue(self.box.call("file_excerpt",dict(path="a",start=0))["isError"])
        (self.root/"a").write_bytes(b"One\nNew\nThree\n")
        result = self.query("file_compare",before="a",after="b")
        self.assertFalse(result["identical"])
        self.assertIn("-New\n",result["diff"])
        self.assertIn("+Two\n",result["diff"])
        self.assertTrue(self.query("file_compare",before="a",after="a")["identical"])

    def test_extension_cannot_shadow_portable_tool(self):
        with patch.object(tools,"Client") as fake:
            item = full.INDEX["project_tree"]
            fake.return_value.list.return_value={"project_tree":item}
            other = tools.ToolBox(self.root,mode="full",connectors={"extra":{}})
            self.addCleanup(other.close)
            other.wait()
            self.assertIn("extra_project_tree",other.targets)
            self.assertEqual(json.loads(other.run("project_tree",{}))["total"],0)
            fake.return_value.call.assert_not_called()

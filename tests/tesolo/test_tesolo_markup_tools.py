"""Static local document checks run against the same routing used by agents."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tesolo_tools import ToolBox


class Markup(unittest.TestCase):
    def setUp(self):
        scope=tempfile.TemporaryDirectory()
        self.addCleanup(scope.cleanup)
        self.root=Path(scope.name)
        (self.root/"docs").mkdir()
        self.box=ToolBox(self.root,"full",connectors={})
        self.addCleanup(self.box.close)
        self.box.wait()
        self.path="docs/sample"
        self.file=self.root/self.path

    def query(self,name,**args):
        if name!="color_contrast":
            args.update(path=self.path)
        result=self.box.call(name,args)
        self.assertFalse(result.get("isError"),str(result)[:140])
        return json.loads(result["content"][0]["text"])

    def test_markdown_uses_heading_boundaries_and_ignores_fenced_examples(self):
        self.file.write_text("One\n===\n- [x] Done\n## Plan\n- [ ] Next\n"
                             "\x60\x60\x60py\n# Not a heading\n- [ ] Example\n\x60\x60\x60\n"
                             "## Plan\nNotes\n# Title\n~~~html\n<h2>heading</h2>\n")
        sections=self.query("markdown_outline")["items"]
        self.assertEqual([s["anchor"] for s in sections],["one","plan","plan-1","title"])
        self.assertEqual([s["endLine"] for s in sections],[11,9,11,14])
        self.assertEqual(self.query("markdown_section",line=10)["items"],["## Plan","Notes"])
        task, = self.query("markdown_tasks",state="open")["items"]
        self.assertEqual(task,dict(line=5,done=False,heading="Plan",text="Next"))
        self.assertEqual(self.query("markdown_tasks",state="done")["total"],1)
        blocks=self.query("markdown_code_blocks")
        self.assertEqual([b["closed"] for b in blocks["items"]],[True,False])
        self.assertEqual(self.query("markdown_code_blocks",language="PY",block=1)["items"],
                         ["# Not a heading","- [ ] Example"])
        self.assertEqual(self.query("markdown_code_blocks",block=2)["items"],["<h2>heading</h2>"])

    def test_markdown_tables_references_and_project_paths(self):
        self.file.write_text("# Here\n| Number | Text |\n| ---: | :--- |\n| 3 | x\\|y |\n\n"
                             "[go](#here) [lost](#elsewhere) ![figure][fig] [bad][none]\n"
                             "[fig]: ../cover.png\n[external](https://user:private@example.org/book?q=private)\n"
                             "[cross](../../outside) [missing](other.txt)\n")
        (self.root/"cover.png").write_bytes(b"\x00")
        table=self.query("markdown_tables")
        self.assertEqual(table["columns"],["Number","Text"])
        self.assertEqual(table["items"][0]["cells"],["3","x|y"])
        with patch("socket.getaddrinfo",side_effect=AssertionError("Unexpected network operation")):
            links=self.query("markdown_links")["items"]
        self.assertEqual([l["status"] for l in links],["current document","missing anchor","file",
                         "undefined reference","external","not accessible","missing"])
        self.assertNotIn("private",str(links))

    def test_html_ignores_hidden_controls_and_never_submits_forms(self):
        self.file.write_text("""<!doctype html><html lang="en"><title>Review</title>
            <meta name="description" content="Sample"><link rel="canonical" href="/sample">
            <main><h1 id="home">Alpha <em>Beta</em></h1><h3 id="other">Part</h3>
            <form method="post">
              <label for="field">Name</label><input id="field" required value="private">
              <input type="hidden" value="private"><textarea aria-label="Text">private</textarea>
              <div hidden><button></button></div>
              <button aria-label="Go"></button><button></button>
              <button aria-labelledby="unassigned">Save</button></form>
            <script>document.write('<button>private</button>')</script>
            <a href="#home">Contents</a><img src="picture.png">
            <i id="other"></i>
            <table><tr><th>Header<th>Size<tr><td colspan="2">Large</table>
            </main></html>""")
        structure=self.query("html_outline")
        self.assertEqual(structure["items"][1]["text"],"Alpha Beta")
        self.assertEqual(structure["language"],"en")
        meta=self.query("html_metadata")
        self.assertEqual(meta["items"][1]["content"],"Sample")
        issues=[i["reason"] for i in self.query("html_accessibility")["items"]]
        self.assertCountEqual(issues,["Skipped heading level","Check the accessible name of this control",
                              "Unresolved aria-labelledby reference","Image has no alt attribute","Duplicate id"])
        forms=self.query("html_forms")
        self.assertNotIn("private",str(forms))
        self.assertEqual(forms["items"][0]["method"],"post")
        self.assertTrue(forms["items"][1]["required"])
        self.assertEqual(forms["items"][1]["label"],"Name")
        self.assertEqual([l["status"] for l in self.query("html_links")["items"]],
                         ["site root","current document","missing"])
        table=self.query("html_tables")["items"]
        self.assertEqual([c["text"] for c in table[0]["cells"]],["Header","Size"])
        self.assertEqual(table[1]["cells"][0]["colspan"],"2")

    def test_numeric_contrast_and_palette(self):
        self.file.write_text('/* #ffc */\n:root { --ink:#abc; --paper:#FFFFFFFF; }\n'
                             '#fff { color:#aabbcc; background:url(#fff); content:"#fe0"; }\n')
        palette=self.query("css_palette")["items"]
        self.assertEqual(len(palette),2)
        self.assertEqual(palette[0],dict(color="#aabbcc",count=2,lines=[2,3],variables=["--ink"]))
        self.assertEqual(palette[1]["color"],"#ffffff")
        bw=self.query("color_contrast",foreground="#000",background="#fff")
        self.assertEqual(bw["ratio"],21)
        self.assertTrue(bw["normalText"]["AAA"])
        level=self.query("color_contrast",foreground="#777",background="#ffffff")
        self.assertFalse(level["normalText"]["AA"])
        self.assertTrue(level["largeText"]["AA"])
        dim=self.query("color_contrast",foreground="#0000",background="#fff")
        self.assertEqual(dim["ratio"],1)
        reject=self.box.call("color_contrast",dict(foreground="#fff",background="#fff0"))
        self.assertTrue(reject["isError"])

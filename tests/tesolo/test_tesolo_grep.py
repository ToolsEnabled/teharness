"""Local synthetic workspace tests for TESolo grep."""
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from tesolo_core_tools import CoreTools, MIB, Refused
import tesolo_grep as grep
from tesolo_workspace_tools import _result


class Grep(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.core = CoreTools(self.root)

    def put(self, path, data):
        dest = self.root / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data.encode() if isinstance(data, str) else data)
        return dest

    def find(self, pattern, **kwargs):
        row = grep.search(self.core, pattern=pattern, **kwargs)
        before = json.dumps(row, sort_keys=True)
        encoded = _result(row)["content"][0]["text"]
        self.assertEqual(json.dumps(json.loads(encoded), sort_keys=True), before)
        self.assertLessEqual(len(encoded), 23000)
        return row

    def test_schema_glob_regex_unicode_and_context(self):
        self.assertTrue(grep.SPEC["annotations"]["readOnlyHint"])
        self.put("src/main.py", "head\r\n漢字 abc123\nfooter\n")
        self.put("src/lib/worker.py", "abc123")
        self.put("other/main.py", "abc123")
        self.put("src/noncode.txt", "abc123")
        row = self.find(r"ABC\d+", ignoreCase=True, include="src/**/*.py", context=2)
        self.assertEqual({h["path"] for h in row["matches"]}, {"src/main.py", "src/lib/worker.py"})
        hit = next(h for h in row["matches"] if h["path"] == "src/main.py")
        self.assertEqual((hit["line"], hit["column"]), (2, 4))
        self.assertEqual(hit["before"], [{"line":1, "text":"head"}])
        self.assertEqual(hit["after"], [{"line":3, "text":"footer"}])
        self.assertEqual(self.find("ABC", path="src")["matches"], [])
        self.assertEqual(len(self.find("abc", path="src", include="*.py")["matches"]), 2)

    def test_literal_and_multiline(self):
        self.put("note", "intro\rline .+ ?\r\nnext\nlast\r\n")
        self.assertEqual(self.find(".+ ?", literal=True, path="note")["matches"][0]["column"], 6)
        hit = self.find(r"^line.*next$", path="note", multiline=True, context=1)["matches"][0]
        self.assertEqual((hit["line"],hit["endLine"],hit["after"][0]["line"]), (2,3,4))
        self.assertEqual(hit["endText"], "next")
        self.assertFalse(self.find(r"^line.*next$", path="note")["matches"])
        self.assertEqual(len(self.find("?\nnext", literal=True, multiline=True)["matches"]), 1)
        final = self.find("last\n", literal=True, multiline=True, context=1)["matches"]
        self.assertEqual(final[0]["line"], 4)
        self.assertFalse(final[0]["after"])
        self.assertEqual(len(self.find("^", multiline=True)["matches"]), 4)

    def test_stable_offset_and_exact_limit(self):
        for name in ("z", "a", "b/sub"):
            self.put(name, "hit hit\nmiss\nhit\n")
        first = self.find("hit", limit=3)
        self.assertEqual(first["nextOffset"], 3)
        self.assertTrue(first["truncated"])
        second = self.find("hit", limit=3, offset=first["nextOffset"])
        self.assertNotIn("nextOffset", second)
        self.assertFalse(second["truncated"])
        self.assertEqual(first["matches"]+second["matches"], self.find("hit")["matches"])
        self.assertEqual(self.find("hit", offset=6)["matches"], [])

    def test_long_lines_and_capped_context_continue_without_dropping_results(self):
        self.put("large", ("\x02"*900 + "target\n") * 37)
        lines = []
        offset = 0
        while offset < 37:
            row = self.find("target", context=8, offset=offset)
            self.assertTrue(row["matches"])
            hit = row["matches"][0]
            self.assertTrue(hit["textTruncated"])
            self.assertIn("target", hit["text"])
            self.assertEqual(hit["column"], 901)
            lines.extend(h["line"] for h in row["matches"])
            if not row["truncated"]:
                break
            self.assertIn("output", row["truncationReasons"])
            self.assertGreater(row["nextOffset"], offset)
            offset = row["nextOffset"]
        self.assertEqual(lines, list(range(1, 38)))

    def test_hidden_linked_binary_and_oversize(self):
        visible = self.put("public", "visible")
        for name in (".hidden", "x/.private", "private.env", "credentials", "x/id_rsa"):
            self.put(name, "hidden")
        self.put("binary", b"hidden\x00")
        self.put("bad", b"hidden\xff")
        self.put("large", b"hidden" + b"x"*MIB)
        linked = self.put("linked", "hidden")
        os.link(linked, self.root / "duplicate")
        (self.root / "alias").symlink_to(visible)
        (self.root / "cycle").symlink_to(self.root)
        self.assertEqual([m["path"] for m in self.find(".")["matches"]], ["public"])
        for bad in ("../outside", ".hidden", "credentials", "private.env", "linked", "bad",
                    "binary", "large", "alias", "cycle/public", "/absolute"):
            with self.assertRaises((OSError, Refused)):
                self.find(".", path=bad)

    def test_invalid_and_backtracking_regex(self):
        self.put("sample", "a" * 3000 + "!")
        with self.assertRaisesRegex(Refused, "Invalid regular"):
            self.find("[")
        for args in ({"pattern":""}, {"pattern":"x","context":-1}, {"pattern":"x","limit":True}):
            with self.assertRaises(Refused):
                grep.search(self.core, **args)
        with patch.object(grep, "_REGEX_SECONDS", .25):
            start = time.monotonic()
            with self.assertRaisesRegex(Refused, "too long"):
                self.find("(a+)+$")
            self.assertLess(time.monotonic()-start, 2)
        self.assertEqual(len(self.find("a")["matches"]), 1)

    def test_closed_during_regex_is_respected(self):
        self.put("sample", "a" * 4000 + "!")
        timer = threading.Timer(.08, self.core.closed.set)
        timer.start()
        try:
            start = time.monotonic()
            with self.assertRaisesRegex(Refused, "closed"):
                self.find("(a+)+$")
            self.assertLess(time.monotonic()-start, .8)
        finally:
            timer.cancel()
            timer.join()

    def test_scan_limit_does_not_promise_more_matches(self):
        self.put("a", "x")
        self.put("b", "x")
        with patch.object(grep, "_MAX_FILES", 1):
            result = self.find("missing")
            self.assertEqual(result["truncationReasons"], ["maxFiles"])
            self.assertNotIn("nextOffset", result)

    def test_byte_budget_includes_skipped_binary_files(self):
        self.put("binary", b"\x00\x01\x02\x03")
        self.put("later", "text")
        with patch.object(grep, "_MAX_TOTAL", 7):
            row = self.find("text")
            self.assertEqual(row["truncationReasons"], ["maxTotalBytes"])
            self.assertEqual(row["searchedFiles"], 0)
            self.assertFalse(row["matches"])
            self.assertNotIn("nextOffset", row)

"""Offline tests against an isolated, real CoreTools workspace."""
import csv
import hashlib
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import tesolo_core_tools as core
import tesolo_table_tools as data


class TableTest(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.core = core.CoreTools(self.root)
        self.tools = {spec["name"]: spec for spec in data.TOOLS}
        self.put("base.csv", "id,team,x,y,day\n"
                 "a,blue,1,3,2024-02-28\nb,red,2,5,2024-03-02\n"
                 "c,red,3,7,2024-03-02\nd,blue,-,9,\ne,,5,11,2024-03-01\n")
        self.put("doc.json", '{"a/b":{"~tasks":[{"id":1},{"id":2,"flag":true},null]},"empty":[], "":0}')

    def put(self, name, value):
        (self.root / name).write_bytes(value.encode("utf-8"))

    def use(self, name, path=None, **args):
        path = path or ("base.csv" if name.startswith("table_") else "doc.json")
        args = core._check(name, dict(path=path, **args), self.tools)
        result = data.call(self.core, name, args)
        self.assertEqual(result["path"], path)
        self.assertLessEqual(len(json.dumps(result, allow_nan=False)), 20000)
        self.assertEqual(result["sha256"], hashlib.sha256((self.root / path).read_bytes()).hexdigest())
        return result

    def test_contract(self):
        self.assertEqual(len(self.tools), 22)
        self.assertEqual(len(self.tools), len(data.TOOLS))
        for name, spec in self.tools.items():
            self.assertRegex(name, r"^(?:table|json)_[a-z_]+$")
            self.assertLess(len(name), 40)
            self.assertTrue(spec["annotations"]["readOnlyHint"])
            self.assertFalse(spec["annotations"]["openWorldHint"])
            self.assertFalse(spec["inputSchema"]["additionalProperties"])
            for field in spec["inputSchema"]["properties"].values():
                self.assertIn(field["type"], ("string", "boolean", "integer"))
        for args in ({"limit": True}, {"firstRow": 0}, {"limit": 101}, {"unsupported": ""}):
            with self.assertRaises(core.Refused):
                self.use("table_range", **args)
        with self.assertRaises(core.Refused):
            self.use("table_convert_preview", format="other")

    def test_schema(self):
        result = self.use("table_schema")
        self.assertEqual(result["rowCount"], 5)
        columns = {r["column"]: r for r in result["items"]}
        self.assertEqual(columns["x"]["inferred"], "mixed")
        self.assertEqual(columns["x"]["counts"], {"integer": 4, "text": 1})
        self.assertEqual(columns["day"]["inferred"], "date")
        self.put("ragged.json", '[{"k":true, "v":1}, {"v":1.5}, {"k":null}]')
        cols = self.use("table_schema", "ragged.json")["items"]
        self.assertEqual(cols[0]["counts"], {"boolean": 1, "missing": 2})
        self.assertEqual(cols[1]["inferred"], "number")

    def test_range(self):
        self.put("ragged.tsv", '\ufeffx\tx\t\r\n"line\nbreak"\t"a""b"\t3\r\none\ttwo\t4\r\n')
        rows = self.use("table_range", "ragged.tsv", columnCount=2, limit=1)
        self.assertEqual(rows["columns"], ["x", "x_2"])
        self.assertEqual(rows["items"], [{"sourceRow": 2, "cells": ["line\nbreak", 'a"b']}])
        self.assertTrue(rows["warnings"])
        self.assertTrue(rows["moreColumns"])
        more = self.use("table_range", "ragged.tsv", firstRow=rows["nextRow"], firstColumn=3)
        self.assertEqual(more["items"], [{"sourceRow": 4, "cells": ["4"]}])
        self.assertEqual(more["columns"], ["column_3"])

    def test_filter(self):
        first = self.use("table_filter", column="x", operator="gte", value="2", limit=2)
        self.assertEqual(first["matched"], 3)
        last = self.use("table_filter", column="x", operator="gte", value="2", offset=first["nextOffset"])
        self.assertEqual(last["items"][0]["sourceRow"], 6)
        self.assertEqual(self.use("table_filter", column="id", value=".*", operator="contains")["matched"], 0)
        self.assertEqual(self.use("table_filter", column="team", value="red")["matched"], 2)
        with self.assertRaises(core.Refused):
            self.use("table_filter", column="x", operator="gt", value="NaN")

    def test_summary(self):
        report = self.use("table_summary", column="x")
        self.assertEqual((report["numeric"], report["nonNumeric"]), (4, 1))
        self.assertEqual((report["mean"], report["median"], report["sum"]), (2.75, 2.5, 11))
        self.assertEqual((report["q1"], report["q3"]), (1.75, 3.5))
        self.assertAlmostEqual(report["sampleDeviation"], (8.75 / 3) ** .5)
        self.put("extreme.csv", "n\n1e308\n1e308\n1e309\nInfinity\n")
        report = self.use("table_summary", "extreme.csv", column="n")
        self.assertEqual(report["nonNumeric"], 2)
        self.assertIsInstance(report["sum"], str)
        self.assertEqual(report["sampleDeviation"], 0)

    def test_frequencies(self):
        report = self.use("table_frequencies", column="team")
        self.assertEqual((report["missing"], report["distinct"]), (1, 2))
        self.assertEqual(report["items"], [{"value": "blue", "count": 2}, {"value": "red", "count": 2}])

    def test_key_violations(self):
        check = self.use("table_key_violations", column="team", secondColumn="day")
        self.assertEqual((check["duplicateKeys"], check["missing"]), (1, 2))
        self.assertEqual(check["items"][0]["firstRow"], 3)
        self.assertEqual(check["items"][0]["sourceRow"], 4)
        self.assertTrue(self.use("table_key_violations", column="id")["unique"])

    def test_missing(self):
        report = self.use("table_missing", marker="-")
        self.assertEqual((report["affectedRows"], report["missingCells"]), (2, 3))
        self.assertEqual([c["missing"] for c in report["items"]], [0, 1, 1, 0, 1])

    def test_correlation(self):
        report = self.use("table_correlation", column="x", otherColumn="y")
        self.assertEqual((report["pairs"], report["pearson"], report["excluded"]), (4, 1, 1))
        self.put("values.tsv", "a\tb\n1\t1\n1\t2\n")
        constant = self.use("table_correlation", "values.tsv", column="a", otherColumn="b")
        self.assertIsNone(constant["pearson"])
        self.assertIn("constant", constant["reason"])

    def test_group_by(self):
        result = self.use("table_group_by", column="team", valueColumn="x")
        self.assertEqual(result["missingGroup"], 1)
        self.assertEqual(result["items"][0]["numeric"], 1)
        self.assertEqual(result["items"][1], dict(group="red", count=2, sum=5, numeric=2, mean=2.5))

    def test_pivot(self):
        result = self.use("table_pivot", rowColumn="team", column="day")
        self.assertEqual(result["excluded"], 2)
        self.assertEqual(result["rowLabels"], ["red", "blue"])
        self.assertEqual(result["counts"], [[2, 0], [0, 1]])
        self.assertTrue(self.use("table_pivot", rowColumn="team", column="day", limit=1)["truncated"])

    def test_join_check(self):
        self.put("other.jsonl", '{"key":"red"}\n{"key":"red"}\n{"key":"green"}\n{"key":null}\n')
        result = self.use("table_join_check", column="team", otherColumn="key", otherPath="other.jsonl")
        self.assertEqual(result["innerRows"], 4)
        self.assertEqual(result["manyToManyKeys"], 1)
        self.assertEqual(result["left"]["unmatchedRows"], 3)
        self.assertEqual(result["right"]["missingKeys"], 1)
        self.assertEqual(result["unmatched"]["items"][0]["key"], "blue")

    def test_compare(self):
        self.put("next.tsv", "key\tx\tmore\na\t1\tok\nb\t10\tok\nf\t9\tnew\n")
        result = self.use("table_compare", column="id", otherColumn="key", otherPath="next.tsv")
        self.assertEqual((result["changed"], result["removed"], result["added"]), (1, 3, 1))
        self.assertEqual(result["items"][0]["examples"][0], {"column":"x", "before":"2", "after":"10"})
        self.assertEqual(result["addedColumns"], ["more"])
        self.assertEqual(result["removedColumns"], ["team", "y", "day"])
        with self.assertRaises(core.Refused):
            self.use("table_compare", column="team", otherPath="base.csv")

    def test_invalid_rows(self):
        self.put("bad.csv", 'n,k\n4,ok\n5\n,blank\n1.2,decimal\n"unterminated\n')
        result = self.use("table_invalid_rows", "bad.csv", column="n", expected="integer", requiredValue=True)
        self.assertEqual(result["invalid"], 4)
        self.assertEqual([r["sourceRow"] for r in result["items"]], [3, 4, 5, 6])
        self.assertFalse(result["complete"])
        self.assertEqual(result["invalidRecords"], 2)
        with self.assertRaises(core.Refused):
            self.use("table_join_check", column="id", otherColumn="n", otherPath="bad.csv")

    def test_convert_preview(self):
        self.put("sample.jsonl", '{"text":"a,b\\n\\"quoted\\"","n":7}\n{"n":9}\n')
        result = self.use("table_convert_preview", "sample.jsonl", format="csv")
        rows = list(csv.reader(io.StringIO(result["preview"])))
        self.assertEqual(rows, [["text", "n"], ['a,b\n"quoted"', "7"], ["", "9"]])
        converted = self.use("table_convert_preview", format="json", limit=2)
        self.assertEqual(len(json.loads(converted["preview"])), 2)
        self.assertTrue(converted["truncated"])
        self.assertEqual(self.use("table_convert_preview", format="tsv")["preview"].count("\t"), 24)
        self.assertEqual(len(self.use("table_convert_preview", format="jsonl")["preview"].splitlines()), 5)

    def test_date_gaps(self):
        result = self.use("table_date_gaps", column="day")
        self.assertEqual(result["items"], [dict(start="2024-02-29", end="2024-02-29", days=1)])
        self.assertEqual((result["outOfOrder"], result["repeats"], result["excluded"]), (1, 1, 1))
        self.put("span.csv", "day\n0001-01-01\n9999-12-31\n")
        self.assertGreater(self.use("table_date_gaps", "span.csv", column="day")["missingDays"], 3600000)

    def test_validate(self):
        self.put("lines.ndjson", '{"id":1}\n\n{bad}\n{"k":1, "k":2}\nnull\n')
        check = self.use("json_validate", "lines.ndjson")
        self.assertFalse(check["valid"])
        self.assertEqual(check["parsed"], 2)
        self.assertEqual([issue["sourceRow"] for issue in check["items"]], [3, 4])
        partial = self.use("table_range", "lines.ndjson")
        self.assertFalse(partial["complete"])
        self.assertEqual(partial["rowCount"], 1)
        with self.assertRaises(core.Refused):
            self.use("json_pointer", "lines.ndjson", pointer="/0")
        for raw in ("", "NaN", "Infinity", "1e999", "1e-" + "9"*80, "0" * 400, '"\\udc00"', "[] []"):
            self.put("bad.json", raw)
            self.assertFalse(self.use("json_validate", "bad.json")["valid"], raw)
        self.assertTrue(self.use("json_validate")["valid"])

    def test_pointer(self):
        read = self.use("json_pointer", pointer="/a~1b/~0tasks/1/flag")
        self.assertIs(read["value"], True)
        self.assertEqual(self.use("json_pointer", pointer="/")["value"], 0)
        for pointer in ("a", "/absent", "/a~1b/~0tasks/01", "/a~1b/~0tasks/-1", "/~", "/~2"):
            with self.assertRaises(core.Refused):
                self.use("json_pointer", pointer=pointer)
        self.put("lines.jsonl", '\ufeff{"id":1}\n{"id":2}\n')
        self.assertEqual(self.use("json_pointer", "lines.jsonl", pointer="/1/id")["value"], 2)

    def test_keys(self):
        part = self.use("json_keys", limit=2)
        self.assertEqual(part["items"], ["a/b", "empty"])
        self.assertEqual(self.use("json_keys", offset=part["nextOffset"])["items"], [""])
        with self.assertRaises(core.Refused):
            self.use("json_keys", pointer="/empty")

    def test_shape(self):
        report = self.use("json_shape", pointer="/a~1b/~0tasks")
        self.assertEqual(report["types"], {"object": 2, "null": 1})
        self.assertEqual(report["items"][1], dict(key="flag", present=1, missing=1, types={"boolean": 1}))

    def test_flatten(self):
        items = self.use("json_flatten")["items"]
        self.assertEqual(items[0], dict(pointer="/a~1b/~0tasks/0/id", type="number", value=1))
        self.assertEqual([item["pointer"] for item in items[-2:]], ["/empty", "/"])
        self.assertEqual(items[-2]["type"], "array")

    def test_diff(self):
        self.put("old.json", '{"v":[1,false,"x"],"a":1}')
        self.put("new.json", '{"b":1, "v":[true,false,"a",2]}')
        diff = self.use("json_diff", "old.json", otherPath="new.json", limit=2)
        self.assertEqual((diff["changed"], diff["added"], diff["removed"]), (2, 2, 1))
        self.assertEqual([x["pointer"] for x in diff["items"]], ["/v/0", "/v/2"])
        self.assertEqual(self.use("json_diff", "old.json", otherPath="new.json",
                                  offset=diff["nextOffset"])["items"][0]["pointer"], "/v/3")
        self.put("new.json", '{"a":1,"v":[1.0,false,"x"]}')
        self.assertTrue(self.use("json_diff", "old.json", otherPath="new.json")["equal"])

    def test_find(self):
        items = self.use("json_find_key", key="id")["items"]
        self.assertEqual([item["value"] for item in items], [1, 2])
        self.assertEqual(self.use("json_find_key", key="0")["items"], [])

    def test_decimal_precision(self):
        raw = "9007199254740993.00001"
        self.put("precise.json", raw)
        self.put("rounded.json", "9007199254740993")
        result = self.use("json_pointer", "precise.json", pointer="")
        self.assertEqual(result["value"], raw)
        self.assertEqual(result["type"], "number")
        self.assertTrue(result["warnings"])
        diff = self.use("json_diff", "precise.json", otherPath="rounded.json")
        self.assertEqual(diff["changed"], 1)

    def test_reader_is_the_only_access(self):
        with patch.object(self.core, "_read_file", wraps=self.core._read_file) as reader:
            self.use("table_compare", column="id", otherPath="base.csv")
            self.assertEqual(reader.call_count, 2)
        self.put(".hidden", "{}")
        (self.root / "link").symlink_to("base.csv")
        self.put("huge", "x" * (1024 * 1024 + 1))
        for path in (".hidden", "link", "../file", "/outside", "missing", "huge"):
            with self.assertRaises(core.Refused):
                self.use("json_validate", path)
            with self.assertRaises(core.Refused):
                self.use("table_join_check", column="id", otherPath=path)
        self.core.closed.set()
        with self.assertRaises(core.Refused):
            self.use("table_schema")

    def test_incomplete_sources_are_visible(self):
        self.put("big.csv", "id\n" + "".join(f"{i}\n" for i in range(25000)))
        values = self.use("table_schema", "big.csv")
        self.assertFalse(values["complete"])
        self.assertEqual(values["rowCount"], 10000)
        self.assertTrue(values["warnings"])
        self.assertIsNone(self.use("table_key_violations", "big.csv", column="id")["unique"])
        for raw in ("[" * 42 + "]" * 42, "[0" + ",0" * 70000 + "]"):
            self.put("big.json", raw)
            check = self.use("json_validate", "big.json")
            self.assertIsNone(check["valid"])
            self.assertFalse(check["complete"])
            with self.assertRaises(core.Refused):
                self.use("json_flatten", "big.json")

    def test_long_values_and_budget(self):
        self.put("big.json", json.dumps(["🥁" * 1100] * 32, ensure_ascii=False))
        self.assertTrue(self.use("json_pointer", "big.json", pointer="")["truncated"])
        output = self.use("json_flatten", "big.json", limit=100)
        self.assertTrue(output["truncated"])
        self.assertTrue(output["items"][0]["value"]["truncated"])
        self.assertEqual(output["nextOffset"], len(output["items"]))
        self.put("wide.csv", "x\n" + "a" * 16000)
        with self.assertRaises(core.Refused):
            self.use("table_convert_preview", "wide.csv", format="csv")
        self.assertTrue(self.use("table_range", "wide.csv")["items"][0]["cells"][0]["truncated"])


if __name__ == "__main__":
    unittest.main()

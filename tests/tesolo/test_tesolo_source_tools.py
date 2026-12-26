"""Read-only source analysis tests. Fixtures never load or execute project code."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import tesolo_core_tools as core
import tesolo_source_tools as source


INDEX = {item["name"]: item for item in source.TOOLS}
SAMPLE = '''"""Module documentation."""
from __future__ import annotations
import os as local_os
from .dep import one as bound
from another import unused
from . import exported
__all__ = ["exported", "Client", "make", "_visible"]

class Base:
    def run(self):
        pass

class Client(Base):
    """A client."""
    field: int
    async def run(self, limit: int, /, *, key="omitted-value") -> None:
        async with connect() as stream:
            async for piece in stream:
                await process(piece)
        try:
            raise ValueError("omitted-value") from None
        except (ValueError, TypeError):
            raise

def make(size: int, /, *items: str, option=False, **kwargs) -> list[str]:
    """Factory."""
    def inner(bound):
        return bound()
    local_os.getcwd()
    local_os.getcwd()
    return bound(size)

def _visible():
    return 1

def _hidden():
    return 2

raise AssertionError("Project code must stay inactive")
'''


class SourceTools(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory()
        self.addCleanup(sandbox.cleanup)
        self.root = Path(sandbox.name)
        self.core = core.CoreTools(self.root)

    def put(self, path, content):
        item = self.root / path
        item.parent.mkdir(parents=True, exist_ok=True)
        item.write_text(content, encoding="utf8")

    def invoke(self, name, **args):
        checked = core._check(name, args, INDEX)
        result = source.call(self.core, name, checked)
        encoded = json.dumps(result, allow_nan=False)
        self.assertLessEqual(len(encoded), 24000)
        self.assertNotIn("omitted-value", encoded)
        self.assertNotIn(str(self.root), encoded)
        return result

    def file(self, name, **args):
        return self.invoke("python_" + name, path="sample.py", **args)

    def test_catalog_is_unique_read_only_and_validated(self):
        self.assertIsInstance(source.TOOLS, tuple)
        self.assertEqual(len(source.TOOLS), len(INDEX))
        self.assertTrue(set(core.INDEX).isdisjoint(INDEX))
        for name, spec in INDEX.items():
            self.assertRegex(name, "^(source|python)_[a-z_]+$")
            self.assertLess(len(name), 40)
            self.assertTrue(spec["annotations"]["readOnlyHint"])
            self.assertFalse(spec["annotations"]["openWorldHint"])
            self.assertFalse(spec["inputSchema"]["additionalProperties"])
            self.assertTrue(spec["description"])
        for args in ({"path": "a", "limit": 0}, {"path": "a", "publicOnly": 0},
                     {"path": "a", "extra": True}, {}, {"path": "a", "offset": True}):
            with self.assertRaises(core.Refused):
                self.invoke("python_signatures", **args)
        for name, args in (("unavailable", {}), ("python_syntax", {"path": None}),
                           ("python_dependents", [])):
            with self.assertRaises(core.Refused):
                source.call(self.core, name, args)

    def test_syntax_report_valid_invalid_and_bom(self):
        self.put("sample.py", "\ufeff" + SAMPLE)
        result = self.file("syntax")
        self.assertTrue(result["valid"])
        self.assertIsNone(result["error"])
        self.assertEqual(len(result["sha256"]), 64)
        self.put("sample.py", "x = 1\ndef broken(:\n    pass\n")
        result = self.file("syntax")
        self.assertFalse(result["valid"])
        self.assertEqual(result["error"]["line"], 2)
        self.assertEqual(result["error"]["kind"], "SyntaxError")
        with self.assertRaisesRegex(core.Refused, "python_syntax"):
            self.file("signatures")

    def test_aliases_scope_shadowing_and_explicit_exports(self):
        self.put("sample.py", SAMPLE)
        imports = {r["binding"]: r for r in self.file("imports")["rows"]}
        self.assertEqual(imports["bound"]["module"], ".dep")
        self.assertEqual(imports["bound"]["member"], "one")
        self.assertEqual(imports["local_os"]["scope"], "<module>")
        rows = {r["binding"]: r for r in self.file("import_usage")["rows"]}
        self.assertEqual(rows["bound"]["reads"], 1)
        self.assertEqual(rows["unused"]["reads"], 0)
        self.assertEqual(rows["local_os"]["reads"], 2)
        self.assertTrue(rows["annotations"]["directive"])
        self.assertTrue(rows["exported"]["explicitlyExported"])

    def test_python_signatures_and_public_only(self):
        self.put("sample.py", SAMPLE)
        result = self.file("signatures", publicOnly=True)
        self.assertEqual(result["exports"], "explicit")
        rows = {row["name"]: row for row in result["rows"]}
        self.assertEqual(set(rows), {"Client", "Client.run", "make", "_visible"})
        self.assertEqual(rows["Client.run"]["kind"], "method")
        self.assertEqual(rows["Client.run"]["signature"],
                         "async def run(self, limit: int, /, *, key=…) -> None")
        self.assertEqual(rows["make"]["signature"],
                         "def make(size: int, /, *items: str, option=…, **kwargs) -> list[str]")
        full = self.file("signatures")
        self.assertIn("make.inner", [r["name"] for r in full["rows"] if not r["public"]])

    def test_api_diff_ignores_line_numbers_and_body_changes(self):
        self.put("sample.py", SAMPLE)
        new = ("\n" + SAMPLE.replace("return 1", "return 9").replace('key="omitted-value"', 'key="new"')
               .replace("from . import exported", "from .other import exported")
               .replace('"make",', '"fresh",') + "\ndef fresh(x): ...\n")
        self.put("after.py", new)
        result = self.file("api_diff", after="after.py")
        self.assertEqual({r["name"]: r["change"] for r in result["rows"]},
                         {"make": "removed", "fresh": "added", "exported": "changed", "Client.run": "changed"})
        self.assertEqual(next(r["differences"] for r in result["rows"] if r["name"] == "Client.run"),
                         ["defaults"])
        self.assertEqual(result["after"]["path"], "after.py")
        self.assertEqual(self.file("api_diff", after="sample.py")["total"], 0)

    def test_documentation_and_annotation_coverage(self):
        self.put("sample.py", SAMPLE)
        docs = self.file("doc_coverage")
        self.assertEqual((docs["covered"], docs["possible"]), (3, 5))
        self.assertLess(docs["total"], self.file("doc_coverage", publicOnly=False)["total"])
        hints = self.file("annotation_coverage")
        rows = {r["name"]: r for r in hints["rows"]}
        self.assertEqual(rows["Client.run"]["missing"], ["key"])
        self.assertEqual(rows["make"]["missing"], ["option", "kwargs"])
        self.assertTrue(rows["Client.run"]["returnAnnotated"])
        self.assertEqual((hints["covered"], hints["possible"]), (5, 9))

    def test_lexical_call_graph_and_inheritance(self):
        self.put("sample.py", SAMPLE)
        calls = {(r["caller"], r["callee"]): r for r in self.file("call_graph")["rows"]}
        self.assertEqual(calls["make", "local_os.getcwd"]["count"], 2)
        self.assertEqual(calls["make", "bound"]["count"], 1)
        self.assertIn(("make.inner", "bound"), calls)
        classes = {r["name"]: r for r in self.file("class_hierarchy")["rows"]}
        self.assertEqual(classes["Client"]["overrides"], ["run"])
        self.assertEqual(classes["Client"]["annotatedFields"], 1)
        self.assertEqual(classes["Client"]["bases"], ["Base"])

    def test_complexity_separates_functions_and_counts_branches(self):
        self.put("sample.py", """def wrap(a,b):
    def nested(x):
        return x if x else 0
    if a and b:
        for x in a:
            if x:
                return x
    return 0
""")
        outer, nested = self.file("complexity")["rows"]
        self.assertEqual((outer["complexity"], outer["nesting"], outer["returns"]), (5, 3, 2))
        self.assertEqual((nested["name"], nested["complexity"]), ("wrap.nested", 2))

    def test_async_streams_and_exception_sites(self):
        self.put("sample.py", SAMPLE + "\nasync def events(it):\n    yield [a async for a in it]\n")
        events = self.file("async_sites")["rows"]
        self.assertEqual({r["kind"] for r in events},
                         {"async def", "await", "async for", "async with", "async yield"})
        self.assertEqual(next(r["target"] for r in events if r["kind"] == "await"), "process(…)")
        rows = self.file("exception_flow")["rows"]
        self.assertEqual([r["kind"] for r in rows], ["raise from", "except", "re-raise", "raise"])
        self.assertEqual(rows[1]["target"], "ValueError, TypeError")

    def graph_fixture(self):
        self.put("src/pkg/__init__.py", "from . import a\n")
        self.put("src/pkg/a.py", "from .b import run\nimport json, external_lib.helpers\n")
        self.put("src/pkg/b.py", "import pkg.c\n")
        self.put("src/pkg/c.py", "from pkg import a as local\n")
        self.put("src/pkg/solo.py", "import pkg.solo\n")
        self.put("src/pkg/__main__.py", "from . import a\n")
        self.put("main.py", 'from pkg.a import run\nif "__main__" == __name__:\n    run()\n')
        self.put("test_main.py", '''from unittest import TestCase
from pkg import b
import pytest

@pytest.mark.parametrize("item", [1])
async def test_parse(item):
    pass

class Checks(TestCase):
    @skipIf(False, "omitted-value")
    def testWorks(self):
        pass

class TestThings:
    def test_one(self):
        pass

def factory():
    def test_inner():
        pass
''')

    def test_dependency_graph_resolves_src_and_relative_imports(self):
        self.graph_fixture()
        result = self.invoke("python_dependency_graph")
        self.assertTrue(result["scan"]["complete"])
        self.assertEqual(result["scan"]["files"], 8)
        self.assertEqual({(r["module"], r["imports"]) for r in result["rows"]},
                         {("pkg", "pkg.a"), ("pkg.a", "pkg.b"), ("pkg.b", "pkg.c"),
                          ("pkg.c", "pkg.a"), ("pkg.solo", "pkg.solo"), ("pkg.__main__", "pkg.a"),
                          ("main", "pkg.a"), ("test_main", "pkg.b")})
        self.assertEqual(self.invoke("python_dependency_graph", path="src/pkg")["scan"]["files"], 6)

    def test_import_origins_and_unresolved_relative(self):
        self.graph_fixture()
        self.put("src/pkg/relative.py", "from ...outside import foo")
        rows = self.invoke("python_import_origins")["rows"]
        self.assertEqual({r["module"]: r["origin"] for r in rows},
                         {"pkg": "local", "json": "stdlib", "unittest": "stdlib", "pytest": "external",
                          "external_lib": "external", "...outside": "unresolved"})

    def test_cycles_and_reverse_transitive_distances(self):
        self.graph_fixture()
        result = self.invoke("python_import_cycles")
        sizes = {r["module"]: r["size"] for r in result["rows"]}
        self.assertEqual(sizes, {"pkg.a": 3, "pkg.b": 3, "pkg.c": 3, "pkg.solo": 1})
        result = self.invoke("python_dependents", module="pkg.c")
        distances = {r["module"]: r["distance"] for r in result["rows"]}
        self.assertEqual(distances["main"], 3)
        self.assertNotIn("pkg.c", distances)
        direct = self.invoke("python_dependents", module="pkg.c", transitive=False)
        self.assertEqual([r["module"] for r in direct["rows"]], ["pkg.b"])
        with self.assertRaises(core.Refused):
            self.invoke("python_dependents", module="absent")

    def test_entry_points_and_test_discovery(self):
        self.graph_fixture()
        rows = self.invoke("python_entry_points")["rows"]
        self.assertEqual({r["module"] for r in rows}, {"main", "pkg.__main__"})
        self.assertEqual(next(r["calls"] for r in rows if r["kind"] == "guard"), ["run"])
        tests = {r["name"]: r for r in self.invoke("python_test_inventory")["rows"]}
        self.assertEqual(set(tests), {"test_parse", "Checks.testWorks", "TestThings.test_one"})
        self.assertTrue(tests["test_parse"]["parametrized"])
        self.assertTrue(tests["test_parse"]["isAsync"])
        self.assertTrue(tests["Checks.testWorks"]["skipMarker"])


    def test_package_manifest_redacts_commands_and_references(self):
        self.put("package.json", json.dumps({
            "name": "@example/work", "version": "2.0.0",
            "scripts": {"test": "omitted-value"},
            "dependencies": {"main": "^1.2.3", "other": "file:omitted-value"},
            "devDependencies": {"kit": "https://example.invalid/omitted-value"},
            "engines": {"node": ">=20"},
        }))
        result = self.invoke("source_package_manifest", path="package.json")
        self.assertEqual(result["package"], "@example/work")
        rows = {r["name"]: r for r in result["rows"]}
        self.assertEqual(rows["main"]["requirement"], "^1.2.3")
        self.assertEqual(rows["other"]["requirement"], "<reference>")
        self.assertEqual(rows["kit"]["requirement"], "<reference>")
        self.assertEqual(rows["test"], dict(kind="script", name="test"))
        self.assertEqual(rows["node"]["kind"], "engines")

    def test_lockfile_versions_and_duplicate_filter(self):
        for version in (2, 3):
            record = {"lockfileVersion": version, "packages": {
                "": {"name": "root"},
                "node_modules/a": {"version": "1.0.0", "resolved": "omitted-value"},
                "node_modules/b": {"version": "2.0.0"},
                "node_modules/b/node_modules/a": {"version": "1.0.0"},
                "node_modules/c/node_modules/a": {"version": "2.1.0"},
                "node_modules/@team/example": {"version": "2.0.0"},
                "node_modules/local": {"link": True, "resolved": "omitted-value"},
            }}
            self.put("lock.json", json.dumps(record))
            result = self.invoke("source_package_lock", path="lock.json", duplicatesOnly=True)
            self.assertEqual(result["packages"], 3)
            self.assertEqual(result["multipleVersions"], 1)
            self.assertEqual([(r["name"], r["version"], r["instances"]) for r in result["rows"]],
                             [("a", "1.0.0", 2), ("a", "2.1.0", 1)])
        self.put("lock.json", json.dumps({"lockfileVersion": 1, "dependencies": {
            "a": {"version": "1", "dependencies": {"@scope/path": {"version": "2"}}}}}))
        result = self.invoke("source_package_lock", path="lock.json")
        self.assertEqual({row["name"] for row in result["rows"]}, {"a", "@scope/path"})

    def test_requirements_extras_markers_pins_and_references(self):
        self.put("requirements.txt", """# fixture
-r omitted-value.txt
--index-url https://example.invalid/omitted-value
alpha[cli, tests]>=1.2,<2; platform_system == "example"
beta==2.0 \\
    --hash=sha256:omitted-value
pkg @ https://example.invalid/omitted-value
gamma==1.*
unbounded
https://example.invalid/omitted-value
""")
        with patch.object(self.core, "_read_file", wraps=self.core._read_file) as read:
            result = self.invoke("source_requirements", path="requirements.txt")
        read.assert_called_once_with("requirements.txt")
        self.assertEqual((result["options"], result["unparsed"]), (2, 1))
        rows = {row["name"]: row for row in result["rows"]}
        self.assertEqual(rows["alpha"]["extras"], "cli,tests")
        self.assertTrue(rows["alpha"]["conditional"])
        self.assertEqual(rows["alpha"]["requirement"], ">=1.2,<2")
        self.assertTrue(rows["beta"]["pinned"])
        self.assertEqual(rows["pkg"]["requirement"], "<direct>")
        self.assertFalse(rows["gamma"]["pinned"])
        self.assertEqual(rows["unbounded"]["requirement"], "*")

    def test_bad_manifests_are_refused(self):
        for content in ("{}", "[", "[]", '{"lockfileVersion":4}',
                        '{"lockfileVersion":3,"packages":[]}', "[" * 2000 + "]" * 2000):
            self.put("lock.json", content)
            with self.assertRaises(core.Refused):
                self.invoke("source_package_lock", path="lock.json")
        self.put("package.json", '{"dependencies": false}')
        with self.assertRaises(core.Refused):
            self.invoke("source_package_manifest", path="package.json")

    def test_private_paths_symlinks_hardlinks_and_closed_workspace(self):
        self.put("sample.py", "import os")
        self.put(".internal/private.py", "import omitted")
        self.put("secrets/hidden.py", "import omitted")
        self.put("venv/shim.py", "import omitted")
        self.put("twice.py", "import omitted")
        (self.root / "alias.py").hardlink_to(self.root / "twice.py")
        (self.root / "link.py").symlink_to("sample.py")
        (self.root / "linked").symlink_to(".internal", target_is_directory=True)
        for path in ("../sample.py", "/sample.py", ".internal/private.py", "secrets/hidden.py",
                     "linked/private.py", "alias.py", "twice.py", "link.py", "absent.py"):
            with self.subTest(path=path), self.assertRaises(core.Refused):
                self.invoke("python_syntax", path=path)
        origins = self.invoke("python_import_origins")
        self.assertEqual([r["module"] for r in origins["rows"]], ["os"])
        self.core.closed.set()
        with self.assertRaises(core.Refused):
            self.file("syntax")
        with self.assertRaises(core.Refused):
            self.invoke("python_import_origins")

    def test_syntax_limits_and_partial_scan(self):
        self.put("sample.py", "x=" + "+1" * 3000)
        with self.assertRaises(core.Refused):
            self.file("syntax")
        self.put("oversize.py", "#" * (256 * 1024 + 1))
        self.put("invalid.py", "def bad(:")
        self.put("valid.py", "import math\n")
        with patch.object(self.core, "_read_file", wraps=self.core._read_file) as read:
            result = self.invoke("python_import_origins")
        self.assertNotIn("oversize.py", [args[0][0] for args in read.call_args_list])
        self.assertEqual([r["module"] for r in result["rows"]], ["math"])
        self.assertEqual(result["scan"]["syntaxErrors"], 1)
        self.assertEqual(result["scan"]["skipped"], 2)
        self.assertFalse(result["scan"]["complete"])
        small = self.invoke("python_import_origins", maxFiles=1)
        self.assertIn("maxFiles", small["scan"]["limitations"])

    def test_deeply_nested_lists_and_parser_stack_exhaustion(self):
        self.put("sample.py", "x=" + "[1," * 500 + "2" + "]" * 500)
        with patch.object(source.ast, "parse") as parse:
            with self.assertRaises(core.Refused):
                self.file("syntax")
            parse.assert_not_called()
        self.put("sample.py", "x=1")
        with patch.object(source.ast, "parse", side_effect=MemoryError):
            with self.assertRaises(core.Refused):
                self.file("syntax")

    def test_project_budget_and_source_visibility(self):
        content = "import math\n" + ("#" + "x" * 1000 + "\n") * 250
        for index in range(6):
            self.put(f"file{index}.py", content)
        with patch.object(self.core, "_list", wraps=self.core._list) as listed:
            result = self.invoke("python_import_origins")
        listed.assert_called_once()
        self.assertLessEqual(result["scan"]["bytes"], 1024 * 1024)
        self.assertIn("source bytes", result["scan"]["limitations"])
        self.assertEqual(result["scan"]["files"], 4)

    def test_unicode_and_bounded_paging(self):
        self.put("sample.py", "".join(f"def {'文'*60}{n}(x=0): pass\n" for n in range(220)))
        seen, offset = [], 0
        while True:
            page = self.file("signatures", offset=offset, limit=200)
            self.assertEqual(page["total"], 220)
            seen.extend(r["name"] for r in page["rows"])
            if not page["truncated"]:
                break
            self.assertGreater(page["nextOffset"], offset)
            offset = page["nextOffset"]
        self.assertEqual(len(set(seen)), 220)
        self.assertEqual(self.file("signatures", offset=500)["rows"], [])


if __name__ == "__main__":
    unittest.main()

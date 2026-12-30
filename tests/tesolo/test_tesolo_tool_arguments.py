"""Numbers that a model server wrote as text reach the tool as numbers, by the tool's schema."""
import json
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace

import tesolo_chat as chat
import tesolo_context as context
import tesolo_tools as tools

TABLE = json.loads(Path(__file__).with_name("test_tool_arguments.json").read_text())


class ToolArguments(unittest.TestCase):
    def test_every_case_reads_as_in_teharness(self):
        for case in TABLE["cases"]:
            got = context.arguments_by_schema(case["from"], TABLE["schema"])
            self.assertEqual(json.dumps(got, sort_keys=True), json.dumps(case["to"], sort_keys=True), case)

    def test_without_a_schema_nothing_changes(self):
        self.assertEqual(context.arguments_by_schema({"line": "3"}, None), {"line": "3"})

    def test_a_tool_of_the_catalog_gets_numbers(self):
        got = []
        box = SimpleNamespace(closed=threading.Event(), catalog=SimpleNamespace(rows={"notes_read": {"inputSchema": TABLE["schema"]}}),
                              call=lambda name, args, text_only: got.append((name, args)) or {"content": []})
        tools_class = next(value for value in vars(tools).values() if isinstance(value, type) and hasattr(value, "_find") and hasattr(value, "run"))
        tools_class.run(box, tools.CALL, {"name": "notes_read", "arguments": {"line": "3", "text": "3"}})
        self.assertEqual(got, [("notes_read", {"line": 3, "text": "3"})])


if __name__ == "__main__":
    unittest.main()

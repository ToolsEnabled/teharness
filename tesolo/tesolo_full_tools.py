"""Portable read-only tools for the Full and custom catalogs."""
from __future__ import annotations

import json
from tesolo_core_tools import CoreTools, Refused, _check
import tesolo_project_tools
import tesolo_markup_tools
import tesolo_office_tools
import tesolo_table_tools
import tesolo_source_tools

MODULES = (tesolo_project_tools,tesolo_markup_tools,tesolo_office_tools,tesolo_table_tools,tesolo_source_tools)
ROUTES = {entry["name"]: module for module in MODULES for entry in module.TOOLS}
INDEX = {entry["name"]: entry for module in MODULES for entry in module.TOOLS}
if len(ROUTES) != sum(len(m.TOOLS) for m in MODULES):
    raise ValueError("Duplicate shared tool names.")


class Readers:
    def __init__(self, root, closed):
        self.core = CoreTools(root, closed=closed)

    def call(self, name, args):
        try:
            self.core._allowed(())
            checked = _check(name, args, INDEX)
            result = ROUTES[name].call(self.core, name, checked)
            self.core._allowed(())
            text = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",",":"))
            text.encode("utf-8")
            if len(text) > 24_000:
                raise Refused("This result is large. Narrow the selection or reduce the page size.")
            return dict(content=[dict(type="text", text=text)])
        except Refused as exc:
            message = str(exc)
        except FileNotFoundError:
            message = "The selected file or folder is missing."
        except (OSError, ValueError, OverflowError, RecursionError):
            message = "Could not read this selection. Check the file format, location and arguments."
        return dict(isError=True,content=[dict(type="text", text=message)])

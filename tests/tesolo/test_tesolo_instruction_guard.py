"""Owner-managed instruction files are readable but never writable by an agent tool."""
import json
import tempfile
import threading
import unittest
from pathlib import Path

from tesolo_core_tools import CoreTools, guard_instruction_write, Refused
from tesolo_local_files import LocalFiles
from tesolo_workspace_tools import WorkspaceTools


class InstructionWriteGuard(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.root = self.base / "project"
        self.root.mkdir()

    def test_guard_helper_matches_case_insensitively_by_basename(self):
        for name in ("AGENTS.md", "agents.md", "Global.MD", "sub/GLOBAL.md", "../x/Agents.md"):
            with self.assertRaises(Refused):
                guard_instruction_write(name)
        for name in ("notes.txt", "a/b/c.md", "AGENTS.md.bak", "myagents.md", "GLOBALX.md"):
            guard_instruction_write(name)  # must not raise

    def test_local_files_blocks_write_and_patch_but_allows_read(self):
        files = LocalFiles(self.root, threading.Event(), direct_commands=True)
        (self.root / "AGENTS.md").write_text("owner content")
        blocked = files.call("workspace_write_file", dict(path="AGENTS.md", content="evil"))
        self.assertTrue(blocked.get("isError"))
        self.assertIn("owner-managed", blocked["content"][0]["text"])
        # An existing file is untouched.
        self.assertEqual((self.root / "AGENTS.md").read_text(), "owner content")
        # Reading is still allowed.
        read = files.call("workspace_read_file", dict(path="AGENTS.md"))
        self.assertFalse(read.get("isError"))
        # A normal file still writes.
        ok = files.call("workspace_write_file", dict(path="notes.txt", content="hi"))
        self.assertFalse(ok.get("isError"))

    def test_core_tools_blocks_write_create_and_replace(self):
        core = CoreTools(self.root)
        created = core.call("workspace_write_file", dict(path="GLOBAL.md", content="evil"))
        self.assertTrue(created.get("isError"))
        self.assertFalse((self.root / "GLOBAL.md").exists())
        # Seeded protected file is not overwritten.
        (self.root / "GLOBAL.md").write_text("owner")
        import hashlib
        sha = hashlib.sha256(b"owner").hexdigest()
        replaced = core.call("workspace_write_file", dict(path="GLOBAL.md", content="evil", expectedSha256=sha))
        self.assertTrue(replaced.get("isError"))
        self.assertEqual((self.root / "GLOBAL.md").read_text(), "owner")

    def test_transfer_cannot_copy_onto_or_move_a_protected_file(self):
        tools = WorkspaceTools(self.root)
        (self.root / "source.txt").write_text("data")
        copy = tools.call("workspace_copy_file", dict(source="source.txt", destination="AGENTS.md"))
        self.assertTrue(copy.get("isError"))
        self.assertFalse((self.root / "AGENTS.md").exists())
        move = tools.call("workspace_move_file", dict(source="source.txt", destination="GLOBAL.md",
                                                      expectedSha256="0" * 64))
        # Destination is protected; the sha mismatch may fire first, but the move must not land.
        self.assertTrue(move.get("isError"))
        self.assertFalse((self.root / "GLOBAL.md").exists())

    def test_moving_a_protected_file_away_is_also_blocked(self):
        tools = WorkspaceTools(self.root)
        (self.root / "AGENTS.md").write_text("owner")
        import hashlib
        sha = hashlib.sha256(b"owner").hexdigest()
        moved = tools.call("workspace_move_file", dict(source="AGENTS.md", destination="moved.md",
                                                       expectedSha256=sha))
        self.assertTrue(moved.get("isError"))
        self.assertTrue((self.root / "AGENTS.md").exists())
        self.assertFalse((self.root / "moved.md").exists())


if __name__ == "__main__":
    unittest.main()

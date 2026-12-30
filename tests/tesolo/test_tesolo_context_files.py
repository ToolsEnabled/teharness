"""AGENTS.md and GLOBAL.md are read automatically into every turn, like TESolo context files."""
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import tesolo_commands as native
from tesolo_controls import Controls


class ContextFileTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name)
        self.root = self.home / "project"
        self.root.mkdir()
        self.state = {}

    def build(self, **kwargs):
        return native.Commands("chat", workspace=self.root, state=self.state, **kwargs)

    def test_global_md_resolver_prefers_env_then_agents_then_hermes(self):
        fake = self.home / "fakehome"
        fake.mkdir()
        with patch.dict(os.environ, {"HOME": str(fake), "TESOLO_HOME": ""}, clear=True):
            self.assertIsNone(native.global_md_path())
            (fake / "agents").mkdir()
            (fake / "agents" / "GLOBAL.md").write_text("agents owner file")
            self.assertEqual(native.global_md_path(), fake / "agents" / "GLOBAL.md")
            env = self.home / "custom-global.md"
            env.write_text("env owner file")
            with patch.dict(os.environ, {"TESOLO_GLOBAL_MD": str(env)}):
                self.assertEqual(native.global_md_path(), env)

    def test_context_files_reads_workspace_agents_and_owner_global(self):
        (self.root / "AGENTS.md").write_text("workspace agent rules")
        fake = self.home / "fakehome"
        fake.mkdir()
        with patch.dict(os.environ, {"HOME": str(fake), "TESOLO_GLOBAL_MD": str(self.home / "G.md"),
                                     "TESOLO_HOME": ""}, clear=True):
            (self.home / "G.md").write_text("global owner rules")
            agents, global_text = self.build().context_files()
        self.assertEqual(agents, "workspace agent rules")
        self.assertEqual(global_text, "global owner rules")

    def test_context_files_skips_symlinks_and_missing(self):
        (self.root / "AGENTS.md").symlink_to(self.home / "elsewhere.md")
        fake = self.home / "fakehome"
        fake.mkdir()
        with patch.dict(os.environ, {"HOME": str(fake), "TESOLO_GLOBAL_MD": "", "TESOLO_HOME": ""}, clear=True):
            agents, global_text = self.build().context_files()
        self.assertEqual(agents, "")
        self.assertEqual(global_text, "")

    def test_read_context_file_never_follows_links(self):
        target = self.home / "target.md"
        target.write_text("secret")
        link = self.root / "link.md"
        link.symlink_to(target)
        self.assertEqual(native.read_context_file(link), "")
        self.assertEqual(native.read_context_file(target), "secret")


class PrepareInjectionTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name)
        self.root = self.home / "project"
        self.root.mkdir()
        (self.root / "AGENTS.md").write_text("workspace agent rules")
        self.global_path = self.home / "GLOBAL.md"
        self.global_path.write_text("global owner rules")

    def controls(self):
        return Controls(self.home, private=False, local=True, simulation=False, window=None)

    def fake_app(self):
        return SimpleNamespace(provider=None, book=SimpleNamespace(id="chat"), tool_root=self.root,
                               port=18100, tool_mode="on", workspace=None)

    def fake_turn(self, prompt="do the thing"):
        return SimpleNamespace(messages=[dict(role="system", content="base prompt")], prompt=prompt, depth=None)

    def test_prepare_injects_agents_then_global_into_system_prompt(self):
        controls = self.controls()
        with patch.dict(os.environ, {"HOME": str(self.home), "TESOLO_GLOBAL_MD": str(self.global_path),
                                     "TESOLO_HOME": ""}, clear=True), \
                patch.object(controls.actions, "prepare", lambda app, turn: None):
            turn = self.fake_turn()
            controls.prepare(self.fake_app(), turn)
        system = turn.messages[0]["content"]
        self.assertIn("AGENTS.md\nworkspace agent rules", system)
        self.assertIn("GLOBAL.md\nglobal owner rules", system)
        # AGENTS.md is ordered before GLOBAL.md.
        self.assertLess(system.index("workspace agent rules"), system.index("global owner rules"))

    def test_prepare_does_not_duplicate_identical_project_instructions(self):
        controls = self.controls()
        # A selected project whose AGENTS.md matches the workspace file must not duplicate it.
        controls.state.update(project="project", workspace=str(self.root))
        with patch.dict(os.environ, {"HOME": str(self.home), "TESOLO_GLOBAL_MD": str(self.global_path),
                                     "TESOLO_HOME": ""}, clear=True), \
                patch.object(controls.actions, "prepare", lambda app, turn: None):
            turn = self.fake_turn()
            controls.prepare(self.fake_app(), turn)
        system = turn.messages[0]["content"]
        self.assertEqual(system.count("workspace agent rules"), 1)

    def test_prepare_prefixes_provider_prompt(self):
        controls = self.controls()
        app = self.fake_app()
        app.provider = "codex"
        with patch.dict(os.environ, {"HOME": str(self.home), "TESOLO_GLOBAL_MD": str(self.global_path),
                                     "TESOLO_HOME": ""}, clear=True), \
                patch.object(controls.actions, "prepare", lambda a, t: None):
            turn = self.fake_turn()
            controls.prepare(app, turn)
        self.assertIn("AGENTS.md\nworkspace agent rules", turn.prompt)
        self.assertIn("Current request\ndo the thing", turn.prompt)


if __name__ == "__main__":
    unittest.main()

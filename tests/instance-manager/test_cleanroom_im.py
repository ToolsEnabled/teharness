"""Cleanroom empty-HOME, cross-platform AST, license, shared physics, and policy/policy tests for Instance Manager."""
from __future__ import annotations

import ast
import importlib.machinery
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parents[1]
IM_ROOT = REPO_ROOT / "instance-manager"
BIN_MJS = REPO_ROOT / "bin" / "instance-manager.mjs"
CLI_ENTRY = IM_ROOT / "cli" / "te-instance-manager"
PICKER_PY = IM_ROOT / "cli" / "im_picker.py"

POSIX_ONLY_MODULES = frozenset({"fcntl", "termios", "tty", "pwd", "grp", "pty", "resource", "syslog"})


def _clean_env(home: Path) -> dict[str, str]:
    td = os.environ.get("TEGPU_TESOLO_DIR", "").strip()
    if not td:
        for cand in (REPO_ROOT / "tesolo", REPO_ROOT.parent / "staging-tesolo/tesolo"):
            if (cand / "tesolo_design.py").is_file():
                td = str(cand)
                break
    phys = os.environ.get("TEGPU_PHYSICS_CATALOG", "").strip()
    if not phys and (REPO_ROOT / "server/lib/im-presets-physics.v1.json").is_file():
        phys = str(REPO_ROOT / "server/lib/im-presets-physics.v1.json")
    env = {
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_DATA_HOME": str(home / ".local/share"),
        "XDG_STATE_HOME": str(home / ".local/state"),
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "TERM": "dumb",
        "LANG": "C.UTF-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        "TEGPU_ROOT": str(IM_ROOT),
    }
    if td:
        env["TEGPU_TESOLO_DIR"] = td
    if phys:
        env["TEGPU_PHYSICS_CATALOG"] = phys
    return env


def _unguarded_posix_findings(path: Path) -> list[str]:
    source = path.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(path))
    findings: list[str] = []

    def walk(node: ast.AST, in_try_import: bool = False, in_platform_guard: bool = False) -> None:
        if isinstance(node, ast.Try):
            catches_import = any(
                h.type is None
                or (isinstance(h.type, ast.Name) and h.type.id in ("ImportError", "ModuleNotFoundError", "Exception"))
                or (
                    isinstance(h.type, ast.Tuple)
                    and any(isinstance(e, ast.Name) and e.id in ("ImportError", "ModuleNotFoundError", "Exception") for e in h.type.elts)
                )
                for h in node.handlers
            )
            for child in node.body:
                walk(child, in_try_import=in_try_import or catches_import, in_platform_guard=in_platform_guard)
            for child in (*node.handlers, *node.orelse, *node.finalbody):
                walk(child, in_try_import=in_try_import, in_platform_guard=in_platform_guard)
            return
        if isinstance(node, ast.If):
            test_src = ast.unparse(node.test)
            guarded = in_platform_guard or any(
                tok in test_src for tok in ("sys.platform", "os.name", "win32", "nt", "hasattr", "O_DIRECTORY", "execve")
            )
            for child in node.body:
                walk(child, in_try_import=in_try_import, in_platform_guard=guarded)
            for child in node.orelse:
                walk(child, in_try_import=in_try_import, in_platform_guard=guarded)
            return
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root in POSIX_ONLY_MODULES and not (in_try_import or in_platform_guard):
                    findings.append(f"{path.name}:{node.lineno}: unguarded import {alias.name}")
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if root in POSIX_ONLY_MODULES and not (in_try_import or in_platform_guard):
                findings.append(f"{path.name}:{node.lineno}: unguarded from {node.module} import ...")
        elif isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "os":
            if node.attr in ("O_DIRECTORY", "execv", "execve", "execvp", "execvpe") and not (in_try_import or in_platform_guard):
                findings.append(f"{path.name}:{node.lineno}: unguarded os.{node.attr}")
        for child in ast.iter_child_nodes(node):
            walk(child, in_try_import=in_try_import, in_platform_guard=in_platform_guard)

    walk(tree)
    return findings


class CleanroomInstanceManagerTests(unittest.TestCase):
    def test_cli_help_and_launch_json_in_empty_home(self):
        with tempfile.TemporaryDirectory(prefix="im-clean-") as td:
            env = _clean_env(Path(td))
            for args, needle in (
                (["--help"], "usage:"),
                (["launch", "--json"], '"choices"'),
                (["rent", "--help"], "--model"),
            ):
                r = subprocess.run(
                    [sys.executable, "-B", str(CLI_ENTRY), *args],
                    env=env, cwd=td, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20,
                )
                self.assertEqual(r.returncode, 0, f"{args}: {r.stderr}")
                self.assertIn(needle, r.stdout)

    def test_node_wrapper_help_and_launch_json_in_empty_home(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "node must be available to verify bin/instance-manager.mjs")
        self.assertTrue(BIN_MJS.is_file(), f"missing {BIN_MJS}")
        with tempfile.TemporaryDirectory(prefix="im-node-") as td:
            env = _clean_env(Path(td))
            for args, needle in ((["--help"], "usage:"), (["launch", "--json"], '"choices"')):
                r = subprocess.run(
                    [node, str(BIN_MJS), *args],
                    env=env, cwd=td, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=25,
                )
                self.assertEqual(r.returncode, 0, f"node wrapper {args}: {r.stderr}")
                self.assertIn(needle, r.stdout)

    def test_launcher_resolves_bundled_picker_first_in_empty_home(self):
        with tempfile.TemporaryDirectory(prefix="im-pick-") as td:
            env = _clean_env(Path(td))
            probe = (
                "import sys; sys.path.insert(0, sys.argv[1]); "
                "import tegpu_launcher as tl; "
                "p = tl.native_manager(); "
                "assert p and p.endswith('im_picker.py'), f'bad picker: {p}'; "
                "print(p)"
            )
            r = subprocess.run(
                [sys.executable, "-B", "-c", probe, str(IM_ROOT / "cli")],
                env=env, cwd=td, capture_output=True, text=True, timeout=20,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(Path(r.stdout.strip()).resolve(), PICKER_PY.resolve())

    def test_picker_imports_cleanly_in_empty_home_and_enforces_unknown_model(self):
        with tempfile.TemporaryDirectory(prefix="im-mod-") as td:
            env = _clean_env(Path(td))
            probe = (
                "import importlib.machinery, importlib.util, sys; "
                "sys.path.insert(0, sys.argv[1]); "
                "ld = importlib.machinery.SourceFileLoader('im_picker_clean', sys.argv[2]); "
                "sp = importlib.util.spec_from_loader('im_picker_clean', ld); "
                "m = importlib.util.module_from_spec(sp); sys.modules['im_picker_clean'] = m; ld.exec_module(m); "
                "assert m.DEFAULT_MODEL_FAMILY != 'qwen4-35b'; "
                "src = open(sys.argv[2], encoding='utf-8').read(); "
                "assert '\"Unknown model\"' in src, 'missing Unknown model fallback'; "
                "assert 'DEFAULT_MODEL_FAMILY = \"qwen4-35b\"' not in src; "
                "slot = m._pool_slot({'active': True, 'healthy': True}, {}); "
                "assert 'qwen' not in str(slot.get('modelLabel', '')).lower(), f'slot leaked qwen: {slot}'; "
                "print('OK', m.DEFAULT_MODEL_FAMILY, 'Unknown model')"
            )
            r = subprocess.run(
                [sys.executable, "-B", "-c", probe, str(IM_ROOT / "cli"), str(PICKER_PY)],
                env=env, cwd=td, capture_output=True, text=True, timeout=25,
            )
            self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
            self.assertIn("Unknown model", r.stdout)

    def test_shared_physics_catalog_single_source_no_duplicate(self):
        dup = IM_ROOT / "catalog" / "im-presets-physics.v1.json"
        self.assertFalse(dup.exists(), "im-presets-physics.v1.json must NOT be duplicated under instance-manager/catalog/")
        sys.path.insert(0, str(IM_ROOT / "cli"))
        import tegpu_presets as tp
        resolved = tp.physics_catalog_path()
        self.assertTrue(resolved.is_file(), f"shared physics catalog missing: {resolved}")
        data = json.loads(resolved.read_text(encoding="utf-8"))
        self.assertEqual(len(data["models"]), 14)
        self.assertEqual(len(data["presets"]), 1540)

    def test_zero_unguarded_posix_imports_across_instance_manager(self):
        py_files = sorted(IM_ROOT.rglob("*.py")) + [CLI_ENTRY]
        all_findings: list[str] = []
        for path in py_files:
            all_findings.extend(_unguarded_posix_findings(path))
        self.assertEqual(all_findings, [], "\n".join(all_findings))

    def test_license_exclusions_and_structural_hygiene(self):
        lic = IM_ROOT / "LICENSE"
        self.assertTrue(lic.is_file())
        self.assertIn("Functional Source License", lic.read_text(encoding="utf-8"))
        pkg = json.loads((IM_ROOT / "package.json").read_text(encoding="utf-8"))
        self.assertEqual(pkg.get("license"), "FSL-1.1-MIT")
        excluded = (
            "cli/tesolo-native",
            "cli/tegpu_teq_source.py",
            "cli/tegpu_v3_boot.py",
            "cli/build_rental.py",
            "server/stripe_sandbox.py",
            "server/publish_rates.py",
            "server/managed_preview.py",
            "docs/GO-LIVE.md",
            "OPENWORKS-PARTNER-DRAFT.md",
        )
        for rel in excluded:
            self.assertFalse((IM_ROOT / rel).exists(), f"excluded artifact present: {rel}")
        structural = (
            re.compile(r"(?<![A-Za-z0-9._-])/(?:home|Users)/[A-Za-z0-9._-]+/"),
            re.compile(r"/run/user/\d+"),
            re.compile(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+"),
        )
        for path in list(IM_ROOT.rglob("*")) + [BIN_MJS]:
            if not path.is_file() or path.suffix in (".png", ".jpg", ".ico"):
                continue
            txt = path.read_text(encoding="utf-8", errors="ignore")
            for rx in structural:
                if path.name == "build_installer.py":
                    continue  # contains its own structural sanitizer regexes
                self.assertIsNone(rx.search(txt), f"structural leak {rx.pattern!r} in {path}")


if __name__ == "__main__":
    unittest.main(verbosity=2)

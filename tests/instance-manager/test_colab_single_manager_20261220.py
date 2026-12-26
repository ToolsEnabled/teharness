"""The Colab vendor uses the computer's single Colab manager, like TESolo and TEHarness.

When the private overlay names an ssh-manager controller on another computer,
every manager command runs there (it holds the Colab sign-ins and slot records).
Uses a fake ssh on PATH and fake managers only: no network, no GPU, no account.
"""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import importlib.machinery
import json
import os
import stat
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
sys.path.insert(0, str(ROOT))

from server import tegpu_server  # noqa: E402
from server.vendors import VendorError  # noqa: E402
from server.vendors import colab as colab_mod  # noqa: E402
from server.vendors.colab import ColabVendor, colab_controller  # noqa: E402

ACCOUNTS = [
    {"key": "te", "account": "owner@example.com", "authenticated": True, "balance_cu": 262.24,
     "active_assignments": 0, "eligible_gpus": ["T4", "L4", "A100", "G4", "H100"]},
    {"key": "s1", "account": "spare1@example.com", "authenticated": True, "balance_cu": 0.0,
     "active_assignments": 0, "eligible_gpus": ["T4"]},
    {"key": "s2", "account": "spare2@example.com", "authenticated": False, "balance_cu": None,
     "active_assignments": 0, "eligible_gpus": None},
]

FAKE_SSH = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, shlex, sys, time
    argv = sys.argv[1:]
    log = os.environ["FAKE_SSH_LOG"]
    with open(log, "a") as f:
        f.write(json.dumps(argv) + "\\n")
    remote = shlex.split(argv[-1])
    margs = remote[remote.index("--") + 1:] if "--" in remote else remote[2:]
    accounts = json.loads(os.environ["FAKE_ACCOUNTS"])
    if margs[:1] == ["status"]:
        print("probing accounts...")
        print(json.dumps({"ok": True, "slots": {"1": {"active": False}, "2": {"active": False}},
                          "colab_auth": {"accounts": accounts, "profile_mode": "te",
                                         "effective_profile": "te", "token_secret": "never-exposed"}}))
    elif margs[:1] == ["launch"]:
        if "--cancel-on-eof" in remote:
            for line in sys.stdin:
                if line.strip() == "TERM":
                    print(json.dumps({"ok": False, "cancelled": True, "released": True}))
                    sys.exit(1)
            print(json.dumps({"ok": False, "cancelled": True, "eof": True}))
            sys.exit(1)
        time.sleep(30)
    else:
        print(json.dumps({"ok": True, "echo": margs}))
''')


def write_overlay(directory: Path, controller: dict, mode: int = 0o600) -> Path:
    path = directory / "local-gpus.json"
    path.write_text(json.dumps({"version": 1, "local_gpus": [{"id": "desk", "controller": controller}]}))
    os.chmod(path, mode)
    return path


class SingleManagerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        bindir = self.tmp / "bin"
        bindir.mkdir()
        ssh = bindir / "ssh"
        ssh.write_text(FAKE_SSH)
        ssh.chmod(0o755)
        self.log = self.tmp / "ssh.log"
        self.env = patch.dict(os.environ, {
            "PATH": f"{bindir}:{os.environ.get('PATH', '')}",
            "FAKE_SSH_LOG": str(self.log),
            "FAKE_ACCOUNTS": json.dumps(ACCOUNTS),
            "TEGPU_LOCAL_GPUS_CONFIG": str(self.tmp / "local-gpus.json"),
        })
        self.env.start()
        self.addCleanup(self.env.stop)
        os.environ.pop("TEGPU_COLAB_MANAGER", None)
        self.remote_ctrl = {
            "mode": "ssh-manager", "ssh_target": "user@controller.invalid",
            "ssh_key": str(self.tmp / "key"), "known_hosts": str(self.tmp / "known"),
            "remote_manager": "/nonexistent/remote/qwen4_colab_manager.py",
            "remote_wrapper": "/nonexistent/remote/colab_manager_remote.py",
        }

    def calls(self):
        return [json.loads(x) for x in self.log.read_text().splitlines()] if self.log.exists() else []

    def test_remote_controller_runs_every_command_there(self):
        write_overlay(self.tmp, self.remote_ctrl)
        vendor = ColabVendor({"colab_manager": "/nonexistent/local/manager.py"})
        self.assertIsNotNone(vendor.remote)
        st = vendor.status()
        self.assertEqual([a["key"] for a in st["colab_auth"]["accounts"]], ["te", "s1", "s2"])
        argv = self.calls()[-1]
        for flag in ("BatchMode=yes", "StrictHostKeyChecking=yes", "IdentitiesOnly=yes",
                     f"UserKnownHostsFile={self.tmp / 'known'}"):
            self.assertIn(flag, argv)
        self.assertEqual(argv[argv.index("-i") + 1], str(self.tmp / "key"))
        self.assertIn("-n", argv)
        self.assertEqual(argv[-2], "user@controller.invalid")
        self.assertEqual(argv[-1], "python3 /nonexistent/remote/colab_manager_remote.py -- status")
        self.assertIn("controller.invalid", vendor.manager_location)

    def test_server_accounts_lists_every_account_without_secrets(self):
        write_overlay(self.tmp, self.remote_ctrl)
        svc = tegpu_server.TeGPUService({"state_dir": str(self.tmp / "state"),
                                         "colab_manager": "/nonexistent/local/manager.py"}, "colab")
        data = svc.accounts()
        self.assertEqual([a["key"] for a in data["accounts"]], ["te", "s1", "s2"])
        self.assertEqual((data["profile_mode"], data["effective_profile"]), ("te", "te"))
        self.assertNotIn("token_secret", json.dumps(data))

    def test_controller_on_this_computer_uses_its_manager_directly(self):
        manager = self.tmp / "qwen4_colab_manager.py"
        manager.write_text("import json; print(json.dumps({'ok': True, 'where': 'here'}))\n")
        write_overlay(self.tmp, dict(self.remote_ctrl, remote_manager=str(manager)))
        vendor = ColabVendor({"colab_manager": "/nonexistent/local/manager.py", "python": sys.executable})
        self.assertIsNone(vendor.remote)
        self.assertEqual(vendor.manager, manager)
        self.assertEqual(vendor._run(["status"], timeout=20)[1]["where"], "here")
        self.assertEqual(self.calls(), [])

    def test_local_override_and_unsafe_overlay_keep_local_manager(self):
        write_overlay(self.tmp, self.remote_ctrl)
        with patch.dict(os.environ, {"TEGPU_COLAB_MANAGER": "local"}):
            self.assertIsNone(colab_controller({}))
            with self.assertRaises(VendorError):
                ColabVendor({"colab_manager": "/nonexistent/local/manager.py"})
        self.assertIsNone(colab_controller({"colab_controller": "local"}))
        write_overlay(self.tmp, self.remote_ctrl, mode=0o644)
        self.assertIsNone(colab_controller({}))
        (self.tmp / "local-gpus.json").unlink()
        self.assertIsNone(colab_controller({}))

    def test_launch_keeps_input_open_and_cancels_on_timeout(self):
        write_overlay(self.tmp, self.remote_ctrl)
        vendor = ColabVendor({"colab_manager": "/nonexistent/local/manager.py"})
        with patch.object(colab_mod, "REMOTE_CANCEL_GRACE_S", 10):
            with self.assertRaises(VendorError) as caught:
                vendor._run(["launch", "--target", "t4", "--slot", "auto"], timeout=1)
        self.assertIn("asked to cancel", str(caught.exception))
        argv = self.calls()[-1]
        self.assertNotIn("-n", argv)
        self.assertIn("--cancel-on-eof", argv[-1])

    def test_provision_reaches_slot_through_named_tunnel_unit(self):
        write_overlay(self.tmp, dict(self.remote_ctrl, slot_tunnel_units={"1": "slot-one.service"}))
        vendor = ColabVendor({"colab_manager": "/nonexistent/local/manager.py"})
        launched = (0, {"ok": True, "slot": 1, "allocation_id": "a1",
                        "endpoint_url": "http://127.0.0.1:19110/v1"})
        restarts = []
        health = iter([False, True])
        with patch.object(vendor, "_run", return_value=launched), \
                patch.object(colab_mod.subprocess, "run", side_effect=lambda cmd, **kw: restarts.append(cmd)), \
                patch.object(colab_mod.urllib.request, "urlopen") as urlopen, \
                patch.object(colab_mod.time, "sleep"):
            def fake_open(url, timeout):
                self.assertEqual(url, "http://127.0.0.1:19110/health")
                if not next(health):
                    raise OSError("down")

                class R:
                    status = 200

                    def __enter__(self):
                        return self

                    def __exit__(self, *a):
                        return False
                return R()
            urlopen.side_effect = fake_open
            ref = vendor.provision({"vendor_target": "t4"})
        self.assertEqual(ref["endpoint_url"], "http://127.0.0.1:19110/v1")
        self.assertEqual(restarts, [["systemctl", "--user", "restart", "slot-one.service"]])

    def test_accounts_table_is_clear(self):
        loader = importlib.machinery.SourceFileLoader("tim_accounts", str(ROOT / "cli" / "te-instance-manager"))
        tim = loader.load_module()
        with patch.dict(os.environ, {"NO_COLOR": "1"}):
            lines = tim.format_accounts({"ok": True, "accounts": ACCOUNTS, "profile_mode": "te",
                                         "effective_profile": "te"})
        text = "\n".join(lines)
        self.assertIn("selected: te", lines[0])
        self.assertRegex(text, r"● te\s+owner@example.com\s+262.2 CU\s+any GPU")
        self.assertRegex(text, r"s1\s+spare1@example.com\s+0.0 CU\s+T4 \(free tier\)")
        self.assertRegex(text, r"s2\s+spare2@example.com\s+— CU\s+sign-in needed")
        self.assertIn("instance-manager account <key|auto>", text)
        self.assertIn("unavailable", tim.format_accounts({"ok": False, "error": "x"})[0])


    def test_account_command_reaches_native_colab_manager(self):
        loader = importlib.machinery.SourceFileLoader("tim_account", str(ROOT / "cli" / "te-instance-manager"))
        tim = loader.load_module()
        sys.path.insert(0, str(ROOT / "cli"))
        import tegpu_launcher
        seen = []
        with patch.object(tegpu_launcher, "native_manager", return_value="/opt/x/te-colab-manager"), \
                patch.object(tegpu_launcher, "handoff", side_effect=lambda argv: seen.append(argv) or 0), \
                patch.object(sys, "argv", ["instance-manager", "account", "auto"]):
            self.assertEqual(tim.main(), 0)
        self.assertEqual(seen, [["/opt/x/te-colab-manager", "account", "auto"]])
        with patch.object(tegpu_launcher, "native_manager", return_value=None), \
                patch.object(sys, "argv", ["instance-manager", "account"]):
            with self.assertRaises(SystemExit):
                tim.main()


if __name__ == "__main__":
    unittest.main()

"""Regressions at the business/Instance Manager boundary. Uses only loopback."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import json
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

from server.tegpu_server import TeGPUService
from server.vendors import VendorError
from server.vendors.colab import ColabVendor
from server.vendors.readiness import verify_chat


class LifecycleTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.service = TeGPUService({"state_dir": self.directory.name, "max_instances": 1,
                                     "reconcile_ttl_s": 0}, "sim")

    def wait(self, iid):
        until = time.monotonic() + 8
        while time.monotonic() < until:
            rec = self.service.get_instance(iid)
            if rec["status"] != "provisioning":
                return rec
            time.sleep(.02)
        self.fail("Instance stuck provisioning")

    def test_capacity_readiness_and_release_retry(self):
        with ThreadPoolExecutor(max_workers=6) as pool:
            replies = list(pool.map(self.service.create_instance, ["t4"] * 6))
        self.assertEqual(sorted(code for code, _ in replies), [202, 409, 409, 409, 409, 409])
        rec = self.wait(next(r["id"] for code, r in replies if code == 202))
        self.assertEqual(rec["status"], "running")
        self.assertEqual(verify_chat(rec["endpoint_url"]), rec["model"])
        with patch.object(self.service.vendor, "terminate", return_value={"ok": False, "active_after": True}):
            self.assertEqual(self.service.delete_instance(rec["id"])[0], 502)
        failed = self.service.get_instance(rec["id"])
        self.assertEqual(failed["status"], "release_failed")
        self.assertIsNone(failed["endpoint_url"])
        self.assertEqual(self.service.delete_instance(rec["id"])[1]["status"], "terminated")
        self.assertEqual(self.service.delete_instance(rec["id"])[0], 200)
        with self.assertRaises(VendorError):
            verify_chat(rec["endpoint_url"])

    def test_unhealthy_reserves_capacity_and_recovers(self):
        _, pending = self.service.create_instance("t4")
        iid = pending["id"]
        self.addCleanup(self.service.delete_instance, iid)
        ready = self.wait(iid)
        with patch.object(self.service.vendor, "instance_status", return_value={"active": True, "healthy": False}):
            offline = self.service.get_instance(iid)
            self.assertEqual(offline["status"], "unhealthy")
            self.assertIsNone(offline["endpoint_url"])
            self.assertEqual(self.service.create_instance("t4")[0], 409)
        with patch.object(self.service.vendor, "instance_status", side_effect=VendorError("network")):
            self.assertEqual(self.service.get_instance(iid), offline)
        recovered = self.service.get_instance(iid)
        self.assertEqual(recovered["status"], "running")
        self.assertEqual(recovered["endpoint_url"], ready["endpoint_url"])
        self.assertIsNone(recovered["error"])

    def test_restart_during_provision_or_release(self):
        for key, status, ref in (("a", "stopping", {"slot": 1}), ("b", "provisioning", {"slot": 2}),
                                 ("c", "provisioning", {})):
            self.service.state.upsert(dict(id=key, vendor="sim", vendor_ref=ref, status=status,
                                           created_at="now", endpoint_url="stale"))
        restored = TeGPUService(self.service.cfg, "sim")
        restored.recover_interrupted()
        self.assertEqual(restored.state.active_count(), 2)
        self.assertEqual(restored.get_instance("c")["status"], "error")
        for key in ("a", "b"):
            rec = restored.get_instance(key)
            self.assertIsNone(rec["endpoint_url"])
            self.assertEqual(rec["status"], "release_failed")
            self.assertEqual(restored.delete_instance(key)[0], 200)
        self.assertEqual(restored.state.active_count(), 0)

    def test_first_chat_failure_releases_allocation(self):
        with patch.object(self.service.vendor, "verify_ready", side_effect=VendorError("empty reply")):
            _, pending = self.service.create_instance("t4")
            rec = self.wait(pending["id"])
        self.assertEqual((rec["status"], rec["endpoint_url"], rec["error"]), ("error", None, "empty reply"))
        self.assertFalse(self.service.vendor.instance_status(rec["vendor_ref"])["active"])
        saved = json.loads((Path(self.directory.name) / "instances.json").read_text())
        self.assertEqual(saved["instances"][rec["id"]]["status"], "error")

    def test_catalog_uses_pinned_supplier(self):
        svc = TeGPUService({"state_dir": self.directory.name, "colab_manager": __file__,
                            "colab_profile": "test-supplier"}, "colab")
        rates = {"accounts": {"test-supplier": {"eligible_gpus": ["T4"]}},
                 "targets": {"g4": {"eligible": True}, "t4": {"eligible": True}}}
        with patch.object(svc, "get_pricing", return_value=rates):
            catalog = {g["id"]: g["eligible"] for g in svc.catalog_view()}
            self.assertTrue(catalog["t4"])
            self.assertFalse(catalog["g4"])
            rates["accounts"].clear()
            self.assertTrue(all(g["eligible"] is None for g in svc.catalog_view()))

    def test_vendor_requires_exact_allocation(self):
        vendor = ColabVendor({"colab_manager": __file__})
        vendor._run = Mock(return_value=(0, {"ok": True, "slots": {"1": {"active": True,
                                     "healthy": True, "allocation_id": "new"}}}))
        self.assertFalse(vendor.instance_status({"slot": 1, "allocation_id": "old"})["active"])
        vendor._run.return_value = (0, {"ok": True, "allocation_changed": True})
        self.assertTrue(vendor.terminate({"slot": 1, "allocation_id": "old"})["allocation_changed"])
        vendor._run.assert_called_with(["stop", "--slot", "1", "--expected-allocation-id", "old"], timeout=300)
        with self.assertRaises(VendorError):
            vendor.terminate({"slot": 1})
        vendor._run.return_value = (1, {"ok": False})
        with self.assertRaises(VendorError):
            vendor.instance_status({"slot": 1, "allocation_id": "old"})
        with self.assertRaises(VendorError):
            vendor.terminate({"slot": 1, "allocation_id": "old"})
        vendor._run.return_value = (0, {"ok": True, "slot": 1, "allocation_id": "new",
                                         "endpoint_url": "http://127.0.0.1:19110/v1"})
        vendor.cfg.update(colab_profile="test-supplier", retry_on_503=False)
        ref = vendor.provision({"vendor_target": "t4"})
        self.assertEqual(ref["allocation_id"], "new")
        argv = vendor._run.call_args.args[0]
        self.assertIn("--no-reuse-same-gpu", argv)
        self.assertIn("--no-retry-on-503", argv)
        self.assertEqual(argv[argv.index("--profile") + 1], "test-supplier")

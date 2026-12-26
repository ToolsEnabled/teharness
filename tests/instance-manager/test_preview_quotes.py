"""Read-only quote coordination and freshness. No live provider access."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import json
import http.client
import sys
import threading
import time
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str((Path(__file__).resolve().parents[2] / "instance-manager") / "server"))
import preview


def stamp(age=0):
    return datetime.fromtimestamp(time.time() - age, timezone.utc).isoformat()


class Reading(unittest.TestCase):
    def test_stream_and_json_share_one_verified_read(self):
        path = "/quotes/nebius"
        gpu = preview.gpu
        release = threading.Event()
        first = gpu.Offer(
            "GPU",
            "gpu-private",
            "1gpu-8vcpu-16gb",
            24,
            1.2,
            "test",
            3,
            "private-project",
            0.09,
        )
        second = first._replace(preset="1gpu-16vcpu-40gb", price=2.3)

        def fetch(*, read):
            rows = gpu.Offers()
            rows.append(first)
            read.progress(gpu.Offers(rows))
            self.assertTrue(release.wait(3))
            rows.append(second)
            return rows

        server = preview.ThreadingHTTPServer(("127.0.0.1", 0), preview.Preview)
        thread = threading.Thread(
            target=server.serve_forever, args=(0.03,), daemon=True
        )
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def connect(headers):
            client = http.client.HTTPConnection(*server.server_address, timeout=4)
            self.addCleanup(client.close)
            client.request("GET", path, headers=headers)
            return client.getresponse()

        accept = {"Accept": "application/x-ndjson"}
        joined = threading.Event()

        class Shared(Future):
            def result(self, *args, **kwargs):
                if not self.done():
                    joined.set()
                return super().result(*args, **kwargs)

        with (
            patch.object(preview, "Future", Shared),
            patch.object(gpu, "live_rows", side_effect=fetch) as provider,
            ThreadPoolExecutor(1) as pool,
        ):
            for extra in (
                {},
                {"X-Preview-Quote": "read", "Sec-Fetch-Site": "cross-site"},
            ):
                self.assertEqual(connect({**accept, **extra}).status, 403)
            provider.assert_not_called()
            try:
                readers = [
                    connect({**accept, "X-Preview-Quote": "read"}) for _ in range(2)
                ]
                for response in readers:
                    self.assertEqual(
                        response.getheader("Content-Type"), "application/x-ndjson"
                    )
                    event = json.loads(response.readline())
                    self.assertTrue(event["loading"])
                    self.assertGreater(event["ttl"], 0)
                    self.assertNotIn("private", json.dumps(event))
                    self.assertEqual([item["rate"] for item in event["items"]], [1.29])
                pending = pool.submit(connect, {"X-Preview-Quote": "read"})
                self.assertTrue(joined.wait(2))
            finally:
                release.set()
            plain = pending.result(timeout=2)
            self.assertEqual(plain.getheader("Content-Type"), "application/json")
            complete = json.load(plain)
            for response in readers:
                final = json.loads(response.readline())
                self.assertFalse(final["loading"])
                self.assertEqual(response.read(), b"")
                self.assertEqual(final["items"], complete["items"])
                self.assertEqual(len(final["items"]), 2)
                self.assertEqual(final["checked"], event["checked"])
            provider.assert_called_once()

    def test_diagnostics_log_only_the_failed_stage(self):
        def fail(*, read):
            read.stage = "capacity"
            raise ValueError("private provider output")

        with patch.object(preview.gpu,"live_rows",side_effect=fail), self.assertLogs("preview", level="WARNING") as log:
            with self.assertRaises(ValueError):
                preview.query("/quotes/nebius")
        self.assertIn("capacity",log.output[0])
        self.assertNotIn("private",log.output[0])

    def test_interrupted_read_does_not_promote_progress_to_final(self):
        release = threading.Event()

        def fetch(path, progress):
            progress(dict(checked=stamp(), ttl=20, items=[{"rate": 1}]))
            release.wait(2)
            raise ValueError("offline")

        with patch.object(preview, "query", side_effect=fetch):
            events = preview.quote_events("/quotes/nebius")
            self.assertTrue(next(events)["loading"])
            release.set()
            with self.assertRaisesRegex(ValueError, "offline"):
                next(events)

    def test_partial_provider_estimate_is_visible_on_the_web(self):
        data = dict(
            source="live",
            fetched_at=stamp(),
            partial=True,
            gpus=[
                dict(name="GPU", region="test", vram=16, total_usd_hr=1.5, available=2)
            ],
        )
        result = preview.public_quote("/quotes/nebius", data)
        self.assertTrue(result["partial"])
        self.assertEqual(len(result["items"]), 1)

    def test_two_tabs_share_inflight_read_and_next_request_is_fresh(self):
        for failed in [False, True]:
            entered = threading.Event()
            joined = threading.Event()
            resume = threading.Event()

            class Shared(Future):
                def result(self, *args, **kwargs):
                    if not self.done():
                        joined.set()
                    return super().result(*args, **kwargs)

            def read(path, progress=None):
                if path == "/quotes/nebius":
                    entered.set()
                    if not resume.wait(4):
                        raise AssertionError("Waiter did not join")
                    if failed:
                        raise ValueError("offline")
                return dict(checked=stamp(), ttl=29, items=[])

            with patch.object(preview, "Future", Shared), patch.object(
                preview, "query", side_effect=read
            ) as query, ThreadPoolExecutor(3) as pool:
                first = pool.submit(preview.read_quotes, "/quotes/nebius")
                self.assertTrue(entered.wait(2))
                second = pool.submit(preview.read_quotes, "/quotes/nebius")
                self.assertTrue(joined.wait(2))
                other = pool.submit(preview.read_quotes, "/quotes/colab")
                self.assertGreater(other.result(timeout=2)["ttl"], 0)
                self.assertEqual(query.call_count, 2)
                resume.set()
                if failed:
                    for job in [first, second]:
                        with self.assertRaisesRegex(ValueError, "offline"):
                            job.result()
                    failed = False
                else:
                    self.assertEqual(first.result()["checked"], second.result()["checked"])
                self.assertFalse(preview._reading)
                preview.read_quotes("/quotes/nebius")
                self.assertEqual(query.call_count, 3)

    def test_no_stale_simulated_or_invalid_readings(self):
        q = dict(source="live", fetched_at=stamp(), gpus=[])
        for bad in (dict(fetched_at=stamp(35)), dict(fetched_at=stamp(-20)), dict(simulated=True)):
            with self.assertRaises(ValueError):
                preview.public_quote("/quotes/nebius", {**q, **bad})
        q["gpus"] = [None, {}, dict(total_usd_hr=float("nan")), dict(
            name="Private GPU", region="EU", preset="1gpu-4vcpu-16gb",
            total_usd_hr=1.27, vram=24, available=4,
        )]
        r = preview.public_quote("/quotes/nebius", q)
        self.assertEqual(len(r["items"]), 1)
        self.assertTrue(r["partial"])
        self.assertEqual(r["items"][0]["rate"], 1.27)

    def test_only_fresh_selected_runtime_data_in_public_payload(self):
        key = "private-profile"
        selected = {"sampled_epoch": time.time()-9}
        q = dict(source="colab_ccu", active_profile=key, accounts={key:selected},
                 ok=True, fetched_at=stamp(), active_burn_cu_hr=0,
                 targets={t: {} for t in preview.GPU_NAMES})
        row = q["targets"]["g4"]
        row.update(source="live_ccu_info", live_now=True, observed_account=key,
                   observed_at=stamp(), rate_cu_hr=0)
        def read():
            result = preview.public_quote("/quotes/colab", q)
            self.assertNotIn(key, json.dumps(result))
            self.assertLessEqual(result["ttl"], 21)
            return next(i["rate"] for i in result["items"] if i["name"] == "G4")
        self.assertEqual(read(), 0)
        row["observed_at"] = stamp(45)
        self.assertIsNone(read())
        row.update(observed_at=stamp(), observed_account="other")
        self.assertIsNone(read())
        selected["sampled_epoch"] = time.time()-40
        with self.assertRaises(ValueError):
            read()


if __name__ == "__main__":
    unittest.main()

"""No real supplier, credentials, browsers or spending required."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import os
# Nebius-only checks isolate TEGPU_VAST="0" per-test in setUp(); Vast rows are covered by test_vast_rows.py.

import contextlib
import io
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch, Mock
from cli import tegpu_nebius as cloud
from server.tegpu_server import TeGPUService
from server.vendors import VendorError

SAMPLE = cloud.Offer(
    "H200", "gpu-h200-sxm", "1gpu-16vcpu-200gb", 141, 4.1, "test", 2, "prj", 0.02
)


def entry(qty=1, state="DATA_STATE_FRESH", gpus=1):
    return dict(
        spec=dict(
            region="test",
            compute_instance=dict(
                platform=SAMPLE.platform,
                preset=dict(name=SAMPLE.preset, resources=dict(gpu_count=gpus)),
                gpu_memory_gigabytes=141,
            ),
        ),
        status=dict(on_demand=dict(available=qty, data_state=state)),
    )


def _isolate_nebius_only(case):
    """Isolate Nebius-only pricing tests from cross-module TEGPU_VAST / cloud.PROFILE state during unittest discover."""
    p_env = patch.dict(os.environ, {"TEGPU_VAST": "0"})
    p_env.start()
    case.addCleanup(p_env.stop)
    p_vast = patch.object(cloud, "vast_enabled", return_value=False)
    p_vast.start()
    case.addCleanup(p_vast.stop)
    prev_profile = cloud.PROFILE
    cloud.PROFILE = None
    case.addCleanup(setattr, cloud, "PROFILE", prev_profile)


class ProviderQuote(unittest.TestCase):
    def setUp(self):
        _isolate_nebius_only(self)

    def provider(self, skip=None):
        calls = []

        def read(*args, **kwargs):
            if args[:3] == ("iam", "v2", "tenant"):
                return [{"metadata": {"id": "tenant"}}]
            if args[:3] == ("iam", "v2", "project"):
                return [
                    dict(
                        metadata=dict(id=p, parent_id="tenant"),
                        spec=dict(region="test"),
                        status=dict(project_state="ACTIVE"),
                    )
                    for p in ("alpha", "beta")
                ]
            if args[:2] == ("capacity", "resource-advice"):
                second = entry()
                second["spec"]["compute_instance"]["preset"]["name"] = "1gpu-8vcpu-80gb"
                return [entry(), second]
            self.assertEqual(
                args[:4], ("billing", "v1alpha1", "calculator", "estimate")
            )
            kind = "disk" if "disk" in args[4] else "compute"
            calls.append((kind, args[5]))
            if skip and skip(kind, args):
                raise ValueError("No estimate returned")
            price = (0.05 if args[5] == "alpha" else 0.07) if kind == "disk" else 1.09
            return {"hourly_cost": {"general": {"total": {"cost": str(price)}}}}

        return read, calls

    def test_project_and_capacity_lookups_overlap_and_early_prices_have_both_parts(
        self,
    ):
        barrier = threading.Barrier(2)
        provider, calls = self.provider()

        def lookup(*args, **kwargs):
            if args[:3] == ("iam", "v2", "project") or args[:2] == (
                "capacity",
                "resource-advice",
            ):
                barrier.wait(1)
            return provider(*args, **kwargs)

        with patch.object(cloud, "cloud", side_effect=lookup):
            result = cloud.live_rows()
        self.assertEqual(len(result), 4)
        self.assertEqual(len(calls), 6)

    def test_optional_large_quote_belongs_to_the_same_project_and_snapshot(self):
        read, calls = self.provider()

        def sized(*args, **kwargs):
            result = read(*args, **kwargs)
            if "160" in args:
                result["hourly_cost"]["general"]["total"]["cost"] = (
                    "0.15" if args[5] == "alpha" else "0.17"
                )
            return result

        with patch.object(cloud, "cloud", side_effect=sized):
            offers = cloud.live_rows(read=cloud.QuoteRead(include_large=True))
            self.assertEqual([r.rate160 for r in offers], [1.24, 1.24, 1.26, 1.26])
            self.assertTrue(all(r.disk_gib == 100 for r in offers))
            self.assertEqual(calls.count(("disk", "alpha")), 4)
            self.assertEqual(calls.count(("disk", "beta")), 4)
            self.assertTrue(all(r.rate_for_disk(288) > 0 and r.rate_for_disk(352) > 0 for r in offers))
            large = cloud.live_rows(read=cloud.QuoteRead(disk_gib=160))
            self.assertTrue(all(r.disk_gib == 160 for r in large))
            self.assertEqual([round(r.total, 7) for r in large], [r.rate160 for r in offers])

    def test_failure_of_large_disk_estimate_preserves_standard_offers(self):
        read, _ = self.provider(lambda kind, args: "160" in args)
        with patch.object(cloud, "cloud", side_effect=read):
            offers = cloud.live_rows(read=cloud.QuoteRead(include_large=True))
        self.assertEqual(len(offers), 4)
        self.assertTrue(offers.partial)
        self.assertFalse(any("rate160" in r for r in cloud.quote_payload(offers, offers.checked)["gpus"]))

    def test_larger_disk_is_published_while_unrelated_hosts_are_still_loading(self):
        seen = threading.Event()
        standard = threading.Event()
        snapshots = []

        def receive(rows):
            snapshots.append(rows)
            if any(row.project == "alpha" and row.rate160 for row in rows):
                seen.set()
            if any(row.project == "alpha" and row.rate160 == 0 for row in rows):
                standard.set()

        def timed(kind, args):
            if kind == "disk" and "160" in args and args[5] == "alpha":
                self.assertTrue(standard.wait(3), "the first 100 GiB price was held back")
            if kind == "compute" and args[5] == "beta":
                self.assertTrue(seen.wait(3), "a different host blocked the 160 GiB price")
            return False

        read, _ = self.provider(timed)
        with patch.object(cloud, "cloud", side_effect=read):
            done = cloud.live_rows(read=cloud.QuoteRead(include_large=True, progress=receive))
        self.assertTrue(seen.is_set())
        self.assertCountEqual(snapshots[-1], done)
        self.assertTrue(any(row.rate160 == 0 for row in snapshots[0]))
        for snapshot in snapshots:
            self.assertEqual(snapshot.checked, done.checked)
            self.assertEqual(snapshot.expires, done.expires)
            for row in snapshot:
                if row.rate160:
                    self.assertAlmostEqual(row.rate160, 1.14 if row.project == "alpha" else 1.16)

    def test_larger_disk_ready_before_compute_uses_same_projects_only(self):
        provider, _ = self.provider()
        disk_done = threading.Event()
        def read(*args, **kwargs):
            result = provider(*args, **kwargs)
            if "160" in args and args[5] == "beta":
                result["hourly_cost"]["general"]["total"]["cost"] = "0.33"
                disk_done.set()
            elif len(args) > 5 and args[5] == "beta" and "compute" in args[4]:
                self.assertTrue(disk_done.wait(3))
            return result
        snapshots = []
        with patch.object(cloud, "cloud", side_effect=read):
            done = cloud.live_rows(read=cloud.QuoteRead(include_large=True, progress=snapshots.append))
        self.assertCountEqual(done, snapshots[-1])
        for row in done:
            self.assertAlmostEqual(row.rate160, 1.14 if row.project == "alpha" else 1.42)


    def test_each_refresh_prices_storage_once_per_project(self):
        read, calls = self.provider()
        with patch.object(cloud, "cloud", side_effect=read):
            for _ in range(2):
                offers = cloud.live_rows()
                self.assertEqual(len(offers), 4)
                self.assertEqual(
                    [(r.project, r.disk) for r in offers],
                    [("alpha", 0.05)] * 2 + [("beta", 0.07)] * 2,
                )
                self.assertFalse(offers.partial)
                for project in ("alpha", "beta"):
                    self.assertEqual(calls.count(("disk", project)), 1)
                    self.assertEqual(calls.count(("compute", project)), 2)
                calls.clear()

    def test_one_failed_estimate_keeps_only_independently_priced_offers(self):
        for component, expected in (("disk", 2), ("compute", 3)):
            read, _ = self.provider(
                lambda kind, args: kind == component
                and args[5] == "beta"
                and (kind == "disk" or SAMPLE.preset in args)
            )
            with patch.object(cloud, "cloud", side_effect=read):
                with contextlib.redirect_stdout(io.StringIO()) as text:
                    cloud.main(["--json"])
                result = json.loads(text.getvalue())
                self.assertTrue(result["partial"])
                self.assertEqual(len(result["gpus"]), expected)
                self.assertNotIn("alpha", text.getvalue())
                self.assertTrue(all(r["total_usd_hr"] > 1.09 for r in result["gpus"]))
        read, _ = self.provider(lambda *_: True)
        with (
            patch.object(cloud, "cloud", side_effect=read),
            self.assertRaises(ValueError),
        ):
            cloud.live_rows()

    def test_progress_excludes_unpriced_components_and_keeps_the_original_expiry(self):
        for part in ("disk", "compute"):
            with self.subTest(part=part):
                visible = threading.Event()
                frames = []

                def publish(rows):
                    frames.append(rows)
                    visible.set()

                def delay(kind, args):
                    if kind == part and args[5] == "alpha":
                        self.assertTrue(
                            visible.wait(2), "unrelated project was blocked"
                        )
                    return False

                provider, _ = self.provider(delay)
                read = cloud.QuoteRead(progress=publish)
                with patch.object(cloud, "cloud", side_effect=provider):
                    offers = cloud.live_rows(read=read)
                self.assertTrue(frames)
                self.assertEqual({r.project for r in frames[0]}, {"beta"})
                self.assertLess(len(frames[0]), len(offers))
                self.assertCountEqual(frames[-1], offers)
                for frame in frames:
                    self.assertEqual(frame.expires, offers.expires)
                    self.assertEqual(frame.checked, offers.checked)
                    self.assertEqual(len(frame), len({r.identity for r in frame}))
                    self.assertTrue(all(r.disk > 0 and r.price > 0 for r in frame))

    def test_review_from_the_first_verified_frame_cancels_unfinished_reads(self):
        shown = threading.Event()
        read = []
        end = time.monotonic() + 3

        def load(control):
            read.append(control)
            frame = cloud.Offers()
            frame.append(SAMPLE)
            control.progress(frame)
            while time.monotonic() < end and not control.cancelled:
                time.sleep(0.002)
            return frame

        def draw(d, rows, index, *args, **kwargs):
            if rows:
                self.assertIsNotNone(kwargs["reading"])
                shown.set()
            return ""

        def press(_, timeout):
            self.assertLess(time.monotonic(), end)
            if shown.is_set():
                return "ENTER"
            time.sleep(0.002)

        design = Mock(MOUSE_ON="", MOUSE_OFF="")
        design.read_key.side_effect = press
        design.pointer.side_effect = lambda key, _: key
        with (
            patch.object(cloud, "gpu_frame", side_effect=draw),
            patch.object(cloud.sys, "stdin", Mock()),
            patch("termios.tcgetattr", return_value=[]),
            patch("termios.tcsetattr"),
            patch("tty.setraw"),
            patch.object(cloud, "start") as start,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            row, _, expires = cloud.gpu_picker(design, load)
        self.assertEqual(row, SAMPLE)
        self.assertTrue(read[0].cancelled)
        self.assertGreater(expires, time.monotonic())
        start.assert_not_called()

    def test_stopping_read_does_not_start_another_provider_command(self):
        read = cloud.QuoteRead()
        read.cancel()
        with (
            patch.object(cloud.subprocess, "Popen") as spawn,
            self.assertRaises(ValueError),
        ):
            cloud.live_rows(read=read)
        spawn.assert_not_called()

    def test_arriving_estimates_keep_offer_order_and_selection_across_a_gap(self):
        cheap = SAMPLE._replace(preset="other", price=1.1)
        third = SAMPLE._replace(preset="last", price=0.25)
        rows = [cheap, SAMPLE]
        order, idx = cloud._picker_order(rows, [SAMPLE.identity], SAMPLE.identity)
        self.assertEqual((rows, idx), ([SAMPLE, cheap], 0))
        rows = [third, cheap]
        order, idx = cloud._picker_order(rows, order, SAMPLE.identity)
        self.assertEqual(rows, [cheap, third])
        self.assertIsNone(idx)
        rows = [SAMPLE, third, cheap]
        order, idx = cloud._picker_order(rows, order, SAMPLE.identity)
        self.assertEqual(rows, [cheap, third, SAMPLE])
        self.assertEqual(rows[idx], SAMPLE)

    def test_picker_cancels_during_refresh_and_keeps_selected_offer_after_reorder(self):
        for cancel in (False, True):
            with self.subTest(cancel=cancel):
                self.exercise_picker(cancel)

    def test_disappearing_selection_never_reviews_another_offer_by_accident(self):
        for choose in ("1", "DOWN", "pick:0"):
            with self.subTest(choose=choose):
                self.exercise_picker(False, choose)

    def exercise_picker(self, cancel, choose=None):
        design = Mock(MOUSE_ON="", MOUSE_OFF="")
        design.MOVES = {"DOWN"}
        design.move.return_value = 1
        design.pointer.side_effect = lambda key, _: key
        design.display_changed.return_value = False
        other = SAMPLE._replace(preset="1gpu-12vcpu-90gb")
        phase = 0
        reads = []
        release = threading.Event()
        ready = threading.Event()
        shown = []

        def load(read):
            reads.append(read)
            if len(reads) == 1:
                return [SAMPLE, other]
            ready.set()
            if not cancel:
                self.assertTrue(release.wait(2))
            else:
                end = time.monotonic() + 2
                while not read.cancelled and time.monotonic() < end:
                    time.sleep(0.001)
                self.assertTrue(read.cancelled)
            return [SAMPLE] if choose else [other, SAMPLE]

        def frame(d, rows, idx, *args, **kwargs):
            if rows:
                shown.append(rows[idx] if idx is not None else None)
            return ""

        end = time.monotonic() + 3

        def press(_, timeout):
            nonlocal phase
            self.assertLess(time.monotonic(), end)
            if phase == 0 and shown:
                phase = 1
                return "DOWN"
            if phase == 1:
                self.assertEqual(shown[-1], other)
                phase = 2
                return "R"
            if phase == 2 and ready.is_set():
                phase = 3
                if cancel:
                    return "ESC"
                shown.clear()
                release.set()
                return "R"
            if phase == 3 and shown:
                if choose:
                    self.assertIsNone(shown[-1])
                    phase = 4
                return "ENTER"
            if phase == 4:
                phase = 5
                return choose
            if phase == 5:
                self.assertEqual(shown[-1], SAMPLE)
                return "ENTER"
            time.sleep(0.001)

        design.read_key.side_effect = press
        with (
            patch.object(cloud, "gpu_frame", side_effect=frame),
            patch.object(cloud.sys, "stdin", Mock()),
            patch("termios.tcgetattr", return_value=[]),
            patch("termios.tcsetattr") as restored,
            patch("tty.setraw"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            if cancel:
                with self.assertRaises(SystemExit):
                    cloud.gpu_picker(design, load)
                self.assertTrue(reads[-1].cancelled)
            else:
                row, _, _ = cloud.gpu_picker(design, load)
                self.assertEqual(row, SAMPLE if choose else other)
                if choose:
                    self.assertEqual(phase, 5)
            self.assertEqual(len(reads), 2)
            restored.assert_called_once()

    def test_cancel_in_flight_stops_only_the_read_command(self):
        read = cloud.QuoteRead()
        entered = threading.Event()
        done = threading.Event()
        child = Mock(returncode=-9)
        child.kill.side_effect = done.set

        def waiting(timeout):
            entered.set()
            self.assertTrue(done.wait(2))
            return "", ""

        child.communicate.side_effect = waiting
        with (
            patch.object(cloud.subprocess, "Popen", return_value=child) as spawn,
            cloud.ThreadPoolExecutor(1) as pool,
        ):
            job = pool.submit(cloud.live_rows, read=read)
            self.assertTrue(entered.wait(2))
            read.cancel()
            with self.assertRaises(ValueError):
                job.result(timeout=1)
            child.kill.assert_called_once()
            spawn.assert_called_once()

    def test_read_retry_only_for_transport_errors_inside_original_window(self):
        read = cloud.QuoteRead()
        deadline = read.deadline
        args = ("iam", "v2", "tenant", "list", "--all")
        error = Mock(returncode=1, stdout="", stderr="rpc error: code = Unavailable")
        success = Mock(returncode=0, stdout="[]", stderr="")
        with patch.object(read, "run", side_effect=[error, success]) as call:
            self.assertEqual(cloud.cloud(*args, read=read), [])
            self.assertEqual(call.call_count, 2)
            self.assertEqual(call.call_args_list[0], call.call_args_list[1])
            self.assertEqual(read.deadline, deadline)
        with patch.object(read, "run", return_value=error) as call:
            read.deadline = time.monotonic() + 1
            with self.assertRaisesRegex(ValueError, "temporarily unavailable"):
                cloud.cloud(*args, read=read)
            call.assert_called_once()

    def test_retry_stops_on_cancellation_and_never_replays_a_mutation(self):
        error = Mock(returncode=1, stdout="", stderr="connection reset by peer")
        read = cloud.QuoteRead()

        def cancel(*args):
            read.cancel()
            return error

        with patch.object(read, "run", side_effect=cancel) as call:
            with self.assertRaises(ValueError):
                cloud.cloud("iam", "v2", "tenant", "list", "--all", read=read)
            call.assert_called_once()
        for action in ("create", "delete"):
            with patch.object(cloud.subprocess, "run", return_value=error) as call:
                with self.assertRaises(ValueError):
                    cloud.cloud("compute", "instance", action, "--async")
                call.assert_called_once()
        for reason in ("quota", "permissiondenied", "unauthenticated", "rate limit"):
            result = Mock(
                returncode=1, stdout="", stderr=reason + " service unavailable"
            )
            self.assertFalse(cloud._temporary_read_error(result))

    def test_async_instance_mutations_accept_a_plain_operation_id(self):
        output = Mock(returncode=0, stdout="operation-123\n", stderr="")
        with patch.object(cloud.subprocess, "run", return_value=output):
            self.assertEqual(
                cloud.cloud("compute", "instance", "create", "--async"), {}
            )
            self.assertEqual(
                cloud.cloud("compute", "instance", "delete", "--async"), {}
            )
            with self.assertRaisesRegex(ValueError, "unexpected response"):
                cloud.cloud("compute", "instance", "list")

    def test_capacity_is_current_and_deduplicated(self):
        rows = cloud.available(
            dict(items=[entry(2), entry(5), entry(7, "STALE"), entry(8, gpus=8)]),
            {"test": ["prj"]},
        )
        self.assertEqual([r.count for r in rows], [5])
        self.assertEqual(cloud.available(dict(items=[entry(0)]), {"test": ["prj"]}), [])
        self.assertEqual(
            cloud.available(dict(items=[entry()]), {"elsewhere": ["prj"]}), []
        )
        self.assertEqual(cloud.items({}), [])
        with self.assertRaises(ValueError):
            cloud.items({"invalid": 1})

    def test_calculator_refreshes_both_components(self):
        def response(price):
            return dict(hourly_cost=dict(general=dict(total=dict(cost=str(price)))))

        with patch.object(
            cloud,
            "cloud",
            side_effect=[response(2), response(0.02), response(3), response(0.03)],
        ) as api:
            self.assertAlmostEqual(cloud.priced(SAMPLE).total, 2.02)
            self.assertAlmostEqual(cloud.priced(SAMPLE).total, 3.03)
            self.assertEqual(api.call_count, 4)
        for val in [0, -1, "nan", "inf", True]:
            with (
                patch.object(cloud, "cloud", return_value=response(val)),
                self.assertRaises(ValueError),
            ):
                cloud.priced(SAMPLE)

    def test_recheck_rejects_moved_or_missing_price_and_ambiguous_region(self):
        for changed in [
            [],
            [SAMPLE._replace(project="another")],
            [SAMPLE._replace(price=8)],
            [SAMPLE._replace(disk=0.1)],
        ]:
            with (
                patch.object(cloud, "live_rows", return_value=changed),
                self.assertRaises(ValueError),
            ):
                cloud.confirm_quote(SAMPLE)
        with self.assertRaises(ValueError):
            cloud.choose([SAMPLE, SAMPLE._replace(region="other")], SAMPLE.platform)

    def test_sleep_or_reversed_clock_during_read_cannot_renew_an_offer(self):
        for delay in (-1, 31):
            with (
                self.subTest(delay=delay),
                patch.object(cloud, "fetch_offers", return_value=[SAMPLE]),
                patch.object(cloud.time, "time", side_effect=[100, 100 + delay]),
                self.assertRaises(ValueError),
            ):
                cloud.live_rows()
        read = cloud.QuoteRead()
        with (
            patch.object(cloud.time, "time", return_value=read.observed + 26),
            patch.object(cloud.subprocess, "Popen") as spawn,
            self.assertRaises(ValueError),
        ):
            read.run(["nebius", "list"])
        spawn.assert_not_called()

    def test_enter_after_sleep_refreshes_before_selecting(self):
        design = Mock(MOUSE_ON="", MOUSE_OFF="", MOVES=())
        design.pointer.side_effect = lambda key, _: key
        design.display_changed.return_value = False
        clock = [100]
        calls, flashes = [], []
        end = time.monotonic() + 2

        def fetch(read):
            calls.append(read)
            rows = cloud.Offers()
            rows.append(SAMPLE._replace(price=float(len(calls))))
            return rows

        def frame(d, rows, index, *args, **kwargs):
            if rows:
                flashes.append(rows[index].price)
            return ""

        def press(*args):
            self.assertLess(time.monotonic(), end)
            if flashes and flashes[-1] == 1 and clock[0] == 100:
                clock[0] += 35
                return "ENTER"
            if flashes and flashes[-1] == 2:
                return "ENTER"
            time.sleep(0.001)

        design.read_key.side_effect = press
        with (
            patch.object(cloud.time, "time", side_effect=lambda: clock[0]),
            patch.object(cloud, "gpu_frame", side_effect=frame),
            patch.object(cloud.sys, "stdin", Mock()),
            patch("termios.tcgetattr", return_value=[]),
            patch("termios.tcsetattr"),
            patch("tty.setraw"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            row, _, _ = cloud.gpu_picker(design, fetch)
        self.assertEqual(row.price, 2)
        self.assertEqual(len(calls), 2)

    def test_slow_or_failed_read_never_uses_previous_offer(self):
        with (
            patch.object(cloud, "fetch_offers", return_value=[SAMPLE]),
            patch.object(cloud.time, "monotonic", side_effect=[1, 32]),
            self.assertRaises(ValueError),
        ):
            cloud.live_rows()
        with (
            patch.object(cloud, "cloud", side_effect=ValueError("offline")),
            self.assertRaisesRegex(ValueError, "offline"),
        ):
            cloud.main(["--json"])

    def test_preview_never_starts(self):
        with (
            patch.object(cloud, "live_rows", return_value=[SAMPLE]),
            patch.object(cloud, "start") as start,
        ):
            with contextlib.redirect_stdout(io.StringIO()) as text:
                cloud.main(["--json"])
                result = json.loads(text.getvalue())
                self.assertEqual(result["source"], "live")
                self.assertFalse(result["reservation"])
                self.assertAlmostEqual(result["gpus"][0]["total_usd_hr"], 4.12)
            with self.assertRaises(ValueError):
                cloud.main(["--trial", "--json"])
            start.assert_not_called()

    def test_no_launch_on_cancel_or_price_change(self):
        subnet = dict(items=[dict(metadata=dict(parent_id="prj", name="sn", id="sub"))])
        argv = [
            "--trial",
            "--region",
            "test",
            "--gpu",
            SAMPLE.platform,
            "--subnet",
            "sub",
        ]
        with (
            patch.object(cloud, "list_resources", return_value=subnet),
            patch.object(cloud, "live_rows", return_value=[SAMPLE]),
            patch.object(cloud, "start") as launch,
            patch.object(cloud.sys.stdin, "isatty", return_value=True),
            contextlib.redirect_stdout(io.StringIO()),
            patch.object(cloud.sys.stdout, "isatty", return_value=True),
        ):
            with patch("builtins.input", return_value=""):
                cloud.main(argv)
            with (
                patch("builtins.input", return_value="RENT"),
                patch.object(cloud, "confirm_quote", side_effect=ValueError("changed")),
                self.assertRaises(ValueError),
            ):
                cloud.main(argv)
            launch.assert_not_called()

    def test_unrelated_resource_is_never_deleted(self):
        rec = dict(project="prj", name="trial", tag="x", id="vm1", state="allocated")
        for different in [
            dict(parent_id="wrong"),
            dict(id="wrong"),
            dict(labels={"tegpu": "wrong"}),
        ]:
            meta = dict(
                name=rec["name"], parent_id="prj", id="vm1", labels={"tegpu": "x"}
            )
            meta.update(different)
            with (
                tempfile.TemporaryDirectory() as temp,
                patch.object(
                    cloud,
                    "list_resources",
                    return_value={"items": [dict(metadata=meta)]},
                ),
                patch.object(cloud, "cloud") as api,
            ):
                cloud.save(Path(temp), rec)
                with self.assertRaises(ValueError):
                    cloud.release(Path(temp))
                api.assert_not_called()

    def test_agent_error_releases_own_allocation(self):
        def vm(record):
            return dict(
                metadata=dict(id="vm1"),
                status=dict(
                    state="RUNNING",
                    network_interfaces=[dict(public_ip_address=dict(address="ip"))],
                ),
            )

        with (
            tempfile.TemporaryDirectory() as temp,
            patch.object(cloud, "STATE", Path(temp)),
            patch.object(cloud, "arm") as arm,
            patch.object(cloud, "cloud") as api,
            patch.object(cloud, "exact_vm", side_effect=[vm(None), vm(None), None]),
            patch.object(cloud, "list_resources", return_value={"items": []}),
            patch.object(cloud, "run_session", side_effect=ValueError("Agent failed")),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            with self.assertRaisesRegex(ValueError, "Agent failed"):
                cloud.start("prj", "sub", SAMPLE, "solo")
            arm.assert_called_once()
            self.assertEqual(
                api.call_args.args,
                ("compute", "instance", "delete", "--id", "vm1", "--async"),
            )
            folder = next(Path(temp).glob("tegpu-*"))
            self.assertEqual(cloud.current(folder)["state"], "released")
            cloud.release(folder)
            self.assertEqual(api.call_count, 2)

    def test_network_setup_idempotent_and_label_guarded(self):
        network = {
            "metadata": {
                "id": "n",
                "name": "tegpu-trial",
                "parent_id": "prj",
                "labels": {"tegpu": "trial"},
            }
        }
        subnet = {
            "metadata": {
                "id": "s",
                "name": "tegpu-trial-subnet",
                "parent_id": "prj",
                "labels": {"tegpu": "trial"},
            },
            "spec": {"network_id": "n"},
        }
        with (
            patch.object(cloud, "cloud") as api,
            patch.object(cloud, "list_resources", side_effect=[[network], [subnet]]),
        ):
            self.assertEqual(cloud.trial_network("prj"), "s")
            api.assert_not_called()
        network["metadata"]["labels"] = {}
        with (
            patch.object(cloud, "list_resources", return_value=[network]),
            self.assertRaises(ValueError),
        ):
            cloud.trial_network("prj")

    def test_colab_discards_stale_wrong_profile_and_missing_data(self):
        with tempfile.TemporaryDirectory() as temp:
            service = TeGPUService({"state_dir": temp}, "sim")
            service.vendor_name = "colab"
            service.vendor = Mock()
            row = dict(
                source="live_ccu_info",
                observed_account="one",
                live_now=True,
                rate_cu_hr=2.5,
            )
            account = dict(targets={"t4": row}, eligible_gpus=["T4"], rate_cu_hr=2.5)
            data = dict(
                ok=True,
                source="colab_ccu",
                fetched_epoch=time.time(),
                active_profile="one",
                accounts={"one": account},
            )
            service.vendor.pricing.return_value = data

            def rate():
                return next(g for g in service.catalog_view() if g["id"] == "t4")[
                    "cost_cu_hr"
                ]

            self.assertEqual(rate(), 2.5)
            row["observed_account"] = "other"
            self.assertIsNone(rate())
            row["observed_account"] = "one"
            data["fetched_epoch"] -= 60
            self.assertIsNone(rate())
            service.vendor.pricing.side_effect = VendorError("unavailable")
            service._pricing_cache = data
            self.assertIsNone(rate())

    def test_nebius_bin_falls_back_to_local_bin_when_path_omits_it(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            local_bin = home / ".local/bin"
            local_bin.mkdir(parents=True)
            exe = local_bin / "nebius"
            exe.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            exe.chmod(0o755)
            with (
                patch.object(cloud.Path, "home", return_value=home),
                patch.object(cloud.shutil, "which", return_value=None),
            ):
                self.assertEqual(cloud._nebius_bin(), str(exe))
            with (
                patch.object(cloud.Path, "home", return_value=home),
                patch.object(cloud.shutil, "which", return_value="/usr/local/bin/nebius"),
            ):
                self.assertEqual(cloud._nebius_bin(), "nebius")

    def test_preemptible_offers_compute_live_30d_stats_and_drop_inverted_spot(self):
        def read(*args, **kwargs):
            if args[:3] == ("iam", "v2", "tenant"):
                return [{"metadata": {"id": "tenant"}}]
            if args[:3] == ("iam", "v2", "project"):
                return [
                    dict(
                        metadata=dict(id="prj-" + r, parent_id="tenant"),
                        spec=dict(region=r),
                        status=dict(project_state="ACTIVE"),
                    )
                    for r in ("eu-north1", "uk-south2")
                ]
            if args[:2] == ("capacity", "resource-advice"):
                return [
                    dict(
                        spec=dict(
                            region="eu-north1",
                            compute_instance=dict(
                                platform="gpu-h100-sxm",
                                preset=dict(name="1gpu-16vcpu-200gb", resources=dict(gpu_count=1)),
                                gpu_memory_gigabytes=80,
                            ),
                        ),
                        status=dict(
                            on_demand=dict(available=8, data_state="DATA_STATE_FRESH"),
                            preemptible=dict(available=8, data_state="DATA_STATE_FRESH"),
                        ),
                    ),
                    dict(
                        spec=dict(
                            region="eu-north1",
                            compute_instance=dict(
                                platform="gpu-l40s-a",
                                preset=dict(name="1gpu-8vcpu-32gb", resources=dict(gpu_count=1)),
                                gpu_memory_gigabytes=48,
                            ),
                        ),
                        status=dict(
                            on_demand=dict(available=0, data_state="DATA_STATE_FRESH"),
                            preemptible=dict(available=4, data_state="DATA_STATE_FRESH"),
                        ),
                    ),
                    dict(
                        spec=dict(
                            region="uk-south2",
                            compute_instance=dict(
                                platform="gpu-rtx6000-a",
                                preset=dict(name="1gpu-24vcpu-218gb", resources=dict(gpu_count=1)),
                                gpu_memory_gigabytes=96,
                            ),
                        ),
                        status=dict(
                            on_demand=dict(available=8, data_state="DATA_STATE_FRESH"),
                            preemptible=dict(available=8, data_state="DATA_STATE_FRESH"),
                        ),
                    ),
                ]
            if args[:4] == ("billing", "v1alpha1", "spot-price", "list-series"):
                pts = [{"price": {"value": "1.20"}} for _ in range(9)] + [{"price": {"value": "3.50"}}]
                return [
                    {
                        "region": "eu-north1",
                        "compute_instance": {"platform": "gpu-h100-sxm"},
                        "points": pts,
                    }
                ]
            self.assertEqual(args[:4], ("billing", "v1alpha1", "calculator", "estimate"))
            if "disk" in args[4]:
                return {"hourly_cost": {"general": {"total": {"cost": "0.01"}}}}
            plat = args[args.index("--resource-spec-compute-instance-spec-resources-platform") + 1]
            is_spot = "--resource-spec-compute-instance-spec-preemptible-on-preemption" in args
            prices = {
                ("gpu-h100-sxm", False): "4.50",
                ("gpu-h100-sxm", True): "2.25",
                ("gpu-l40s-a", False): "1.55",
                ("gpu-l40s-a", True): "0.75",
                ("gpu-rtx6000-a", False): "1.80",
                ("gpu-rtx6000-a", True): "4.31",
            }
            return {"hourly_cost": {"general": {"total": {"cost": prices[(plat, is_spot)]}}}}

        with patch.object(cloud, "cloud", side_effect=read):
            offers = cloud.live_rows()
        # Inverted uk-south2 spot ($4.31 >= $1.80 on-demand) is filtered out.
        self.assertEqual(
            [(r.label, r.region, r.tier) for r in offers],
            [
                ("RTX PRO 6000", "uk-south2", "on_demand"),
                ("H100", "eu-north1", "on_demand"),
                ("L40S", "eu-north1", "preemptible"),
                ("H100", "eu-north1", "preemptible"),
            ],
        )
        h100_spot = next(r for r in offers if r.label == "H100" and r.tier == "preemptible")
        self.assertAlmostEqual(h100_spot.total, 2.26)
        self.assertEqual(h100_spot.savings_pct, 50)
        self.assertAlmostEqual(h100_spot.avg_total, 1.44)
        self.assertEqual(h100_spot.evict_30d_pct, 10.0)
        self.assertAlmostEqual(h100_spot.spot_cap, 2.813)
        l40s_spot = next(r for r in offers if r.label == "L40S" and r.tier == "preemptible")
        self.assertTrue(l40s_spot.flat_spot)
        self.assertEqual(l40s_spot.evict_30d_pct, 0.0)
        payload = cloud.quote_payload(offers, offers.checked)
        spot_items = [g for g in payload["gpus"] if g["tier"] == "preemptible"]
        self.assertEqual(len(spot_items), 2)

    def test_gpu_picker_switches_between_on_demand_and_preemptible_matching_host(self):
        from cli import tegpu_terminal as term

        od_h100 = cloud.Offer("H100", "gpu-h100-sxm", "1gpu-16vcpu-200gb", 80, 4.5, "eu-north1", 8, "prj", 0.01)
        sp_l40s = cloud.Offer("L40S", "gpu-l40s-a", "1gpu-8vcpu-32gb", 48, 0.75, "eu-north1", 4, "prj", 0.01,
                              tier="preemptible", on_demand_price=1.55, avg_30d=0.75, p95_30d=0.75, evict_30d_pct=0.0, flat_spot=True)
        sp_h100 = cloud.Offer("H100", "gpu-h100-sxm", "1gpu-16vcpu-200gb", 80, 2.25, "eu-north1", 8, "prj", 0.01,
                              tier="preemptible", on_demand_price=4.5, avg_30d=1.43, p95_30d=2.37, evict_30d_pct=0.0)
        snap = cloud.Offers()
        snap.extend([od_h100, sp_l40s, sp_h100])
        keys = iter(["S", "ENTER"])
        frames = []

        def capture_frame(*args, **kwargs):
            rendered = orig_frame(*args, **kwargs)
            frames.append(term.ANSI.sub("", rendered))
            return rendered

        def next_key(*_):
            if frames and "On-Demand" in frames[-1]:
                return next(keys, "ESC")
            time.sleep(0.002)
            return None

        orig_frame = cloud.gpu_frame
        with (
            patch.object(term, "size", return_value=(96, 26)),
            patch.object(term, "read_key", side_effect=next_key),
            patch.object(cloud, "gpu_frame", side_effect=capture_frame),
            patch.object(cloud.sys, "stdin", Mock()),
            patch("termios.tcgetattr", return_value=[]),
            patch("termios.tcsetattr"),
            patch("tty.setraw"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            chosen, _, _ = cloud.gpu_picker(term, lambda _read: snap)
        self.assertEqual(chosen, sp_h100)
        self.assertTrue(any("Preemptible · Spot (2)" in f for f in frames))
        self.assertTrue(any("30d avg $1.44/h" in f and "30d eviction 0.0%" in f for f in frames))

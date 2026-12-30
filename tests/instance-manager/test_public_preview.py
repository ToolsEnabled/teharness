"""Offline public price browser, portable setup and PTY checks."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
from contextlib import redirect_stdout
from concurrent.futures import ThreadPoolExecutor
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import struct
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
os.environ["TEGPU_VAST"] = "0"  # Nebius-only checks; Vast rows are covered by test_vast_rows.py
sys.path.insert(0, str(ROOT))
from cli import tegpu_launcher as app, tegpu_rent as rental

try:
    import pexpect
except ImportError:
    pexpect = None


def item(**values):
    return dict(dict(name="L40S", region="eu-north1", available=2, vcpu=8, ram=32,
                     vram=48, rate=1.2356), **values)


def feed(**values):
    return dict(dict(checked=app.cloud.timestamp(), ttl=25, items=[item()]), **values)


def line(loading=False, **values):
    frame = dict(feed(**values), loading=loading)
    frame.setdefault("partial", loading)
    return json.dumps(frame).encode() + b"\n"


class Stream(io.BytesIO):
    status = 200

    def __init__(self, *lines, **headers):
        super().__init__(b"".join(lines))
        self.headers = {"Content-Type": "application/x-ndjson; charset=utf-8", **headers}

    def getheader(self, name, default):
        return self.headers.get(name, default)


class Reply:
    status = 200

    def __init__(self, data=None):
        self.data = data

    def getheader(self, name, default):
        return "application/json; charset=utf-8"

    def read(self, size):
        return json.dumps(self.data or feed()).encode()[:size]


def blocked(*args, **kwargs):
    raise AssertionError("A public preview attempted a provider action.")


def fake_entrypoint(progressive=False):
    """Exercise both real entry points with a deterministic, local response."""
    class DelayedDisk(Stream):
        def __init__(self):
            host = item(name="H200", vram=141, rate=5.0)
            super().__init__(line(True), line(True, items=[item(), host]),
                             line(items=[item(), dict(host, rate160=5.875)]))
            self.n = 0

        def readline(self, size):
            self.n += 1
            if self.n == 2:
                time.sleep(.2)
            if self.n == 3:
                time.sleep(.6)
            return super().readline(size)

    class FakeConnection:
        def __init__(self, host, timeout):
            assert host == "toolsenabled.ai"

        def request(self, method, url, headers):
            assert (method, url) == ("GET", "/quotes/nebius")
            assert "application/x-ndjson" in headers["Accept"]

        def getresponse(self):
            return DelayedDisk() if progressive else Reply()

        def close(self):
            pass

    import runpy
    sys.path.insert(0, str(ROOT/"cli"))
    import tegpu_launcher
    tegpu_launcher.http.client.HTTPSConnection = FakeConnection
    tegpu_launcher.handoff = tegpu_launcher.cloud.cloud = blocked
    runpy.run_path(str(tegpu_launcher.PROGRAM), run_name="__main__")


class Preview(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)/"fresh user's home"
        self.home.mkdir()
        self.setup_dir = self.home/".local/state/tegpu/setups"
        self.env = dict(HOME=str(self.home), TEGPU_VAST="0", PATH=str(self.home), TERM="dumb", LANG="C.UTF-8")
        self.context(patch.dict(os.environ, self.env, clear=True))
        self.client = self.context(patch.object(app.http.client, "HTTPSConnection"))
        self.connection = self.client.return_value
        self.answer = self.connection.getresponse
        self.answer.return_value = Reply()
        self.context(patch.object(app.cloud, "cloud", blocked))
        self.context(patch.object(app.cloud, "live_rows", blocked))
        self.context(patch.object(rental, "rent", blocked))
        self.handoff = self.context(patch.object(app, "handoff", side_effect=blocked))

    def context(self, guard):
        result = guard.__enter__()
        self.addCleanup(guard.__exit__, None, None, None)
        return result

    def interactive(self, args, *keys):
        with redirect_stdout(io.StringIO()) as out, patch.object(sys.stdout, "isatty", return_value=True), \
                patch.object(sys.stdin, "isatty", return_value=True), patch("builtins.input", side_effect=keys):
            self.assertEqual(app.main(["launch", "--apps"] if args in ([], ["launch"]) else args), 0)
        return out.getvalue()

    def test_exact_public_get_no_auth_redirect_fallback_or_side_effects(self):
        with redirect_stdout(io.StringIO()) as out, patch.object(sys.stdin, "isatty", return_value=False):
            app.main(["launch", "--preview"])
        self.assertIn("Nebius", out.getvalue())
        self.assertIn("$1.2356/h", out.getvalue())
        self.assertIn("USD/h", out.getvalue())
        self.client.assert_called_once_with("toolsenabled.ai", timeout=24)
        args, kwargs = self.connection.request.call_args
        self.assertEqual(args, ("GET", "/quotes/nebius"))
        self.assertEqual(set(kwargs["headers"]), {"Accept", "Cache-Control", "User-Agent"})
        self.assertEqual(kwargs["headers"]["Accept"], "application/x-ndjson, application/json")
        self.connection.close.assert_called_once()
        for status in (302, 401, 502):
            self.answer.return_value.status = status
            with self.assertRaises(ValueError):
                app.public_rows()
        self.answer.side_effect = TimeoutError()
        with self.assertRaises(ValueError):
            app.public_rows()
        self.assertFalse(self.setup_dir.exists())

    def test_bad_or_expired_data_never_renews_or_substitutes_a_quote(self):
        for payload in (feed(ttl=0), feed(ttl=61), feed(ttl=True), feed(ttl=float("nan")),
                        feed(checked="2000-01-01T00:00:00Z"), feed(checked="2099-01-01T00:00:00Z"),
                        feed(stale=True), feed(source="sample"), feed(items=[]), feed(items=[None]),
                        *(feed(items=[item(**fields)]) for fields in (
                            {"rate":0}, {"rate":True}, {"rate":float("inf")}, {"available":0},
                            {"name":"\033[2J"}, {"region":"../"}, {"ram":None}, {"vcpu":False}))):
            self.answer.return_value = Reply(payload)
            with self.assertRaises(ValueError):
                app.public_rows()
        self.answer.return_value = Reply(feed(ttl=1, items=[item(vram=0), item()]))
        before = time.monotonic()
        rows = app.public_rows()
        self.assertTrue(rows.partial)
        self.assertEqual(len(rows), 1)
        self.assertEqual(app.cloud.price_time_left(rows.expires, rows.observed, now=before + 2), 0)

    def test_progress_arrives_before_end_then_late_disk_replaces_the_entire_snapshot(self):
        host = item(name="H200", vram=141, rate=5.0)
        initial = line(True)
        early = line(True, items=[item(), host])
        late = line(items=[dict(host, rate=5.1, rate160=5.85)])
        body = Stream(initial, early, early, late)
        read_line = body.readline
        blocked, release = threading.Event(), threading.Event()
        updates = []

        def pause(size):
            if body.tell() == len(body.getvalue()) - len(late):
                blocked.set()
                if not release.wait(3):
                    raise AssertionError("Test failed to release the last frame.")
            return read_line(size)

        body.readline = pause
        self.answer.return_value = body
        read = app.cloud.QuoteRead(progress=updates.append)
        selected = ("", "eu-north1/H200/141", "1gpu-8vcpu-32gb")
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(app.public_rows, read, selected=selected)
            try:
                self.assertTrue(blocked.wait(2))
                self.assertFalse(pending.done())
                self.assertEqual([[r.label for r in rows] for rows in updates], [["L40S"], ["L40S", "H200"]])
                self.assertTrue(all(rows.loading for rows in updates))
                self.assertEqual(updates[-1][-1].rate160, 0)
            finally:
                release.set()
            result = pending.result(timeout=2)
        self.assertEqual([(r.identity, r.total, r.rate160) for r in result], [(selected, 5.1, 5.85)])
        self.assertFalse(result.loading or result.partial)
        self.connection.request.assert_called_once()
        self.connection.close.assert_called_once()

    def test_one_terminal_partial_and_no_disk_borrowing_between_duplicate_hosts(self):
        costly = item(name="H200", vram=141, rate=6.25, rate160=6.55, available=9)
        cheap = item(name="H200", vram=141, rate=4.25, available=2)
        other = dict(costly, vcpu=16)
        for items in ([cheap, costly, other, item()], [costly, cheap, other, item()]):
            updates = []
            self.answer.return_value = Stream(line(True, items=items), line(partial=True, items=items))
            before = self.connection.request.call_count
            rows = app.public_rows(app.cloud.QuoteRead(progress=updates.append))
            self.assertEqual(self.connection.request.call_count, before + 1)
            self.assertEqual(len(updates), 1)
            self.assertTrue(rows.partial)
            self.assertFalse(rows.loading)
            self.assertEqual([(r.total, r.rate160, r.count) for r in rows],
                             [(4.25, 0, 2), (6.25, 6.55, 9), (1.2356, 0, 2)])

    def test_strict_stream_truncation_order_frame_bounds_and_errors(self):
        first, final = line(True), line()
        malformed = [
            b"", first, first + b"{", first + final[:-1], final + final, final + b"junk\n",
            line(True, partial=False), line("yes"), line(partial=None),
            final.replace(b'"loading": false', b'"loading": true, "loading": false'),
            final.replace(b'"rate": 1.2356', b'"rate": 3, "rate": 5'),
            line(source="cached"), line(ttl=0), line(ttl=True), line(ttl=31),
            line(items=[item(rate=float("inf"))]), line(items=[item(vcpu=2**53)]),
            first + line(checked="2000-01-01T00:00:00Z"), first + line(items=[]),
            line(items=[item()] * 301), b" " * (512 * 1024) + final, first * 35 + final,
        ]
        for i, data in enumerate(malformed):
            self.answer.return_value = Stream(data)
            with self.subTest(case=i), self.assertRaises(ValueError):
                app.public_rows()
        self.assertEqual(self.connection.close.call_count, len(malformed))
        self.assertFalse(self.setup_dir.exists())

    def test_chunked_wire_stream_split_mid_frame_and_incomplete_transport(self):
        first, final = line(True), line(items=[item(rate=2)])
        headers = (b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n"
                   b"Transfer-Encoding: chunked\r\n\r\n")
        chunks = (first[:13], first[13:] + final[:4], final[4:])
        wire = headers + b"".join(b"%x\r\n"%len(c) + c + b"\r\n" for c in chunks)
        for terminal in (True, False):
            file = io.BufferedReader(io.BytesIO(wire + (b"0\r\n\r\n" if terminal else b"")))
            response = app.http.client.HTTPResponse(SimpleNamespace(makefile=lambda *a: file))
            response.begin()
            self.addCleanup(response.close)
            self.answer.return_value = response
            if terminal:
                self.assertEqual(app.public_rows()[0].total, 2)
            else:
                with self.assertRaises(ValueError):
                    app.public_rows(app.cloud.QuoteRead())
        self.assertEqual(self.connection.request.call_count, 2)

    def test_stream_expiry_is_not_renewed_and_later_checks_can_follow_header_date(self):
        origin = "Fri, 02 Jan 2026 03:04:05 GMT"
        first = line(True, checked="2026-01-02T03:04:05.000Z", ttl=2)
        for last, valid in (("2026-01-02T03:04:05.000Z", False), ("2026-01-02T03:04:09.000Z", True),
                            ("2026-01-02T03:04:12.000Z", False), ("2026-01-02T03:04:04.800Z", False)):
            body = Stream(first, line(checked=last, ttl=28), Date=origin)
            read_line = body.readline
            elapsed = 0

            def advance(size):
                nonlocal elapsed
                if body.tell():
                    elapsed = 4
                return read_line(size)

            body.readline = advance
            self.answer.return_value = body
            with self.subTest(last=last), patch.object(time, "monotonic", side_effect=lambda: 900 + elapsed), \
                    patch.object(time, "time", side_effect=lambda: 100_000_000 + elapsed):
                if valid:
                    rows = app.public_rows()
                    self.assertEqual(rows.observed, 100_000_004)
                    self.assertEqual(rows.expires, 932)
                else:
                    with self.assertRaises(ValueError):
                        app.public_rows()

    def test_cold_server_wait_precedes_fresh_ttl_but_a_delayed_frame_can_expire(self):
        clock = 0

        def cold():
            nonlocal clock
            clock = 17
            return Stream(line(checked="2026-01-02T03:04:05Z", ttl=10),
                          Date="Fri, 02 Jan 2026 03:04:25 GMT")

        self.answer.side_effect = cold
        with patch.object(time, "monotonic", side_effect=lambda: clock), \
                patch.object(time, "time", side_effect=lambda: 100_000_000 + clock):
            rows = app.public_rows()
            self.assertEqual(app.cloud.price_time_left(rows.expires, rows.observed), 10)
            body = cold()
            read_line = body.readline

            def stalled(size):
                nonlocal clock
                clock += 11
                return read_line(size)

            body.readline = stalled
            self.answer.side_effect = None
            self.answer.return_value = body
            with self.assertRaises(ValueError):
                app.public_rows()

    def test_cancel_during_stream_does_not_wait_or_publish_late_data(self):
        body = Stream(line(True), line(True, items=[item(rate=9)]), line())
        entered, release, closed = threading.Event(), threading.Event(), threading.Event()
        updates, read_line = [], body.readline

        def pause(size):
            if body.tell():
                entered.set()
                release.wait(3)
            return read_line(size)

        body.readline = pause
        self.answer.return_value = body
        self.connection.close.side_effect = closed.set
        read = app.cloud.QuoteRead(progress=updates.append)
        with ThreadPoolExecutor(max_workers=1) as pool:
            task = pool.submit(app.public_rows, read)
            try:
                self.assertTrue(entered.wait(1))
                read.cancel()
                with self.assertRaises(ValueError):
                    task.result(timeout=.6)
            finally:
                release.set()
        self.assertTrue(closed.wait(1))
        self.assertEqual(len(updates), 1)
        self.connection.request.assert_called_once()

    def test_origin_date_survives_clock_skew_from_gpu_to_model_and_still_expires(self):
        from cli import tegpu_picker as picker
        reply = Reply(feed(checked="2026-01-02T03:04:05.600Z"))
        headers = {"Date": "Fri, 02 Jan 2026 03:04:08 GMT", "Content-Type": "application/json"}
        reply.getheader = headers.get
        self.answer.return_value = reply
        for skewed in (100_000_000, 2_000_000_000):
            with patch.object(time, "time", return_value=skewed):
                rows = app.public_rows()
                self.assertAlmostEqual(rows.observed, skewed - 2.4, places=5)
                self.assertEqual(rows.checked, "2026-01-02T03:04:05Z")
                rates = picker.ModelRates(rows[0], rows.checked, rows.expires, blocked, observed=rows.observed)
                try:
                    self.assertGreater(rates.remaining(), 0)
                    self.assertLessEqual(rates.remaining(), 25)
                    with patch.object(time, "time", return_value=skewed + 29):
                        self.assertEqual(rates.remaining(), 0)
                finally:
                    rates.close()
        headers["Age"] = "28"
        with self.assertRaises(ValueError):
            app.public_rows()
        headers.pop("Age")
        for date in ("Fri, 02 Jan 2026 03:04:04 GMT", "Fri, 02 Jan 2026 03:04:36 GMT"):
            headers["Date"] = date
            with self.assertRaises(ValueError):
                app.public_rows()

    def test_missing_clients_offer_previews_and_installed_routes_still_launch(self):
        with redirect_stdout(io.StringIO()) as out:
            app.main(["launch", "--json"])
        rows = json.loads(out.getvalue())["choices"]
        self.assertEqual([r["id"] for r in rows if r["preview"] and r["available"]], ["1", "8", "9"])
        self.client.assert_not_called()
        for name in ("nebius", "teharness"):
            (self.home/name).touch(mode=0o700)
        self.handoff.side_effect = None
        for args, mode in ((["solo","tools"], "solo"), (["harness","rent"], "harness"), (["api"], "api")):
            app.main(["launch", "--apps"] if args in ([], ["launch"]) else args)
            self.handoff.assert_called_with([str(app.PROGRAM), "nebius", "--open", mode])
            self.interactive([*args,"--preview"], "q")
            with self.assertRaises(ValueError):
                app.main([*args, "--preview", "--setup-network"])
        self.assertEqual(self.handoff.call_count, 3)
        self.assertFalse(self.setup_dir.exists())

    def test_save_exact_live_setup_and_recheck_project_before_rent(self):
        self.answer.side_effect = [Reply(), Reply(feed(items=[item(rate=2.5)]))]
        text = self.interactive(["launch"], "1", "1", "m", "127", "3", "s")
        self.assertIn("instance-manager nebius --connect", text)
        self.assertIn("typing RENT", text)
        command = shlex.split(next(line for line in text.splitlines() if "rent --setup" in line))
        path = Path(command[3])
        self.assertEqual(command[-2:], ["--open", "solo"])
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(path.parent, self.setup_dir)
        plan = rental.get_setup(path)
        self.assertEqual(plan, dict(version=1, gpu="L40S", vram=48, region="eu-north1",
                                    vcpu=8, ram=32, rate=2.5, minutes=127, model=rental.MODELS[2],
                                    settings=rental.preset_settings("standard")))
        self.assertNotIn("project", path.read_text())
        # The data file cannot start anything, and the customer's project
        # gives a new price before the existing required confirmation.
        offer = app.cloud.Offer("L40S", "fixture", "1gpu-8vcpu-32gb", 48, 3.2,
                                "eu-north1", 2, "fixture-project")
        with redirect_stdout(io.StringIO()) as out, patch.object(sys.stdin, "isatty", return_value=True), \
                patch.object(sys.stdout, "isatty", return_value=True), patch("builtins.input", return_value="") as confirm, \
                patch.object(rental.os, "umask"), patch.object(rental.shutil, "which", return_value="fixture"), \
                patch.object(rental, "offer", return_value=offer) as quote, \
                patch.object(rental, "subnet_choice", return_value="fixture-subnet"):
            self.assertEqual(rental.review(plan), 0)
        quote.assert_called_once()
        self.assertIn("$3.2000/h", out.getvalue())
        self.assertIn("RENT", confirm.call_args.args[0])

    def test_plain_preview_edits_save_and_cancel_keep_the_same_setup(self):
        self.answer.side_effect = [Reply(), Reply()]
        self.interactive(["launch"], "1", "1", "s", "parallel", "1", "40", "2", "80",
                         "3", "64k", "4", "13450", "5", "421", "6", "17", "",
                         "s", "compact", "q", "3", "s")
        plan = rental.get_setup(next(self.setup_dir.iterdir()))
        self.assertEqual(plan["settings"], dict(slots=40, instance_slots=80, context=65536,
                                                output_limit=13450, timeout=421, idle_timeout=17))
        self.assertEqual(plan["model"], rental.MODELS[2])
        self.assertEqual(plan["minutes"], 60)

    def test_no_price_substitution_for_large_disk_or_missing_gpu(self):
        large = item(name="H200", vram=141, rate=5)
        self.answer.side_effect = [Reply(feed(items=[large])), Reply(feed(items=[large])), Reply()]
        text = self.interactive(["api"], "1", "2", "", "q")
        self.assertIn("No current price", text)
        self.assertFalse(self.setup_dir.exists())
        self.answer.side_effect = [
            Reply(feed(items=[large])), Reply(feed(items=[dict(large,rate160=5.67)]))
        ]
        text = self.interactive(["launch"], "8", "1", "2", "s")
        self.assertIn("160 GiB SSD", text)
        self.assertIn("Install TEHarness", text)
        plan = rental.get_setup(next(self.setup_dir.iterdir()))
        self.assertEqual(plan["rate"], 5.67)
        self.assertEqual(plan["model"], rental.FLASH)

    def test_expired_review_cannot_be_saved_and_gpu_change_does_not_fall_back(self):
        self.answer.side_effect = [Reply(), Reply(), Reply(feed(items=[item(vcpu=16)])), Reply()]
        original = app.cloud.price_time_left
        seen = []

        def expire_review(*args, **kwargs):
            seen.append(args)
            return 0 if len(seen) == 4 else original(*args, **kwargs)

        with patch.object(app.cloud, "price_time_left", side_effect=expire_review):
            text = self.interactive(["api"], "1", "1", "s", "", "q")
        self.assertIn("estimate expired", text)
        self.assertIn("No current price", text)
        self.assertFalse(self.setup_dir.exists())

    def test_refresh_failure_requires_a_new_verified_price(self):
        self.answer.side_effect = [Reply(), TimeoutError(), Reply(feed(items=[item(rate=4.55)]))]
        text = self.interactive(["api"], "1", "1", "r", "s")
        self.assertIn("prices are unavailable", text)
        self.assertIn("Current rate $4.5500/h", text)
        self.assertEqual(rental.get_setup(next(self.setup_dir.iterdir()))["rate"], 4.55)

    def test_upload_choice_verifies_locally_and_does_not_store_a_private_path(self):
        def text(value):
            return struct.pack("<Q", len(value)) + value

        header = (b"GGUF" + struct.pack("<IQQ",3,1,4)
                  + text(b"general.architecture") + struct.pack("<I",8) + text(b"test")
                  + text(b"general.type") + struct.pack("<I",8) + text(b"model")
                  + text(b"tokenizer.ggml.tokens") + struct.pack("<IIQ",9,8,2) + text(b"a") + text(b"b")
                  + text(b"split.count") + struct.pack("<IH",2,1)
                  + text(b"test.weight") + struct.pack("<IQIQ",1,65536,0,0))
        path = self.home/"local.gguf"
        path.write_bytes(header + bytes(-len(header) % 32) + bytes(65536 * 4))
        with self.assertRaisesRegex(ValueError, "Unrecognized GGUF"):
            self.interactive(["api"], "1", "u", str(path))
        self.assertFalse(self.setup_dir.exists())
        self.answer.side_effect = [Stream(line(True), line()),
                                   Stream(line(True, items=[item(vcpu=16, rate=1)]), line(items=[item(rate=2.5)]))]
        out = self.interactive(["api"], "1", "p", str(path), "s")
        self.assertIn("No files are uploaded", out)
        plan = rental.get_setup(next(self.setup_dir.iterdir()))
        self.assertEqual(plan["model"], rental.PERSONAL_MODEL)
        self.assertEqual((plan["vcpu"], plan["rate"]), (8, 2.5))
        self.assertEqual(plan["file"]["name"], path.name)
        self.assertEqual(len(plan["file"]["sha256"]), 64)
        self.assertNotIn(str(self.home), json.dumps(plan))
        self.assertNotIn(path.name, str(self.connection.request.call_args_list))

    @unittest.skipUnless(pexpect, "requires pexpect")
    def test_streaming_pty_can_select_a_gpu_before_its_large_disk_is_ready(self):
        tool = self.home / "te-instance-manager"
        tool.write_text(f"#!{sys.executable}\nimport runpy\n"
                        f"runpy.run_path({str(Path(__file__).resolve())!r})['fake_entrypoint'](True)\n")
        tool.chmod(0o700)
        env = dict(self.env, TERM="xterm-256color", PYTHONDONTWRITEBYTECODE="1")
        p = pexpect.spawn(str(tool), ["solo", "tools", "--preview"], env=env, cwd=str(self.home),
                          dimensions=(24, 96), encoding="utf8", timeout=6)
        self.addCleanup(p.close)
        p.expect_exact("L40S")
        p.expect_exact("H200")
        p.send("2\r")
        p.expect_exact("Choose a model")
        p.send("2")
        p.expect_exact("Checking prices")
        p.expect_exact("$5.8750/h")
        p.send("\r")
        p.expect_exact("$5.8750/h")
        p.expect_exact("Fine-tune")
        p.send("\r")
        p.expect_exact("CRITICAL OOM WARNING")
        p.send("f")
        p.expect_exact("Current rate $5.8750/h")
        p.sendline("s")
        p.expect(pexpect.EOF)
        p.close()
        self.assertEqual(p.exitstatus, 0)
        plan = rental.get_setup(next(self.setup_dir.iterdir()))
        self.assertEqual((plan["gpu"], plan["model"], plan["rate"]), ("H200", rental.FLASH, 5.875))


    def test_public_preview_parses_preemptible_spot_offers_and_saves_spot_tier_plan(self):
        spot_items = [
            item(name="H100", vram=80, vcpu=16, ram=200, rate=4.5107),
            item(name="H100", vram=80, vcpu=16, ram=200, rate=2.3407, tier="preemptible",
                 on_demand_rate=4.5107, avg_30d=1.4607, p95_30d=2.3407, evict_30d_pct=0.0),
            item(name="L40S", vram=48, vcpu=8, ram=32, rate=0.7607, tier="preemptible",
                 on_demand_rate=1.5107, evict_30d_pct=0.0, flat_spot=True),
        ]
        self.answer.return_value = Reply(feed(items=spot_items))
        rows = app.public_rows()
        self.assertEqual(len(rows), 3)
        by_tier = {(r.label, r.tier): r for r in rows}
        h100_spot = by_tier[("H100", "preemptible")]
        self.assertAlmostEqual(h100_spot.total, 2.3407)
        self.assertAlmostEqual(h100_spot.on_demand_total, 4.5107)
        self.assertEqual(h100_spot.savings_pct, 48)
        self.assertAlmostEqual(h100_spot.avg_total, 1.4607)
        self.assertEqual(h100_spot.evict_30d_pct, 0.0)
        self.assertFalse(h100_spot.flat_spot)
        l40s_spot = by_tier[("L40S", "preemptible")]
        self.assertTrue(l40s_spot.flat_spot)
        plan_dict = rental.plan_for(h100_spot, 60, "qwen4:35b-a3b", None)
        self.assertEqual(plan_dict["tier"], "preemptible")


if __name__ == "__main__":
    unittest.main(verbosity=2)

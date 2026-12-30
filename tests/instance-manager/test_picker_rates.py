"""Local-only terminal rate, refresh, and GPU selection regressions."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
os.environ["TEGPU_VAST"] = "0"  # Nebius-only checks; Vast rows are covered by test_vast_rows.py
sys.path.insert(0, str(ROOT))
from cli import tegpu_launcher as app, tegpu_picker as picker, tegpu_terminal as ui

try:
    import pexpect
except ImportError:
    pexpect = None

cloud, rental = app.cloud, picker.rental
GPU = cloud.Offer("H200", "example", "1gpu-8vcpu-32gb", 141, 4, "eu-north1",
                  2, "fixture", disk=0.125, rate160=5.875)
SMALL = GPU._replace(label="L40S", platform="small", vram=48, price=1, rate160=0)


def offers(*rows):
    result = cloud.Offers()
    result.extend(rows)
    return result


def blocked(*args, **kwargs):
    raise AssertionError("Unexpected provider or launch operation")


def fake_picker(route, mode):
    """Run real terminal input and review. Never invoke a provider or client."""
    cloud.cloud = app.handoff = rental.rent = blocked
    calls = 0

    def rows():
        nonlocal calls
        calls += 1
        if route == "public" and calls == 3:
            return offers(SMALL)
        return offers(SMALL, GPU._replace(rate160=5.875 if calls == 1 else 6))

    class Response:
        status = 200

        def getheader(self, key, default):
            return "application/json"

        def read(self, limit):
            items = [dict(name=r.label, region=r.region, rate=r.total, vram=r.vram,
                          vcpu=8, ram=32, available=2, rate160=r.rate160) for r in rows()]
            return json.dumps(dict(items=items, checked=cloud.timestamp(), ttl=25)).encode()[:limit]

    class Connection:
        def __init__(self, host, timeout):
            assert host == "toolsenabled.ai"

        def request(self, method, url, headers):
            assert (method, url) == ("GET", "/quotes/nebius")

        def getresponse(self):
            return Response()

        def close(self):
            pass

    def project_rows(project, region, read):
        if read.disk_gib == 160:
            assert project == GPU.project and region == GPU.region
            return offers(GPU._replace(price=5.75, disk=0.25, disk_gib=160))
        assert read.include_large
        return rows()

    app.http.client.HTTPSConnection = blocked
    if route == "public":
        cloud.live_rows = blocked
        app.http.client.HTTPSConnection = Connection
        return app.main([mode, "--preview"])
    cloud.live_rows = project_rows
    rental.shutil.which = lambda _: "fixture"
    rental.subnet_choice = lambda *_: "fixture"
    rental.client_for = lambda *args: None
    return cloud.main(["--open", mode])


class Rates(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.env = dict(HOME=str(self.home), TEGPU_VAST="0", PATH=str(self.home), LANG="C.UTF-8",
                        TERM="xterm-256color", XDG_STATE_HOME=str(self.home / "state"))
        env = patch.dict(os.environ, self.env, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def rates(self, fn, gpu=GPU):
        rows = offers(gpu)
        rates = picker.ModelRates(gpu, rows.checked, rows.expires, fn)
        self.addCleanup(rates.close)
        return rates

    def test_missing_storage_price_never_uses_smaller_disk_and_rechecks_same_host(self):
        rates = self.rates(lambda read: offers(GPU) if read.include_large else blocked(),
                           GPU._replace(rate160=0))
        current, _, loading = rates.snapshot(1)
        self.assertTrue(loading)
        self.assertIsNone(picker.disk_rate(current, rental.FLASH))
        rates.task.result(timeout=1)
        row = rates.snapshot(1)[0]
        self.assertEqual(picker.disk_rate(row, rental.FLASH), 5.875)
        self.assertEqual(picker.disk_rate(row, rental.NANBEIGE), 5.875)
        self.assertEqual(picker.disk_rate(row, rental.PERSONAL), 4.125)
        self.assertIsNone(picker.disk_rate(row, rental.TAG))
        self.assertIsNone(picker.disk_rate(SMALL, rental.FLASH))
        b300 = GPU._replace(
            label="B300", vram=270, price=6.0, disk=0.01, rate160=6.02,
            extra_rates=((224, 6.022), (288, 6.028), (352, 6.034), (448, 6.044)),
        )
        b200 = GPU._replace(
            label="B200", vram=180, price=3.5, disk=0.01, rate160=3.52,
            extra_rates=((224, 3.522), (288, 3.528), (352, 3.534)),
        )
        rtx6000 = GPU._replace(
            label="RTX PRO 6000", vram=96, price=1.8, disk=0.01, rate160=0,
            extra_rates=((288, 1.828), (352, 1.834)),
        )
        self.assertEqual(picker.disk_rate(b300, rental.DS41_IQ3), 6.044)
        self.assertEqual(picker.disk_rate(b300, rental.GLM53_NVFP4), 6.028)
        self.assertEqual(picker.disk_rate(b200, rental.DS41_IQ2), 3.534)
        self.assertEqual(picker.disk_rate(b200, rental.DS41_IQ1_M), 3.528)
        self.assertEqual(picker.disk_rate(b200, rental.DS41_IQ1_S), 3.528)
        self.assertEqual(picker.disk_rate(b200, rental.GLM53_IQ4), 3.522)
        self.assertEqual(picker.disk_rate(rtx6000, rental.DS41_IQ1_M), 1.828)
        self.assertEqual(picker.disk_rate(rtx6000, rental.DS41_IQ1_S), 1.828)
        self.assertEqual(picker.disk_rate(rtx6000, rental.DS41_IQ2), 1.834)
        self.assertIsNone(picker.disk_rate(rtx6000, rental.DS41_IQ3))
        self.assertIsNone(picker.disk_rate(b200, rental.DS41_IQ3))
        self.assertIsNone(picker.disk_rate(b200, rental.GLM53_NVFP4))
        self.assertIsNone(picker.disk_rate(row, rental.GLM53_IQ4))
        rates.reload = lambda read: offers(GPU._replace(preset="1gpu-16vcpu-32gb"),
                                           GPU._replace(project="other"), GPU._replace(count=0))
        rates.snapshot(1, force=True)
        rates.task.result(timeout=1)
        self.assertIsNone(rates.snapshot(1)[0])

    def test_expiry_and_failed_refresh_clear_estimates(self):
        def slow(read):
            read.stop.wait(2)
            raise ValueError("No prices")

        rates = self.rates(slow)
        rates.observed = time.time() - 60
        row, _, pending = rates.snapshot(0)
        self.assertIsNone(row)
        self.assertTrue(pending)
        rates.read.cancel()
        with self.assertRaises(ValueError):
            rates.task.result(timeout=1)
        self.assertIsNone(rates.snapshot(0)[0])
        self.assertIsNone(rates.task)

    def test_public_transport_retry_only_for_interactive_reads(self):
        with patch.object(app.http.client, "HTTPSConnection", side_effect=TimeoutError) as conn:
            with self.assertRaises(ValueError):
                app.public_rows(cloud.QuoteRead())
            self.assertEqual(conn.call_count, 2)
            with self.assertRaises(ValueError):
                app.public_rows()
            self.assertEqual(conn.call_count, 3)
        with patch.object(app.http.client, "HTTPSConnection") as conn:
            conn.return_value.getresponse.return_value.status = 401
            with self.assertRaises(ValueError):
                app.public_rows(cloud.QuoteRead())
            conn.assert_called_once()

    def test_partial_public_lookups_display_first_then_replace_the_whole_snapshot(self):
        first = offers(SMALL)
        first.partial = True
        updates = []
        read = cloud.QuoteRead(progress=updates.append)
        with patch.object(app, "_public_snapshot", side_effect=[first, offers(GPU)]) as load:
            self.assertEqual(app.public_rows(read), [GPU])
            self.assertEqual(load.call_count, 2)
            self.assertEqual(updates, [[SMALL]])
            self.assertTrue(updates[0].loading)
            self.assertEqual(updates[0].expires, first.expires)
        with patch.object(app, "_public_snapshot", return_value=first) as load:
            self.assertEqual(app.public_rows(read, selected=SMALL.identity), [SMALL])
            load.assert_called_once()

    def test_escape_during_slow_public_connection(self):
        entered, release = threading.Event(), threading.Event()

        def slow(**kwargs):
            entered.set()
            release.wait(2)
            raise TimeoutError

        with patch.object(app, "_public_snapshot", side_effect=slow):
            rates = self.rates(app.public_rows)
            rates.snapshot(0, force=True)
            try:
                self.assertTrue(entered.wait(1))
                start = time.monotonic()
                rates.close()
                self.assertLess(time.monotonic() - start, 0.7)
            finally:
                release.set()

    def test_model_frames_reflow_and_themes_preserve_the_selection_and_amount(self):
        for mode in ("light", "dark", "auto"):
            ui.save(cloud.picker_home(), mode)
            for cols, height in ((1, 2), (14, 6), (22, 7), (30, 9), (42, 12), (60, 13), (95, 22)):
                with patch.object(ui, "size", return_value=(cols, height)):
                    for dest in ("solo", "harness"):
                        nav = {}
                        frame = picker.model_frame(app.PublicDesign(ui), GPU, nav, 1, 45, dest, "",
                                                   snapshot=(GPU, cloud.timestamp(), False))
                        text = ui.ANSI.sub("", frame).replace("\033[2J\033[H", "")
                        self.assertLessEqual(len(text.splitlines()), height)
                        self.assertLessEqual(max(map(ui.cells, text.splitlines()), default=0), cols)
                        if cols >= 14:
                            self.assertIn("125B", text)
                            self.assertIn("$4.41", text)
                            self.assertIn(ui.Surface(20, mode).fg["teal"], frame)
                            self.assertIn("pick:1", [hit[-1] for hit in nav["_hits"]])
                        if cols >= 22:
                            self.assertIn(rental.DESTINATIONS[dest], text)
                        if cols >= 60:
                            self.assertIn("160 GiB", text)
                        for y, x, hi, key in nav["_hits"]:
                            self.assertTrue(0 < y <= height and 0 < x <= hi <= cols + 1)
                            event = f"MOUSE,0,{x},{y}"
                            self.assertEqual(ui.pointer(event, nav), key)
                            with patch.object(ui, "size", return_value=(cols + 1, height)):
                                self.assertEqual(ui.pointer(event, nav), "")

    @unittest.skipUnless(pexpect, "requires a PTY")
    def test_presets_keep_model_price_and_export_all_custom_values(self):
        proc = pexpect.spawn(sys.executable, ["-EsB", __file__, "--fixture", "public", "solo"],
                             cwd=str(self.home), env=self.env, dimensions=(24, 96),
                             encoding="utf8", timeout=9)
        self.addCleanup(proc.close)
        proc.expect_exact("H200")
        proc.send("2\r")
        proc.expect_exact("Choose a model")
        proc.send("2s")
        proc.expect_exact("Fine-tune")
        proc.expect_exact("Custom")
        # Set custom Slots (F3), Windows (F5), Context (F2), Reply (F6), Idle (F4), and Turn timeout (Fine-tune).
        proc.send("\033OR")
        proc.expect_exact("Concurrent slots")
        proc.send("44\r")
        proc.send("\033[15~")
        proc.expect_exact("Window count")
        proc.send("70\r")
        proc.send("\033OQ")
        proc.expect_exact("Context limit")
        proc.send("96K\r")
        proc.send("\033[17~")
        proc.expect_exact("Reply limit")
        proc.send("12k\r")
        proc.expect_exact("12K")
        proc.setwinsize(8, 26)
        proc.expect_exact("Models")
        proc.setwinsize(24, 96)
        proc.expect_exact("Fine-tune")
        proc.send("\033OS")
        proc.expect_exact("Idle timeout")
        proc.send("14\r")
        proc.expect_exact("14m")
        # Fold & re-expand Fine-tune so focus lands on ctrl:quant (index 0), move 10 rows down to ctrl:timeout.
        proc.send("tt" + ("\033[B" * 10) + "v")
        proc.expect_exact("Turn timeout")
        proc.send("460\r")
        proc.expect_exact("460s")
        proc.send("s")
        proc.expect_exact("44 slots · 96K context")
        # Re-open Step 2 modal, switch preset, then Esc-cancel to verify previous custom settings survive.
        proc.send("s")
        proc.expect_exact("Fine-tune")
        proc.send("2\033")
        proc.expect_exact("44 slots · 96K context")
        proc.send("\r")
        proc.expect_exact("44 concurrent slots")
        proc.expect_exact("Current rate $6.0000/h")
        proc.sendline("s")
        proc.expect(pexpect.EOF)
        proc.close()
        self.assertEqual(proc.exitstatus, 0)
        folder = self.home / ".local/state/tegpu/setups"
        plan = rental.get_setup(next(folder.iterdir()))
        self.assertEqual(plan["model"], rental.FLASH)
        self.assertEqual(plan["rate"], 6)  # Confirm the review price, including the 160 GiB SSD.
        self.assertEqual(rental.core_settings(plan["settings"]), dict(
            slots=44, instance_slots=70, context=98304,
            output_limit=12288, timeout=460, idle_timeout=14,
        ))
        self.assertEqual(plan["settings"]["kv_type"], "q8_0")  # fitted starting point; presets dropped 2026-12-20

    def test_setting_values_fit_the_picker_and_remain_clickable(self):
        data = rental.preset_settings("extended")
        data.update(slots=140, instance_slots=241, output_limit=13579, timeout=180, idle_timeout=18)
        for mode in ("light", "dark", "auto"):
            ui.save(cloud.picker_home(), mode)
            for cols, height in ((1, 1), (12, 6), (16, 7), (26, 8), (40, 12), (96, 24)):
                with patch.object(ui, "size", return_value=(cols, height)):
                    for index, key in enumerate(picker.SETTING_ROWS):
                        nav = {}
                        frame = picker.settings_frame(ui, nav, data, index, None, "")
                        rows = ui.ANSI.sub("", frame).replace("\033[2J\033[H", "").splitlines()
                        self.assertLessEqual(len(rows), height)
                        self.assertLessEqual(max(map(ui.cells, rows), default=0), cols)
                        if key in data and cols >= 16:
                            selected = next(hit for hit in nav["_hits"] if hit[-1] == f"setting:{index}")
                            y, x, _, name = selected
                            self.assertIn(rental.setting_text(key, data[key]), rows[y-1])
                            self.assertEqual(ui.pointer(f"MOUSE,0,{x},{y}", nav), name)
                        if key == "preset" and cols >= 40:
                            for arrow in ("LEFT", "RIGHT"):
                                y, x, _, _ = next(hit for hit in nav["_hits"] if hit[-1] == arrow)
                                self.assertEqual(ui.pointer(f"MOUSE,0,{x},{y}", nav), arrow)

    @unittest.skipUnless(pexpect, "requires a PTY")
    def test_back_from_model_picker_keeps_the_same_gpu(self):
        proc = pexpect.spawn(sys.executable, ["-EsB", __file__, "--fixture", "public", "solo"],
                             cwd=str(self.home), env=self.env, dimensions=(24, 96),
                             encoding="utf8", timeout=5)
        self.addCleanup(proc.close)
        proc.expect_exact("H200")
        proc.send("2\r")
        proc.expect_exact("Choose a model")
        proc.send("\033")
        proc.expect_exact("Select a GPU")
        proc.expect_exact("H200 · 141 GB")
        proc.send("\r")
        proc.expect_exact("Choose a model")
        proc.expect_exact("$4.1250/h")
        proc.send("\003")
        proc.expect(pexpect.EOF)
        proc.close()
        self.assertEqual(proc.exitstatus, 0)

    @unittest.skipUnless(pexpect, "requires a PTY")
    def test_public_and_project_live_price_while_editing_solo_and_managed(self):
        for route, destination in (("public", "solo"), ("project", "harness")):
            with self.subTest(route=route):
                ui.save(cloud.picker_home(), "dark")
                proc = pexpect.spawn(sys.executable, ["-EsB", __file__, "--fixture", route, destination],
                                     cwd=str(self.home), env=self.env, dimensions=(24, 96),
                                     encoding="utf8", timeout=5)
                self.addCleanup(proc.close)
                proc.expect_exact("H200")
                proc.send("2\r")
                proc.expect_exact("Choose a model")
                proc.expect_exact("$4.1250/h")
                proc.expect_exact("O  Open  " + rental.DESTINATIONS[destination])
                proc.send("2")
                proc.expect_exact("$5.8750/h")
                proc.send("m45")
                proc.expect_exact("$4.41 for 45 min")
                proc.send("\ro")
                proc.expect_exact("O  Open  " + rental.DESTINATIONS[rental.next_destination(destination)])
                proc.send("dd")
                proc.expect_exact(ui.Surface(20, "light").fg["teal"])
                self.assertEqual(ui.preference(cloud.picker_home()), "light")
                proc.setwinsize(9, 30)
                proc.expect_exact("$4.41 est.")
                proc.setwinsize(24, 96)
                proc.expect_exact("160 GiB SSD")
                proc.send("r")
                proc.expect_exact("$6.0000/h")
                proc.expect_exact("$4.50 for 45 min")
                proc.send("\r")
                proc.expect_exact("$6.0000/h")
                proc.expect_exact("Fine-tune")
                proc.send("\r")
                # H200 fixture has 32 GB host RAM vs 56 GB PLE RAM for Flash 125B -> Menu.memory OOM gate!
                proc.expect_exact("CRITICAL OOM WARNING")
                proc.send("f")
                if route == "public":
                    proc.expect_exact("No current price for that GPU and disk.")
                    proc.expect_exact("R to retry")
                    proc.sendline("r")
                proc.expect_exact("Current rate $6.0000/h · estimated $4.50")
                if route == "public":
                    proc.expect_exact("Open in TEHarness")
                    proc.expect_exact("S to save")
                    proc.sendline("q")
                else:
                    proc.expect_exact("Type RENT")
                    self.assertNotIn("differs from the earlier estimate", proc.before)
                    proc.sendline("")
                    proc.expect_exact("No GPU requested")
                proc.expect(pexpect.EOF)
                proc.close()
                self.assertEqual(proc.exitstatus, 0)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixture"]:
        sys.exit(fake_picker(*sys.argv[2:]))
    unittest.main(verbosity=2)

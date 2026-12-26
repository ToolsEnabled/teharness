"""Vast rows in the paid GPU picker: Secure Cloud only, priced beside Nebius, rented by exact offer."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = (Path(__file__).resolve().parents[2] / "instance-manager")
sys.path.insert(0, str(ROOT / "cli"))
os.environ["TEGPU_VAST"] = "1"

import tegpu_nebius as cloud  # noqa: E402
import tegpu_vast as vast  # noqa: E402
import tegpu_launcher as launcher  # noqa: E402
import tegpu_rent as rental  # noqa: E402


def offer(oid, gpu="RTX 5090", hosting=1, price=0.5, cc="KR", ram=62_000, frac=0.5, **kw):
    o = dict(id=oid, gpu_name=gpu, hosting_type=hosting, num_gpus=1, gpu_ram=32_600, pcie_bw=40,
             inet_down=900, reliability2=0.995, gpu_frac=frac, cpu_ram=ram, compute_cap=1200,
             dph_base=price, storage_cost=0.36, cpu_cores_effective=16,
             geolocation=f"Somewhere, {cc}")
    o.update(kw)
    return o


NEB = cloud.Offer("H100", "gpu-h100-sxm", "1gpu-16vcpu-200gb", 80, 2.95, "eu-north1", 8, "p-1", 0.01)


def nebius(*rows):
    out = cloud.Offers()
    out.extend(rows)
    return out


class SecureOnly(unittest.TestCase):
    def test_home_hosts_and_unknown_types_never_pass(self):
        self.assertTrue(vast.is_secure(offer(1)))
        self.assertTrue(vast.usable(offer(1)))
        self.assertTrue(vast.is_secure_instance({"id": 7, "hosting_type": 1}))
        # Exhaustive adversarial hosting_type spoofing matrix (Gate G3)
        for bad in (0, 2, -1, None, "1", "true", True, False, 1.0, [1], {"hosting_type": 1}):
            with self.subTest(hosting_type=bad):
                self.assertFalse(vast.is_secure(offer(2, hosting=bad)))
                self.assertFalse(vast.usable(offer(2, hosting=bad)))
                self.assertFalse(vast.is_secure_instance({"id": 7, "hosting_type": bad}))
        o = offer(3)
        del o["hosting_type"]
        self.assertFalse(vast.is_secure(o))
        self.assertFalse(vast.usable(o))
        self.assertFalse(vast.is_secure_instance({"id": 7}))  # missing key MUST fail closed!

    def test_wait_running_aborts_on_missing_or_non_datacenter_hosting_type(self):
        for bad_inst in (
            {"id": 9, "actual_status": "running", "ssh_host": "1.2.3.4", "ssh_port": 2222},
            {"id": 9, "hosting_type": 0, "actual_status": "running", "ssh_host": "1.2.3.4", "ssh_port": 2222},
            {"id": 9, "hosting_type": True, "actual_status": "running", "ssh_host": "1.2.3.4", "ssh_port": 2222},
            {"id": 9, "hosting_type": "1", "actual_status": "running", "ssh_host": "1.2.3.4", "ssh_port": 2222},
        ):
            with self.subTest(bad_inst=bad_inst), patch.object(vast, "instance", return_value=bad_inst):
                with self.assertRaisesRegex(vast.VastError, "Instance mismatch|datacenter"):
                    vast.wait_running({"id": 9, "name": "tegpu-test"}, lambda: None, say=lambda *a: None)

    def test_search_asks_for_datacenter_and_still_filters_replies(self):
        seen = {}

        def fake(method, path, body=None, *, query=None, **kw):
            seen["q"] = query
            return {"offers": [offer(10), offer(11, hosting=0, price=0.01), offer(12, hosting=2)]}

        with patch.object(vast, "call", fake):
            got = vast.search()
        self.assertEqual(seen["q"]["datacenter"], {"eq": True})
        self.assertEqual(seen["q"]["hosting_type"], {"eq": 1})
        self.assertEqual([o["id"] for o in got], [10])

    def test_exact_offer_queries_ask_contract_id_dedups_and_stays_secure(self):
        vast.clear_offer_cache()
        calls = []

        def fake(method, path, body=None, *, query=None, **kw):
            calls.append((method, path, query))
            return {"offers": [offer(555, hosting=1), offer(556, hosting=1), offer(555, hosting=0)]}

        with patch.object(vast, "call", fake):
            first = vast.exact_offer(555)
            second = vast.exact_offer(555)
            third = vast.exact_offer(555)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], "GET")
        self.assertEqual(calls[0][1], "/bundles/")
        q = calls[0][2]
        self.assertEqual(q["ask_contract_id"], {"eq": 555})
        self.assertEqual(q["num_gpus"], {"eq": 1})
        self.assertEqual(q["datacenter"], {"eq": True})
        self.assertEqual(q["hosting_type"], {"eq": 1})
        self.assertEqual(first["id"], 555)
        self.assertEqual(second["id"], 555)
        self.assertEqual(third["id"], 555)
        # Mismatched id or non-Secure Cloud replies are always rejected
        with patch.object(vast, "call", return_value={"offers": [offer(556, hosting=1)]}):
            self.assertIsNone(vast.exact_offer(555))
        with patch.object(vast, "call", return_value={"offers": [offer(555, hosting=0)]}):
            self.assertIsNone(vast.exact_offer(555))
        # create() always invalidates the short dedup cache and checks live price before PUT
        live_calls = []

        def fake_live(method, path, body=None, *, query=None, **kw):
            live_calls.append(method)
            price = 0.5 if len(live_calls) == 1 else 0.9
            return {"offers": [offer(777, hosting=1, price=price)]}

        with patch.object(vast, "call", fake_live):
            self.assertEqual(vast.exact_offer(777)["dph_base"], 0.5)
            with self.assertRaisesRegex(vast.VastError, "rose"):
                vast.create(777, image=rental.IMAGE, start="x", disk_gib=100, label="t", price=0.55)
        self.assertEqual(live_calls, ["GET", "GET"])

    def test_call_retries_get_on_429_but_never_retries_mutations(self):
        import io as _io
        import urllib.error as _uerr
        from email.message import Message as _Msg

        class _Resp:
            def __init__(self, body):
                self._b = body
            def read(self):
                return self._b
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        # GET retries on 429 and succeeds
        attempts = {"n": 0}
        sleeps = []

        def fake_open_get(req, timeout=30):
            attempts["n"] += 1
            if attempts["n"] <= 2:
                hdrs = _Msg()
                hdrs["Retry-After"] = "1"
                raise _uerr.HTTPError(req.full_url, 429, "Too Many Requests", hdrs, _io.BytesIO(b""))
            return _Resp(b'{"offers": []}')

        with patch.object(vast.urllib.request, "urlopen", side_effect=fake_open_get), \
                patch.object(vast.time, "sleep", side_effect=lambda s: sleeps.append(s)):
            out = vast.call("GET", "/bundles/", query={"limit": 1}, need_key=False)
        self.assertEqual(out, {"offers": []})
        self.assertEqual(attempts["n"], 3)
        self.assertEqual(sleeps, [1.0, 1.0])

        # PUT NEVER retries on 429 (no double-rent)
        put_attempts = {"n": 0}

        def fake_open_put(req, timeout=30):
            put_attempts["n"] += 1
            raise _uerr.HTTPError(req.full_url, 429, "Too Many Requests", _Msg(), _io.BytesIO(b""))

        with patch.object(vast.urllib.request, "urlopen", side_effect=fake_open_put), \
                patch.object(vast.time, "sleep") as sleep_mock, \
                patch.object(vast, "api_key", return_value="test-key"):
            with self.assertRaisesRegex(vast.VastError, "429"):
                vast.call("PUT", "/asks/123/", {"disk": 100})
        self.assertEqual(put_attempts["n"], 1)
        sleep_mock.assert_not_called()

    def test_old_cards_low_ram_and_8gb_cards_are_dropped(self):
        self.assertFalse(vast.usable(offer(5, compute_cap=600)))
        self.assertFalse(vast.usable(offer(6, ram=20_000, frac=0.5)))
        self.assertFalse(vast.usable(offer(7, gpu_ram=8_000)))


class Picker(unittest.TestCase):
    def rows(self, offers):
        with patch.object(vast, "search", lambda timeout=30: offers):
            return cloud.vast_rows(cloud.QuoteRead())

    def test_rows_group_by_gpu_and_country_with_fit_fields(self):
        rows = self.rows([offer(1, price=0.6), offer(2, price=0.5), offer(3, cc="US", price=0.7)])
        kr = next(r for r in rows if r.region == "Vast · KR")
        self.assertEqual((kr.count, kr.project, kr.platform, kr.tier), (2, "vast:2", "vast", "on_demand"))
        self.assertEqual(rental.host_ram_gib(kr), 30)
        self.assertAlmostEqual(kr.disk, 0.36 * 100 / 720, places=6)
        self.assertGreater(kr.rate_for_disk(224), kr.total)

    def test_live_rows_merge_by_price_and_survive_a_vast_failure(self):
        with patch.object(cloud, "fetch_offers", lambda *a: nebius(NEB)), \
                patch.object(vast, "search", lambda timeout=30: [offer(1)]):
            merged = cloud.live_rows(None, None, cloud.QuoteRead())
        self.assertEqual([r.platform for r in merged], ["vast", "gpu-h100-sxm"])

        def broken(timeout=30):
            raise vast.VastError("Vast is unreachable.")

        with patch.object(cloud, "fetch_offers", lambda *a: nebius(NEB)), \
                patch.object(vast, "search", broken):
            self.assertEqual(list(cloud.live_rows(None, None, cloud.QuoteRead())), [NEB])

    def test_spot_tab_and_switch_off_show_no_vast(self):
        with patch.object(vast, "search", lambda timeout=30: [offer(1)]):
            self.assertEqual(cloud.vast_rows(cloud.QuoteRead(tier="preemptible")), [])
            with patch.dict(os.environ, {"TEGPU_VAST": "0"}):
                self.assertEqual(cloud.vast_rows(cloud.QuoteRead()), [])

    def test_public_preview_merges_and_refreshes_a_vast_row_from_vast(self):
        with patch.object(launcher, "_nebius_public_rows", lambda read=None, selected=None: nebius(NEB)), \
                patch.object(vast, "search", lambda timeout=30: [offer(1)]), \
                patch.object(vast, "exact_offer", lambda oid, timeout=30: offer(1) if oid == 1 else None):
            rows = launcher.public_rows(cloud.QuoteRead())
            self.assertEqual({r.platform for r in rows}, {"vast", "gpu-h100-sxm"})
            again = launcher.public_rows(cloud.QuoteRead(), selected=rows[0].identity)
            self.assertEqual([r.identity for r in again], [rows[0].identity])


class Launch(unittest.TestCase):
    def test_unsupported_models_are_refused_before_any_call(self):
        row = Picker().rows([offer(1)])[0]
        with patch.object(rental, "require_fit"), patch.object(vast, "call") as call, \
                patch.object(rental.subprocess, "run") as run:
            with self.assertRaisesRegex(ValueError, "verified catalog models"):
                rental.rent({"model": "not-a-pinned-model"}, row, None, None)
        call.assert_not_called()
        run.assert_not_called()

    def test_start_script_is_pinned_and_short(self):
        script = vast.onstart("qwen3.8:27b", rental.IMAGE, {"OLLAMA_NUM_PARALLEL": "2"})
        self.assertLess(len(script), 4000)
        for bad in (("qwen3.8:27b; rm -rf /", rental.IMAGE, {}), ("qwen3.8:27b", "ollama/ollama:latest", {}),
                    ("qwen3.8:27b", rental.IMAGE, {"PATH": "/tmp"}), ("qwen3.8:27b", rental.IMAGE, {"OLLAMA_X": "a b"})):
            with self.assertRaises(vast.VastError):
                vast.onstart(*bad)
        # Multi-engine onstart_for_spec works for Ollama, llama.cpp GGUF, AND vLLM native models
        import base64 as _b64, gzip as _gz
        for model in (rental.MODELS[0], rental.DS41_IQ2, rental.NANBEIGE):
            spec = rental.runtime_spec(model)
            self.assertIn("@sha256:", spec["image"])
            sc = vast.onstart_for_spec(spec, deadline_seconds=1800)
            self.assertLess(len(sc), 8192)
            decoded = sc
            if sc.startswith("echo ") and "| base64 -d | gunzip" in sc:
                b64_chunk = sc.split(" ", 2)[1]
                decoded = _gz.decompress(_b64.b64decode(b64_chunk)).decode("utf-8")
            self.assertIn("127.0.0.1", decoded)
            self.assertTrue("sha256" in decoded.lower() or "digest" in decoded.lower())

    def test_create_refuses_a_gone_home_or_pricier_offer(self):
        with patch.object(vast, "call") as call:
            for found in (None, ):
                with patch.object(vast, "exact_offer", return_value=found):
                    with self.assertRaisesRegex(vast.VastError, "no longer available"):
                        vast.create(1, image=rental.IMAGE, start="x", disk_gib=100, label="t", price=1.0)
            with patch.object(vast, "exact_offer", return_value=offer(1, price=0.9)):
                with self.assertRaisesRegex(vast.VastError, "rose"):
                    vast.create(1, image=rental.IMAGE, start="x", disk_gib=100, label="t", price=0.5)
            call.assert_not_called()
        # exact_offer itself drops a home host even when Vast returns it
        with patch.object(vast, "call", return_value={"offers": [offer(1, hosting=0)]}):
            self.assertIsNone(vast.exact_offer(1))

    def test_download_charge_is_shown_in_dollars(self):
        # 17 GB model + 4 GB image at USD 2.67/TB, as billed on the 2026-12-19 test rental
        self.assertAlmostEqual(vast.transfer_usd({"inet_down_cost": 0.0026041667}, 16_810_714_464), 0.0542, places=4)
        self.assertEqual(vast.transfer_usd({}, 16_810_714_464), 0)

    def test_vast_model_list_exposes_all_verified_catalog_models_with_presets(self):
        import contextlib, io, json as _json
        import tegpu_managed as managed
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            managed.main(["models", "--vram", "141", "--provider", "vast", "--json"])
        items = _json.loads(out.getvalue())["models"]
        tags = {m["tag"] for m in items}
        self.assertEqual(tags, set(rental.MODELS))
        for m in items:
            self.assertGreaterEqual(len(m.get("presets", [])), 5)

    def test_release_destroys_and_confirms(self):
        import tempfile, json as _json
        from pathlib import Path as _P
        with tempfile.TemporaryDirectory() as d:
            folder = _P(d)
            (folder / "lease.json").write_text(_json.dumps({"name": "tegpu-x", "state": "allocated", "id": 7}))
            with patch.object(vast, "destroy") as destroy, patch.object(vast, "instance", return_value=None):
                vast.release(folder)
            destroy.assert_called_once_with(7)
            self.assertEqual(_json.loads((folder / "lease.json").read_text())["state"], "released")

    def headless_args(self, **kw):
        from types import SimpleNamespace
        base = dict(tier="on-demand", trial=False, json=False, connect=False, setup_network=False,
                    projects=False, model_file=None, personal_gguf=None, open="harness", gpu="vast",
                    region="Vast · KR", model=rental.MODELS[0], quote=True, confirm=None,
                    max_usd_hr=None, project=None, host_preset=None, minutes=30, subnet=None)
        base.update(kw)
        return SimpleNamespace(**base)

    def test_teharness_headless_vast_needs_its_exact_offer_and_a_verified_model(self):
        picker = type("P", (), {"rental": rental, "disk_rate": staticmethod(lambda row, model: row.total)})
        pinned = next(iter(rental.PINS))
        with patch.object(cloud, "live_rows") as live, patch.object(vast, "search") as search:
            for a, why in ((self.headless_args(model=pinned), "listed Vast Secure Cloud offer"),
                           (self.headless_args(gpu="gpu-h100-sxm", project="vast:12"), "listed Vast Secure Cloud offer"),
                           (self.headless_args(project="vast:12", model=pinned, tier="preemptible"), "On-Demand"),
                           (self.headless_args(project="vast:12", model="unknown/fake-model"), "verified catalog model")):
                with self.assertRaisesRegex(ValueError, why):
                    cloud.headless_rental(a, picker, True)
            live.assert_not_called()
            search.assert_not_called()
        row = Picker().rows([offer(1)])[0]
        seen = {}
        def fake_review(plan, **kw):
            seen.update(kw, plan=plan)
            return 0
        # Both Ollama and non-Ollama verified catalog models (e.g. Nanbeige vLLM, DeepSeek GGUF) are accepted on Vast Secure Cloud.
        for chosen_model in (pinned, "Nanbeige/Nanbeige4.3-33B", rental.DS41_IQ2):
            seen.clear()
            with patch.object(cloud, "live_rows", lambda *a, **k: [row]), \
                    patch.object(rental, "client_for"), patch.object(rental, "review", fake_review):
                cloud.headless_rental(self.headless_args(project=row.project, region=row.region, model=chosen_model,
                                                         quote=False, confirm="RENT", max_usd_hr=1.0), picker, True)
            self.assertIs(seen["selected"], row)
            self.assertEqual((seen["confirm"], seen["max_rate"]), ("RENT", 1.0))

    def test_json_rows_name_their_provider(self):
        row = Picker().rows([offer(1)])[0]
        gpus = cloud.quote_payload([row, NEB], "2026-12-19T00:00:00Z")["gpus"]
        self.assertEqual([g["provider"] for g in gpus], ["vast", "nebius"])
        self.assertEqual(gpus[0]["offer"], 1)
        self.assertNotIn("offer", gpus[1])


if __name__ == "__main__":
    unittest.main()

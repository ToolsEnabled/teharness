"""Headless rental confirmation: no prompts, typed word and confirmed rate required. No provider calls."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import builtins
import unittest
from types import SimpleNamespace
from unittest import mock

from cli import tegpu_rent as rental


ROW = SimpleNamespace(identity="gpu-h100|eu-north1|preset", project="project-1", total=2.5)
PLAN = {"model": rental.MODELS[0], "rate": 2.5, "minutes": 30}


class Headless(unittest.TestCase):
    def run_review(self, *, confirm, max_rate, total=2.5, level="ok", subnets=("subnet-a",)):
        row = SimpleNamespace(**dict(vars(ROW), total=total))
        calls = {}
        fake_items = [{"metadata": {"parent_id": "project-1", "id": s, "name": s}} for s in subnets]
        with mock.patch.object(rental, "checked_model", return_value=None), \
                mock.patch.object(rental.shutil, "which", return_value="/usr/bin/x"), \
                mock.patch.object(rental, "rental_rows", return_value=[row]), \
                mock.patch.object(rental, "matching", return_value=True), \
                mock.patch.object(rental.provider, "items", return_value=fake_items), \
                mock.patch.object(rental.provider, "list_resources", return_value=None), \
                mock.patch.object(rental, "summary", return_value={"level": level, "fix_hint": ""}), \
                mock.patch.object(rental, "rent", side_effect=lambda *a, **k: calls.setdefault("rent", a)), \
                mock.patch.object(builtins, "input", side_effect=AssertionError("prompted")), \
                mock.patch.object(rental.signal, "signal"):
            rental.review(dict(PLAN), selected=row, start_client=None, confirm=confirm, max_rate=max_rate)
        return calls

    def test_confirmed_rental_starts_without_prompts(self):
        calls = self.run_review(confirm="RENT", max_rate=2.5)
        self.assertIn("rent", calls)
        self.assertEqual(calls["rent"][2], "subnet-a")

    def test_wrong_word_refuses(self):
        with self.assertRaisesRegex(ValueError, "Type RENT"):
            self.run_review(confirm="yes", max_rate=2.5)

    def test_price_above_confirmed_rate_refuses(self):
        with self.assertRaisesRegex(ValueError, "rose to USD 2.6000"):
            self.run_review(confirm="RENT", max_rate=2.5, total=2.6)

    def test_lower_price_is_accepted(self):
        self.assertIn("rent", self.run_review(confirm="RENT", max_rate=2.5, total=2.4))

    def test_unsafe_fit_needs_the_unsafe_word(self):
        with self.assertRaisesRegex(ValueError, "Type RENT UNSAFE"):
            self.run_review(confirm="RENT", max_rate=2.5, level="danger")
        self.assertIn("rent", self.run_review(confirm="RENT UNSAFE", max_rate=2.5, level="danger"))

    def test_missing_rate_refuses(self):
        for bad in (None, 0, float("nan"), -1):
            with self.assertRaisesRegex(ValueError, "Confirm the hourly rate"):
                self.run_review(confirm="RENT", max_rate=bad)

    def test_several_subnets_need_an_explicit_choice(self):
        with self.assertRaisesRegex(ValueError, "several subnets"):
            self.run_review(confirm="RENT", max_rate=2.5, subnets=("a", "b"))

    def test_terminal_path_still_requires_a_terminal(self):
        with mock.patch.object(rental.sys.stdin, "isatty", return_value=False):
            with self.assertRaisesRegex(ValueError, "Start from a terminal"):
                rental.review(dict(PLAN), selected=ROW)


class HeadlessCli(unittest.TestCase):
    """te-instance-manager nebius --headless argument rules and the no-spend quote."""

    def setUp(self):
        from cli import tegpu_nebius as cloud
        self.cloud = cloud

    def main(self, *extra):
        import io, json
        from contextlib import redirect_stdout, redirect_stderr
        row = SimpleNamespace(identity="id-1", project="project-1", label="H100", region="eu-north1",
                              total=2.5, vram=80, preset="1gpu-16vcpu-200gb", tier="on_demand")
        row.rate_for_disk = lambda gib: 2.75
        exact = SimpleNamespace(**dict(vars(row), total=2.75))
        out = io.StringIO()
        with mock.patch.object(self.cloud, "live_rows", return_value=[row]), \
                mock.patch.object(self.cloud, "choose", return_value=row), \
                mock.patch.object(self.cloud, "default_profile", return_value="p"), \
                mock.patch.object(rental, "rental_rows", return_value=[exact]), \
                mock.patch.object(rental, "matching", return_value=True), \
                mock.patch.object(rental, "summary", return_value={"level": "ok"}), \
                mock.patch.object(rental, "require_fit"), \
                mock.patch.object(rental, "review", side_effect=AssertionError("rented")) as review, \
                mock.patch.object(rental, "client_for", side_effect=AssertionError("client")), \
                redirect_stdout(out), redirect_stderr(io.StringIO()):
            self.cloud.main(["--headless", "--gpu", "gpu-h100", "--region", "eu-north1",
                             "--model", rental.MODELS[0], "--open", "harness", *extra])
        return json.loads(out.getvalue()) if out.getvalue().strip() else None, review

    def test_quote_reports_the_exact_model_rate_and_rents_nothing(self):
        quote, review = self.main("--tier", "on-demand", "--minutes", "30", "--quote")
        self.assertEqual(quote["rate_usd_hr"], 2.75)
        self.assertEqual(quote["estimate_usd"], 1.375)
        self.assertEqual(quote["confirm_word"], "RENT")
        review.assert_not_called()

    def test_missing_confirmation_refuses(self):
        for extra in (("--tier", "on-demand", "--minutes", "30"),
                      ("--minutes", "30", "--confirm", "RENT", "--max-usd-hr", "3"),
                      ("--tier", "on-demand", "--confirm", "RENT", "--max-usd-hr", "3")):
            with self.assertRaisesRegex(ValueError, "headless rental needs"):
                self.main(*extra)

    def test_quote_with_confirmation_refuses(self):
        with self.assertRaisesRegex(ValueError, "never rents"):
            self.main("--tier", "on-demand", "--minutes", "30", "--quote", "--confirm", "RENT")

    def test_confirm_without_headless_refuses(self):
        with self.assertRaisesRegex(ValueError, "only with --headless"):
            self.cloud.main(["--confirm", "RENT", "--gpu", "x"])


if __name__ == "__main__":
    unittest.main()

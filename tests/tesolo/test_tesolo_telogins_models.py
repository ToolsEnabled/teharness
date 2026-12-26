"""Regression tests for TELogins integration, cross-host discovery, /model serving and seat rotation."""
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import tesolo_logins as tlog
import tesolo_model_sources as sources
import tesolo_native as native
from tesolo_providers import Provider, ProviderTurn, diagnostic
from test_tesolo_model_list import hub_state


FAKE_AGY_AND_CODEX = r'''#!/usr/bin/python3 -EsB
import json, os, sys
from pathlib import Path

cli = Path(sys.argv[0]).name
args = sys.argv[1:]
root = Path(os.environ["FAKE_DIR"])
home = Path(os.environ.get("HOME", ""))
codex_home = Path(os.environ.get("CODEX_HOME", ""))
acct = home.name if cli == "agy" else codex_home.name

def record(**row):
    with (root / "turns.log").open("a") as fp:
        fp.write(json.dumps(row) + "\n")

def send(**obj):
    print(json.dumps(obj), flush=True)

def read():
    line = sys.stdin.readline()
    return json.loads(line) if line else None

record(cli=cli, acct=acct, args=args)

if cli == "agy" and args[:1] == ["acp"]:
    req = read()
    send(jsonrpc="2.0", id=req["id"], result={"protocolVersion": 1, "agentCapabilities": {"promptCapabilities": {"image": True}}})
    req = read()
    mode = os.environ.get("FAKE_ACP_MODE", "config")
    # Simulate account capabilities:
    # - acct "cli" or "free-seat": only helium/hydrogen (no neon)
    # - acct "limited-seat": has neon, fails prompt with usage limit
    # - acct "pro-seat": has neon & carbon and succeeds
    if acct in ("free-seat",) or str(home) == str(root):
        avail = [{"modelId": "gemini-4-hydrogen-high"}, {"modelId": "gemini-helium-high"}]
        opts = [{"value": "gemini-4-hydrogen"}, {"value": "gemini-helium"}]
        cur = "gemini-helium"
    else:
        avail = [{"modelId": "gemini-4-neon-high"}, {"modelId": "gemini-4-neon-xhigh"},
                 {"modelId": "gemini-4-carbon-high"}, {"modelId": "gemini-4-hydrogen-high"}]
        opts = [{"value": "gemini-4-neon"}, {"value": "gemini-4-carbon"}, {"value": "gemini-4-hydrogen"}]
        cur = "gemini-4-neon"
    cfg = ([] if mode == "avail-only" else [
        {"id": "model", "category": "model", "currentValue": cur, "options": opts},
        {"id": "thought_level", "category": "thought_level", "currentValue": "high",
         "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}, {"value": "xhigh"}]},
    ])
    send(jsonrpc="2.0", id=req["id"], result={
        "sessionId": "sid-" + acct,
        "models": {"availableModels": avail, "currentModelId": avail[0]["modelId"]},
        "configOptions": cfg,
    })
    while True:
        req = read()
        if not req:
            raise SystemExit(0)
        m = req.get("method")
        if m == "session/set_config_option":
            cid = req["params"]["configId"]
            val = req["params"]["value"]
            if cid == "model" and val not in [o["value"] for o in opts]:
                send(jsonrpc="2.0", id=req["id"], error={"code": -32602, "message": f"Unknown model ID: {val}"})
                raise SystemExit(0)
            for o in cfg:
                if o["id"] == cid:
                    o["currentValue"] = val
            send(jsonrpc="2.0", id=req["id"], result={"configOptions": cfg})
        elif m == "session/set_model":
            mid = req["params"]["modelId"]
            if mid not in [a["modelId"] for a in avail]:
                send(jsonrpc="2.0", id=req["id"], error={"code": -32602, "message": f"Unknown model ID: {mid}"})
                raise SystemExit(0)
            send(jsonrpc="2.0", id=req["id"], result={"models": {"currentModelId": mid}})
        elif m == "session/prompt":
            if acct == "limited-seat":
                send(jsonrpc="2.0", id=req["id"], error={"code": -32000, "message": "429 rate limit exceeded"})
                raise SystemExit(0)
            text = f"served by {acct}"
            send(jsonrpc="2.0", method="session/update", params={
                "sessionId": "sid-" + acct,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": text}},
            })
            send(jsonrpc="2.0", id=req["id"], result={"stopReason": "end_turn"})
            raise SystemExit(0)
elif cli == "agy":
    # Non-ACP stream-json mode
    msg = read()
    if acct == "ineligible-seat":
        send(event="result", result={"conversation_id": "", "status": "ERROR", "response": "",
                                     "error": "Eligibility check failed: Your current account is not eligible for Antigravity."})
        raise SystemExit(1)
    send(event="init", conversation_id="sid-" + acct, init={"model": "gemini-4-neon"})
    send(event="step_update", step_update={"step_type": "agent_response", "text_delta": f"served by {acct}"})
    send(event="result", result={"conversation_id": "sid-" + acct, "status": "SUCCESS", "response": f"served by {acct}"})
elif cli == "codex":
    req = read()
    send(jsonrpc="2.0", id=req["id"], result={})
    assert read()["method"] == "initialized"
    req = read()
    send(jsonrpc="2.0", id=req["id"], result={"thread": {"id": "th-" + acct}, "model": req["params"].get("model", "gpt-6.2-sol")})
    req = read()
    send(jsonrpc="2.0", id=req["id"], result={"turn": {"id": "turn-1"}})
    if acct == "limited-codex":
        send(jsonrpc="2.0", method="turn/completed", params={
            "threadId": "th-" + acct,
            "turn": {"id": "turn-1", "status": "failed", "error": {"message": "usage limit reached"}},
        })
        raise SystemExit(0)
    send(jsonrpc="2.0", method="item/agentMessage/delta", params={"threadId": "th-" + acct, "itemId": "i1", "delta": f"codex {acct}"})
    send(jsonrpc="2.0", method="turn/completed", params={"threadId": "th-" + acct, "turn": {"id": "turn-1", "status": "completed"}})
'''


class TELoginsModelTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.work = self.root / "workspace"
        self.work.mkdir()
        self.share = self.root / ".local/share"
        for cli in ("agy", "codex", "grok", "claude"):
            p = self.root / cli
            p.write_text(FAKE_AGY_AND_CODEX)
            p.chmod(0o700)
        # Put an unconfigured/free default ~/.gemini (simulating Surface cli account)
        (self.root / ".gemini/antigravity-cli").mkdir(parents=True)
        (self.root / ".gemini/antigravity-cli/antigravity-oauth-token").write_text("opaque")
        self.enterContext(patch.dict(os.environ, dict(
            HOME=str(self.root), PATH=str(self.root), XDG_STATE_HOME=str(self.root / "state"),
            FAKE_DIR=str(self.root), TERM="xterm-256color", LANG="C.UTF-8",
        ), clear=True))
        self.enterContext(patch.object(native, "HOME", self.root / "state/tesolo"))
        self.enterContext(patch.object(sources, "SERVERS", ()))

    def _setup_telogins(self, *, laptop_layout=False):
        cat_dir = self.share / "telogins/terminal-accounts"
        cat_dir.mkdir(parents=True, exist_ok=True)
        rows = []
        routes = {}
        for acct in ("free-seat", "limited-seat", "pro-seat"):
            rows.append(dict(provider="gemini", account=acct, id=f"gem-{acct}", email=f"{acct}@example.invalid"))
            if laptop_layout:
                real_prof = self.root / "private-homes/gemini" / acct / ".gemini"
                (real_prof / "antigravity-cli").mkdir(parents=True)
                (real_prof / "antigravity-cli/antigravity-oauth-token").write_text("opaque")
                link_prof = self.share / "telogins/accounts/gemini" / acct
                link_prof.parent.mkdir(parents=True, exist_ok=True)
                link_prof.symlink_to(real_prof)
                routes[f"gemini:{acct}"] = [str(self.root / "bin/antigravity-account"), acct]
            else:
                prof = self.share / "telogins/accounts/gemini" / acct
                (prof / "antigravity-cli").mkdir(parents=True)
                (prof / "antigravity-cli/antigravity-oauth-token").write_text("opaque")
                routes[f"gemini:{acct}"] = [str(self.root / "bin/surface-agent"), "gemini", acct]
            home = self.share / "telogins/homes/gemini" / acct
            home.mkdir(parents=True, exist_ok=True)
            (home / ".gemini").symlink_to(self.share / "telogins/accounts/gemini" / acct)

        for acct in ("limited-codex", "ready-codex"):
            rows.append(dict(provider="codex", account=acct, id=f"cdx-{acct}", email=f"{acct}@example.invalid"))
            prof = self.share / "telogins/accounts/codex" / acct
            prof.mkdir(parents=True, exist_ok=True)
            (prof / "auth.json").write_text("{}")
            routes[f"codex:{acct}"] = ([str(self.root / "bin/laptop-codex"), str(prof)] if laptop_layout
                                       else [str(self.root / "bin/surface-agent"), "codex", acct])

        (cat_dir / "catalog.json").write_text(json.dumps(dict(schema="telogins-terminal/1", accounts=rows)))
        (cat_dir / "launch.json").write_text(json.dumps(dict(commands=routes)))

    def _hub_with_telogins(self):
        st = hub_state()
        st["providers"]["antigravity"]["models"] = [
            dict(id="gemini-4-neon", label="Gemini 4 Neon", short="Gem 4 Neon",
                 defaultEffort="high", efforts=["low", "medium", "high", "xhigh"]),
            dict(id="gemini-4-hydrogen", label="Gemini 4 Hydrogen", short="Gem 4 Hydro",
                 defaultEffort="high", efforts=["low", "medium", "high", "xhigh"]),
        ]
        st["providers"]["codex"]["models"] = [
            dict(id="gpt-6.2-sol", label="GPT-6.2 Sol", short="GPT-6.2 Sol",
                 defaultEffort="high", efforts=["low", "medium", "high", "xhigh"]),
        ]
        st["telogins"] = dict(
            accounts=[
                dict(id="tl-antigravity-limited-seat", provider="antigravity", enabled=True, fallbackOnly=False,
                     priority=1, health="rate-limited", quotaRemainingPct=0, email="secret@example.com",
                     catalog=dict(status="limited", models=[])),
                dict(id="tl-antigravity-free-seat", provider="antigravity", enabled=True, fallbackOnly=False,
                     priority=2, health="healthy", quotaRemainingPct=None, email="secret2@example.com",
                     catalog=dict(status="ready", models=[])),
                dict(id="tl-antigravity-pro-seat", provider="antigravity", enabled=True, fallbackOnly=False,
                     priority=3, health="healthy", quotaRemainingPct=25.0, email="secret3@example.com",
                     catalog=dict(status="ready", models=[])),
                dict(id="tl-codex-limited-codex", provider="codex", enabled=True, fallbackOnly=True,
                     priority=1, health="rate-limited", quotaRemainingPct=0,
                     catalog=dict(status="limited", models=["gpt-6.2-sol"])),
                dict(id="tl-codex-ready-codex", provider="codex", enabled=True, fallbackOnly=False,
                     priority=2, health="healthy", quotaRemainingPct=50.0,
                     catalog=dict(status="ready", models=["gpt-6.2-sol"])),
            ],
            presentedModels=dict(lead=[
                dict(model="gemini-4-neon-xhigh", provider="antigravity",
                     selectedSeatId="tl-antigravity-pro-seat",
                     seatIds=["tl-antigravity-pro-seat", "tl-antigravity-free-seat"]),
                dict(model="gpt-6.2-sol", provider="codex",
                     selectedSeatId="tl-codex-ready-codex",
                     seatIds=["tl-codex-ready-codex"]),
            ]),
            failoverOrder=["tl-codex-limited-codex", "tl-codex-ready-codex",
                           "tl-antigravity-limited-seat", "tl-antigravity-pro-seat"],
        )
        return st

    def _wait(self, app, seconds=6):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            app.drain()
            if not (app.turn or app.models.busy or app.waiting):
                return
            time.sleep(0.01)
        self.fail(f"Turn did not settle: phase={app.phase} status={app.status} tail={app.transcript[-3:]}")

    def test_cross_host_telogins_discovery_surface_and_laptop(self):
        for laptop in (False, True):
            with self.subTest(laptop_layout=laptop):
                # Fresh home for each subtest
                sub_tmp = tempfile.TemporaryDirectory()
                self.addCleanup(sub_tmp.cleanup)
                self.root = Path(sub_tmp.name)
                self.share = self.root / ".local/share"
                for cli in ("agy", "codex"):
                    p = self.root / cli
                    p.write_text("#!/bin/sh\n")
                    p.chmod(0o700)
                with patch.dict(os.environ, dict(HOME=str(self.root), PATH=str(self.root)), clear=False):
                    self._setup_telogins(laptop_layout=laptop)
                    gem = tlog.logins("gemini")
                    cdx = tlog.logins("codex")
                    self.assertEqual(set(gem), {"cli", "free-seat", "limited-seat", "pro-seat"})
                    self.assertEqual(set(cdx), {"cli", "limited-codex", "ready-codex"})
                    self.assertTrue(all(gem[k].has_file() for k in ("free-seat", "limited-seat", "pro-seat")))

    def test_hub_telogins_sanitized_and_selects_neon_seat_first(self):
        self._setup_telogins(laptop_layout=False)
        clean = sources.hub_list(self._hub_with_telogins())
        self.assertNotIn("secret@example.com", json.dumps(clean))
        self.assertIn("telogins", clean)
        gem_order = [l.account for l in tlog.telogins_candidates("gemini", model="gemini-4-neon",
                                                                 hub_telogins=clean["telogins"])]
        self.assertEqual(gem_order[0], "pro-seat")
        self.assertEqual(gem_order[-1], "limited-seat")
        cdx_order = [l.account for l in tlog.telogins_candidates("codex", model="gpt-6.2-sol",
                                                                 hub_telogins=clean["telogins"])]
        self.assertEqual(cdx_order, ["ready-codex", "limited-codex"])

    def test_slash_model_uses_telogins_and_serves_gemini_neon(self):
        self._setup_telogins(laptop_layout=False)
        hub = self._hub_with_telogins()
        with patch.object(sources, "read_hub", return_value=sources.hub_list(hub)):
            app = native.App(native.parser().parse_args([
                "--provider", "codex", "--workspace", str(self.work), "--tools", "off",
            ]))
            self.addCleanup(app.controls.close)
            self.addCleanup(app.models.close)
            self.addCleanup(app.cancel)
            app.models.open()
            end = time.monotonic() + 4
            while app.models.catalog.jobs and time.monotonic() < end:
                time.sleep(0.01)
            app.models.close_window()

            # Switch via /model to gemini-4-neon — must choose TELogins pro-seat, NEVER cli!
            app.command("/model gemini-4-neon")
            self.assertEqual(app.provider, "gemini")
            self.assertEqual(app.agent.account, "pro-seat")
            self.assertTrue(app.agent.auto_login)
            # Test ACP path (with tools bridge stubbed)
            with patch("tesolo_providers.tools_bridge", return_value={"command": "/bin/true", "args": []}):
                app.command("check neon")
                self._wait(app)
            self.assertEqual(app.answer, "served by pro-seat")

    def test_auto_rotation_when_no_hub_skips_free_and_limited_seats(self):
        self._setup_telogins(laptop_layout=False)
        # No hub metadata at all: catalog order starts with free-seat (no neon), then limited-seat (429), then pro-seat!
        app = native.App(native.parser().parse_args([
            "--provider", "gemini", "--model", "gemini-4-neon", "--effort", "high",
            "--workspace", str(self.work), "--tools", "off",
        ]))
        self.addCleanup(app.controls.close)
        self.addCleanup(app.models.close)
        self.addCleanup(app.cancel)
        self.assertEqual(app.agent.account, "free-seat")
        self.assertTrue(app.agent.auto_login)
        with patch("tesolo_providers.tools_bridge", return_value={"command": "/bin/true", "args": []}):
            app.command("serve neon via rotation")
            self._wait(app)
        self.assertEqual(app.answer, "served by pro-seat")
        self.assertEqual(app.agent.account, "pro-seat")
        attempts = [json.loads(ln)["acct"] for ln in (self.root / "turns.log").read_text().splitlines()]
        self.assertEqual(attempts, ["free-seat", "limited-seat", "pro-seat"])

    def test_avail_only_acp_uses_combined_model_effort_id(self):
        self._setup_telogins(laptop_layout=False)
        hub = self._hub_with_telogins()
        args = native.parser().parse_args([
            "--provider", "gemini", "--model", "gemini-4-neon", "--effort", "xhigh",
            "--workspace", str(self.work), "--tools", "off",
        ])
        args.telogins_state = sources.hub_list(hub)["telogins"]
        prov = Provider.from_args(args)
        self.assertEqual(prov.account, "pro-seat")
        events = []
        turn = ProviderTurn(prov, None, "hello", lambda k, v: events.append((k, v)))
        with (patch.dict(os.environ, FAKE_ACP_MODE="avail-only"),
              patch("tesolo_providers.tools_bridge", return_value={"command": "/bin/true", "args": []})):
            turn.run()
        self.assertEqual(events[-1][0], "done")
        self.assertEqual(turn.answer, "served by pro-seat")

    def test_diagnostic_classifies_eligibility_failure(self):
        msg = diagnostic("Eligibility check failed: Your current account is not eligible for Antigravity.", "agy", "fallback")
        self.assertIn("sign-in", msg)

    def test_pinned_account_never_rotates(self):
        self._setup_telogins(laptop_layout=False)
        app = native.App(native.parser().parse_args([
            "--provider", "gemini", "--account", "free-seat", "--model", "gemini-4-neon",
            "--workspace", str(self.work), "--tools", "off",
        ]))
        self.addCleanup(app.controls.close)
        self.addCleanup(app.models.close)
        self.addCleanup(app.cancel)
        self.assertFalse(app.agent.auto_login)
        with patch("tesolo_providers.tools_bridge", return_value={"command": "/bin/true", "args": []}):
            app.command("must stay pinned")
            self._wait(app)
        self.assertEqual(app.transcript[-1][0], "Error")
        self.assertEqual(app.agent.account, "free-seat")
        attempts = [json.loads(ln)["acct"] for ln in (self.root / "turns.log").read_text().splitlines()]
        self.assertEqual(attempts, ["free-seat"])

    def test_account_auto_and_codex_rotation_and_pick_login_default(self):
        self._setup_telogins(laptop_layout=False)
        with patch("builtins.input", return_value=""):
            self.assertEqual(native.pick_login("gemini"), "auto")
        app = native.App(native.parser().parse_args([
            "--provider", "codex", "--account", "limited-codex", "--model", "gpt-6.2-sol",
            "--workspace", str(self.work), "--tools", "off",
        ]))
        self.addCleanup(app.controls.close)
        self.addCleanup(app.models.close)
        self.addCleanup(app.cancel)
        self.assertFalse(app.agent.auto_login)
        app.command("/account auto")
        self.assertTrue(app.agent.auto_login)
        app.command("serve codex via rotation")
        self._wait(app)
        self.assertEqual(app.answer, "codex ready-codex")
        self.assertEqual(app.agent.account, "ready-codex")


if __name__ == "__main__":
    unittest.main()

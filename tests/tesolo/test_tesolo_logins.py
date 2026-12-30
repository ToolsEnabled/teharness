"""Run subscription clients and their children against disposable offline profiles."""
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import tesolo_native as native
from tesolo_logins import logins, select_login
from tesolo_providers import diagnostic
import test_tesolo_cli_commands as commands
import test_tesolo_providers as peers

# The fixture runs the protocol, then spawns a separate process that observes
# the same configuration as a provider-native subagent. No real credentials.
_CHILD = """
keys = ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "HOME", "XDG_CONFIG_HOME",
        "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY",
        "CODEX_THREAD_ID", "CODEX_SQLITE_HOME", "ANTHROPIC_API_KEY", "GROK_API_KEY")
parent = [os.getenv(k) for k in keys]
child = json.loads(subprocess.check_output([sys.executable, "-c",
    "import json, os; print(json.dumps([os.getenv(k) for k in " + repr(keys) + "]))"]))
assert parent == child
record(profile=dict(zip(keys,child)),
"""


class LoginTests(unittest.TestCase):
    app = commands.CLICommands.app
    check_sent = commands.CLICommands.check_sent
    logs = commands.CLICommands.logs
    wait = peers.ProviderTest.wait

    def setUp(self):
        commands.CLICommands.setUp(self)
        self.share = self.root/".local/share"
        self.seats = self.share/"telogins/accounts"
        self.catalog = self.share/"telogins/terminal-accounts/catalog.json"
        self.catalog.parent.mkdir(parents=True)
        self.rows = []
        for cli in ("codex", "claude", "agy", "gemini", "grok"):
            (self.root/cli).write_text(peers.FIXTURE.replace("record(cli=cli,", _CHILD+"cli=cli,"))
        profiles = {}
        for provider, marker in (("codex","auth.json"), ("claude",".credentials.json"),
                                 ("gemini","antigravity-cli/antigravity-oauth-token"), ("grok","auth.json")):
            for name in ("alpha","alpha-team"):
                self.rows.append(dict(provider=provider, account=name, id=provider+"-"+name,
                                      email=name+"@example.invalid"))
                profile = self.seats/provider/name
                if provider == "grok":
                    profile = self.seats/provider/("actual-"+name)
                    profiles[name] = {"profile":str(profile)}
                if provider == "gemini":
                    home = self.share/"telogins/homes/gemini"/name
                    home.mkdir(parents=True)
                    (home/".gemini").symlink_to(profile)
                (profile/marker).parent.mkdir(parents=True)
                (profile/marker).write_text("opaque-private")
        mapping = self.share/"grok-accounts/accounts.json"
        mapping.parent.mkdir()
        mapping.write_text(json.dumps(profiles))
        self.write_catalog()
        os.environ.update({k:"inherited" for k in ("CLAUDE_CONFIG_DIR","GROK_HOME","CODEX_HOME",
            "CODEX_THREAD_ID","CODEX_SQLITE_HOME","OPENAI_API_KEY","ANTHROPIC_API_KEY",
            "CLAUDE_CODE_OAUTH_TOKEN","XAI_API_KEY","GEMINI_API_KEY","GROK_API_KEY")})

    def write_catalog(self):
        self.catalog.write_text(json.dumps(dict(schema="telogins-terminal/1",accounts=self.rows)))

    def test_all_native_clients_and_children_keep_their_only_selected_profile(self):
        for provider in native.PROVIDERS:
            with self.subTest(provider=provider):
                app = self.app(provider,"alpha")
                app.enter_busy_mode = "queue"
                app.command("first")
                app.command("queued")
                self.check_sent(app,"queued")
                saved = app.book.provider
                self.assertEqual(saved["account"], "alpha")
                self.assertEqual(set(saved), {"account","binding","command","thread","name"})
                for hidden in ("opaque-private",str(self.root),"@example.invalid","inherited"):
                    self.assertNotIn(hidden,app.book.path.read_text())
                again = self.app(provider,"--resume",app.book.id)
                again.command("resumed")
                self.check_sent(again,"resumed")
                again.command("/fork")
                again.command("branch")
                self.assertIn("branch",again.turn.prompt)
                self.check_sent(again,again.turn.prompt)
                for row in self.logs()[-4:]:
                    self.assertEqual(row["cwd"], str(self.workspace))
                    profile = row["profile"]
                    self.assertNotIn("inherited",profile.values())
                    self.assertEqual(sum(bool(profile[k]) for k in
                        ("GROK_HOME","CLAUDE_CONFIG_DIR","CODEX_HOME")), int(provider!="gemini"))
                    if provider == "gemini":
                        home = self.share/"telogins/homes/gemini/alpha"
                        self.assertEqual(profile["HOME"], str(home))
                        self.assertEqual(profile["XDG_CONFIG_HOME"], str(home/".config"))
                    else:
                        key = dict(claude="CLAUDE_CONFIG_DIR",codex="CODEX_HOME",grok="GROK_HOME")[provider]
                        self.assertEqual(profile[key], str(self.seats/provider/("actual-alpha" if provider=="grok" else "alpha")))
                    if provider=="codex":
                        self.assertIn("--no-daemon",row["args"])
                self.assertEqual(os.getenv("CODEX_HOME"),"inherited")
                self.assertFalse(self.logs()[-1]["resumed"])

    def test_picker_menu_switch_and_resume_are_bound_to_one_account(self):
        with redirect_stdout(io.StringIO()),patch("builtins.input",side_effect=["bogus","2"]):
            self.assertEqual(native.pick_login("codex"),"alpha")
        app = self.app("codex","--account","alpha")
        app.command("question")
        self.check_sent(app,"question")
        sid = app.book.id
        app.command("/account")
        self.assertIn("alpha-team",str(app.transcript))
        app.text="/account alpha"
        self.assertEqual(app.menu_items(),[])  # Enter must not pick alpha-team.
        app.text=""
        with self.assertRaises(ValueError):
            app.command("/account absent")
        self.assertEqual(app.book.id, sid)
        app.command("/account alpha-team")
        self.assertEqual(app.agent.account,"alpha-team")
        self.assertFalse(app.book.messages)
        self.assertIsNone(app.book.provider)
        with self.assertRaisesRegex(ValueError,"another login"):
            app.command("/resume "+sid)
        with self.assertRaisesRegex(ValueError,"another login"):
            self.app("codex","--account","alpha-team","--resume",sid)
        app.command("/use codex")
        self.assertEqual(app.agent.account,"alpha-team")
        app.command("/use claude --account alpha --fresh")
        self.assertEqual(app.agent.account,"alpha")
        self.assertEqual(app.provider,"claude")
        self.assertEqual(len(self.logs()),1)

    def test_quota_retry_steer_and_cancel_never_select_another_account(self):
        app = self.app("codex","--account","alpha")
        with patch.dict(os.environ,FAKE_CASE="error"):
            app.command("quota")
            self.wait(app)
        self.assertIn("usage limit",str(app.transcript))
        self.assertEqual(len(self.logs()),1)
        app.command("/retry")
        self.check_sent(app,"quota")
        with patch.dict(os.environ,FAKE_CASE="stalled"):
            app.command("long")
            self.wait(app,lambda:len(self.logs())==3)
            with self.assertRaisesRegex(ValueError,"/stop"):
                app.command("/account alpha-team")
        app.steer("redirect")
        self.check_sent(app,"redirect")
        with patch.dict(os.environ,FAKE_CASE="stalled"):
            app.command("interrupt")
            self.wait(app,lambda:len(self.logs())==5)
            app.cancel()
        self.assertEqual(app.book.provider["account"],"alpha")
        for row in self.logs():
            self.assertEqual(row["profile"]["CODEX_HOME"],str(self.seats/"codex/alpha"))
        self.assertIn("organization", diagnostic("oauth_org_not_allowed","claude","unknown"))

    def test_missing_reassigned_or_ambiguous_profile_fails_closed(self):
        app = self.app("codex","alpha")
        app.command("first")
        self.check_sent(app,"first")
        self.rows[0]["id"]="different"
        self.write_catalog()
        app.command("blocked")
        self.wait(app)
        self.assertIn("login changed",str(app.transcript))
        with self.assertRaisesRegex(ValueError,"login changed"):
            self.app("codex","--resume",app.book.id)
        self.rows.append(dict(self.rows[0]))
        self.rows.append(dict(provider="codex",account="../../outside"))
        self.write_catalog()
        self.assertEqual(set(logins("codex")),{"cli","alpha-team"})
        self.catalog.write_text("{")
        app.command("/retry")
        self.wait(app)
        self.assertEqual(len(self.logs()),1)
        self.assertEqual(app.agent.account,"alpha")
        with self.assertRaises(ValueError):
            self.app("codex","--resume",app.book.id)

    def test_delivery_check_uses_exact_profile_and_never_replays_on_refusal(self):
        helper = self.share/"telogins/codex-terminal-client.mjs"
        helper.touch()
        node = self.root/"node"
        node.write_text("#!/usr/bin/python3\nimport sys,json,os\nfrom pathlib import Path\n"
                        "Path('args').write_text(json.dumps(sys.argv[1:]))\n"
                        "print('SENSITIVE',file=sys.stderr)\nsys.exit(1)\n")
        node.chmod(0o700)
        app = self.app("codex","alpha")
        app.command("should never reach CLI")
        self.wait(app)
        self.assertEqual(json.loads((self.root/"args").read_text()),
                         [str(helper),"ensure","--home",str(self.seats/"codex/alpha")])
        self.assertIn("TELogins",str(app.transcript))
        self.assertNotIn("SENSITIVE",str(app.transcript))
        self.assertFalse(self.logs())

    def test_cli_only_machine_registry_and_gemini_cli_selection(self):
        self.catalog.rename(self.catalog.with_suffix(".off"))
        (self.root/".gemini").mkdir()
        (self.root/".gemini/oauth_creds.json").write_text("opaque")
        self.assertEqual(select_login("gemini").command,"gemini")
        app = self.app("gemini")
        app.command("native")
        self.assertEqual(self.check_sent(app,"native")["cli"],"gemini")
        registry = self.root/"registry.json"
        home = self.root/"work-profile"
        (home/".codex").mkdir(parents=True)
        (home/".codex/auth.json").write_text("opaque")
        row = dict(provider="codex",profileDir=str(home),authKind="local-cli",id="work")
        registry.write_text(json.dumps({"accounts":[row,dict(row,id="remote",computerId="another"),
            dict(row,id="disabled",enabled=False),dict(row,id="other",authKind="api-key")]}))
        with patch.dict(os.environ,TELOGINS_REGISTRY=str(registry)):
            self.assertEqual(set(logins("codex")),{"cli","work"})
            app = self.app("codex","work")
            app.command("registry")
            self.assertEqual(self.check_sent(app,"registry")["profile"]["CODEX_HOME"],str(home/".codex"))

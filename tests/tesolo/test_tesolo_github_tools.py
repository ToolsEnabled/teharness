"""Exercise every GitHub action using only a private, offline executable."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import tesolo_github_tools as gh


# This fixture implements just the subset of gh expected by this transport.
# It never opens a connection and has no credentials.
_FIXTURE = r'''
from pathlib import Path
import os, sys, json, time
root = Path(os.environ["HOME"])
mode = (root/"scenario").read_text()
argv = sys.argv[1:]
event = dict(argv=argv, cwd=os.getcwd(), names=sorted(os.environ), stdin=sys.stdin.read())
with (root/"calls").open("a") as f:
    f.write(json.dumps(event)+"\n")
if argv == ["auth", "status", "--hostname", "github.com"]:
    print("private status placeholder")
    print("private status detail",file=sys.stderr)
    if mode=="slow-status": time.sleep(10)
    sys.exit(int(mode=="offline"))
if not (argv[:4]==["api","--hostname","github.com","--method"] and
        (len(argv)==6 and argv[4]=="GET" and not event["stdin"] or
         len(argv)==8 and argv[4]=="POST" and argv[6:]==["--input","-"] and event["stdin"])):
    sys.exit(9)
method, url = argv[4:6]
if mode=="wait":
    (root/"waiting").write_text(str(os.getpid()))
    time.sleep(10)
if mode=="huge":
    print("x"*300000)
    sys.exit(0)
if mode=="wrong" or mode=="ambiguous" and method=="POST":
    print("private failure detail",file=sys.stderr)
    print("private output detail")
    sys.exit(4)
if mode=="malformed" or mode=="invalid-post" and method=="POST":
    print("invalid JSON")
    sys.exit(0)
if mode=="invalid-id":
    print('{"id":false,"number":true}')
    sys.exit(0)
if mode=="invalid-list":
    print('{}')
    sys.exit(0)
body = json.loads(event["stdin"]) if event["stdin"] else {}
repo = dict(id=8, name="demo", full_name="team/demo", owner={"login":"team"}, default_branch="main",
            permissions={"push":True}, visibility="public", private=False, internal_notes="excluded")
if mode=="transfer": repo["full_name"]="elsewhere/demo"
if mode=="replace": repo["id"]=12
if mode=="restrict": repo["permissions"]={"push":False}
if mode=="archived": repo["archived"]=True
if mode=="disabled": repo["has_issues"]=False
issue = dict(id=111, number=22, title="Title", state="open", labels=[{"name":"bug"}],
             assignees=[{"login":"dev"}], user={"login":"support"}, body="Hello", secret_blob="excluded")
pull = dict(issue, number=33, title="Fix", head={"ref":"feature", "repo":{"full_name":"fork/demo"}},
            base={"ref":"main"}, draft=False, merged=False)
release = dict(id=123, tag_name=body.get("tag_name","v3"), target_commitish="main", assets=[{"name":"build"}])
if mode=="sensitive":
    issue["body"]="ghp_"+"x"*50
    issue["title"]="Header\x1b[2J"
if mode=="long":
    issue["body"]="文"*60000
    issue["title"]="X"*500
    issue["labels"]=["x"*100]*50
    issue["assignees"]=[{"login":"x"*100}]*50
if url=="repos/team/demo": out=repo
elif url.startswith("repos/team/demo/issues?"):
    out=[issue,dict(issue,pull_request={})] if mode!="long" else [dict(issue,body="excerpt")]*20
elif url in ("repos/team/demo/issues","repos/team/demo/issues/22"): out=issue
elif url=="repos/team/demo/issues/22/comments": out={"id":456,"body":body["body"]}
elif url.startswith("repos/team/demo/pulls?"): out=[pull]
elif url in ("repos/team/demo/pulls","repos/team/demo/pulls/33"): out=pull
elif url.startswith("repos/team/demo/releases?"): out=[release]
elif url=="repos/team/demo/releases": out=release
elif url=="repos/team/demo/dispatches": sys.exit(0)
else: sys.exit(10)
print(json.dumps(out))
'''

_BASE = dict(owner="team", repo="demo")
_REQUEST_ID = "release-42"
_READS = ("repo_get", "issue_list", "issue_get", "pull_request_list", "pull_request_get", "release_list")
_WRITES = ("issue_create", "issue_comment_create", "pull_request_create", "release_create", "repository_dispatch")
_WRITE = dict(_BASE, idempotencyKey=_REQUEST_ID)


@unittest.skipUnless(os.name == "posix", "Trusted executable transport requires POSIX pipes")
class GitHubCases(unittest.TestCase):
    def setUp(self):
        # The private gh fixture must not inherit a group-writable umask.
        self.addCleanup(os.umask, os.umask(0o077))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.workspace = self.home / "project with spaces"
        self.workspace.mkdir()
        self.exe = self.home / ".local/bin/gh"
        self.exe.parent.mkdir(parents=True)
        self.exe.write_text("#!" + sys.executable + " -I\n" + _FIXTURE)
        self.exe.chmod(0o700)
        self.hosts = self.home / ".config/gh/hosts.yml"
        self.hosts.parent.mkdir(parents=True)
        self.hosts.touch(mode=0o600)
        self.log = self.home / "calls"
        self.state = self.home / ".local/state/tesolo/github"
        self.closed = threading.Event()
        self.reviews = []
        self.scenario("success")
        self.start(patch.dict(os.environ, dict(HOME=str(self.home), PATH=str(self.workspace),
                                               GH_REPO="ignored", GH_HOST="wrong", GH_TOKEN="", GITHUB_TOKEN="",
                                               GH_DEBUG="ignored", GIT_CONFIG="ignored", PYTHONPATH="ignored"),
                              clear=True))
        self.start(patch.object(gh, "_candidates", return_value=(self.exe,)))
        real_popen = subprocess.Popen

        def fixture_only(argv, **kwargs):
            self.assertEqual(Path(argv[0]), self.exe)
            self.assertFalse(kwargs.get("shell"))
            self.assertTrue(kwargs.get("start_new_session"))
            self.assertEqual(kwargs["env"]["GH_HOST"], "github.com")
            self.assertEqual(kwargs["env"]["GH_PROMPT_DISABLED"], "1")
            self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
            self.assertEqual(kwargs["cwd"], "/")
            return real_popen(argv, **kwargs)

        self.start(patch.object(subprocess, "Popen", side_effect=fixture_only))

    def start(self, patcher):
        value = patcher.start()
        self.addCleanup(patcher.stop)
        return value

    def scenario(self, mode):
        (self.home / "scenario").write_text(mode)

    def service(self, approve=None):
        return gh.GitHubTools(self.workspace, self.closed, approve=approve)

    def allow(self, title, message):
        self.reviews.append((title, message))
        return True

    def history(self):
        return [json.loads(s) for s in self.log.read_text().splitlines()] if self.log.exists() else []

    def posts(self):
        return [event for event in self.history() if "POST" in event["argv"]]

    def invoke(self, service, op, args, *, fail=False):
        result = service.call("github_" + op, args)
        self.assertEqual(result["isError"], fail, str(result)[:280])
        self.assertEqual(len(result["content"]), 1)
        self.assertEqual(result["content"][0]["type"], "text")
        text = result["content"][0]["text"]
        self.assertLessEqual(len(text.encode()), 23000)
        return json.loads(text)

    def test_read_only_actions_and_exact_requests(self):
        reads = self.service()
        self.assertEqual({s["name"] for s in reads.tools}, {"github_" + op for op in _READS})
        self.assertTrue(all(s["annotations"]["readOnlyHint"] for s in reads.tools))
        self.assertEqual(self.history()[0]["argv"], ["auth", "status", "--hostname", "github.com"])
        cases = [
            ("repo_get", {}, "", "defaultBranch", "main"),
            ("issue_list", {}, "/issues?state=open&sort=created&direction=desc&per_page=20", "count", 1),
            ("issue_get", dict(issueNumber=22), "/issues/22", "labels", ["bug"]),
            ("pull_request_list", dict(state="all", direction="asc", sort="popularity", limit=3),
             "/pulls?state=all&sort=popularity&direction=asc&per_page=3", "count", 1),
            ("pull_request_get", dict(pullNumber=33), "/pulls/33", "pullNumber", 33),
            ("release_list", dict(limit=2), "/releases?per_page=2", "count", 1),
        ]
        for op, fields, suffix, key, value in cases:
            with self.subTest(tool=op):
                out = self.invoke(reads, op, dict(_BASE, **fields))
                self.assertNotIn("excluded", str(out))
                self.assertEqual(out[key], value)
                self.assertEqual(out["contentTrust"], "untrusted")
                self.assertEqual(out["repository"], "team/demo")
                if op == "pull_request_get":
                    self.assertEqual(out["head"]["repository"], "fork/demo")
                if op == "issue_list":
                    self.assertNotIn("body", out["issues"][0])
                if op == "release_list":
                    self.assertEqual(out["releases"][0]["assetCount"], 1)
                event = self.history()[-1]
                self.assertEqual(event["argv"], ["api", "--hostname", "github.com", "--method", "GET",
                                                  "repos/team/demo" + suffix])
                self.assertEqual(event["stdin"], "")
                self.assertFalse(set(event["names"]) & {"GH_TOKEN", "GITHUB_TOKEN", "GH_REPO", "GH_DEBUG",
                                                        "GIT_CONFIG", "PYTHONPATH"})
        for op in _WRITES:
            self.invoke(reads, op, dict(_WRITE, title="Attempt"), fail=True)
        self.assertEqual(len(self.history()), 7)
        self.assertFalse(self.state.exists())
        self.assertEqual(list(self.workspace.iterdir()), [])

    def test_writes_use_exact_json_and_real_review(self):
        service = self.service(self.allow)
        self.assertEqual(len(service.tools), 11)
        for item in service.tools:
            self.assertFalse(item["inputSchema"]["additionalProperties"])
            self.assertNotIn("approvalToken", item["inputSchema"]["properties"])
            if not item["annotations"]["readOnlyHint"]:
                self.assertIn("idempotencyKey", item["inputSchema"]["required"])
        cases = [
            ("issue_create", dict(title="Create", body="Line\nTwo", labels=["bug"], assignees=["dev"]),
             "issues", dict(title="Create", body="Line\nTwo", labels=["bug"], assignees=["dev"]), "issueNumber", 22),
            ("issue_comment_create", dict(issueNumber=22, body="@file literal & $(not-run)"),
             "issues/22/comments", dict(body="@file literal & $(not-run)"), "id", 456),
            ("pull_request_create", dict(title="Fix it", head="fork:feat/fix", base="main", draft=True,
                                         maintainerCanModify=False), "pulls",
             dict(title="Fix it", head="fork:feat/fix", base="main", body="", draft=True, maintainer_can_modify=False),
             "pullNumber", 33),
            ("release_create", dict(tagName="v4", targetCommitish="release", name="Four", body="Details",
                                    prerelease=True, generateReleaseNotes=True), "releases",
             dict(tag_name="v4", target_commitish="release", name="Four", body="Details",
                  draft=False, prerelease=True, generate_release_notes=True), "tagName", "v4"),
            ("repository_dispatch", dict(eventType="rebuild", clientPayload={"items": [1, True, None]}), "dispatches",
             dict(event_type="rebuild", client_payload={"items": [1, True, None]}), "dispatched", True),
        ]
        for op, fields, suffix, expected, key, value in cases:
            with self.subTest(tool=op):
                result = self.invoke(service, op, dict(_WRITE, **fields))
                self.assertFalse(result["replayed"])
                self.assertEqual(result[key], value)
                post = self.posts()[-1]
                self.assertEqual(post["argv"], ["api", "--hostname", "github.com", "--method", "POST",
                                                 "repos/team/demo/" + suffix, "--input", "-"])
                self.assertEqual(json.loads(post["stdin"]), expected)
                title, message = self.reviews[-1]
                self.assertIn("team/demo", title)
                self.assertIn(str(self.workspace), message)
                self.assertEqual(json.loads(message.split("Send this JSON to GitHub\n", 1)[1]), expected)
                self.assertNotIn(_REQUEST_ID, message)
                self.assertNotIn(_REQUEST_ID, str(self.history()))
                replay = self.invoke(service, op, dict(_WRITE, **fields))
                self.assertTrue(replay["replayed"])
                self.assertEqual(replay[key], value)
                if op == "pull_request_create":
                    self.assertIn('From "fork:feat/fix" into "main"', message)
                if op == "issue_comment_create":
                    self.assertIn("#22", message)
                if op == "release_create":
                    self.assertIn('Publish release "v4"', message)
                if op == "repository_dispatch":
                    self.assertIn("workflows", message)
        self.assertEqual(len(self.posts()), 5)
        self.assertEqual(len(self.reviews), 5)
        self.assertEqual(list(self.workspace.iterdir()), [])
        self.assertEqual(len(list(self.state.iterdir())), 5)
        for file in self.state.iterdir():
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            self.assertRegex(file.name, "^[a-f0-9]{64}$")
            self.assertRegex(file.read_text(), r'^[a-f0-9]{64}\n\{[a-zA-Z0-9":,]*\}\n$')

    def test_original_defaults(self):
        service = self.service(self.allow)
        self.invoke(service, "issue_create", dict(_WRITE, title="A"))
        self.assertEqual(json.loads(self.posts()[-1]["stdin"]),
                         dict(title="A", body="", labels=[], assignees=[]))
        self.invoke(service, "pull_request_create", dict(_WRITE, title="A", head="feature", base="main"))
        self.assertEqual(json.loads(self.posts()[-1]["stdin"]), dict(
            title="A", body="", head="feature", base="main", draft=False, maintainer_can_modify=True))
        self.invoke(service, "release_create", dict(_WRITE, tagName="v1", draft=True))
        self.assertEqual(json.loads(self.posts()[-1]["stdin"]),
                         dict(tag_name="v1", draft=True, prerelease=False, generate_release_notes=False))
        self.assertIn('Save draft "v1"', self.reviews[-1][1])
        self.assertIn('Target for a new tag "main"', self.reviews[-1][1])
        self.invoke(service, "repository_dispatch", dict(_WRITE, eventType="ping"))
        self.assertEqual(json.loads(self.posts()[-1]["stdin"]), dict(event_type="ping", client_payload={}))

    def test_no_prompt_or_post_without_explicit_true(self):
        def failure(*_):
            raise RuntimeError("internal prompt error")
        for review in (None, False, lambda *_: False, lambda *_: 1, lambda *_: "ok", failure):
            service = self.service(review)
            result = self.invoke(service, "issue_create", dict(_WRITE, title="Proposal"), fail=True)
            self.assertNotIn("internal prompt error", str(result))
        self.assertFalse(self.state.exists())
        self.assertFalse(self.posts())

    def test_no_post_after_cancellation_or_workspace_change(self):
        def change(*_):
            self.workspace.rename(self.home / "old")
            self.workspace.mkdir()
            return True

        def cancel(*_):
            self.closed.set()
            return True

        for review in (change, cancel):
            service = self.service(review)
            self.invoke(service, "issue_create", dict(_WRITE, title="Proposal"), fail=True)
        self.assertFalse(self.state.exists())
        self.assertFalse(self.posts())
        self.assertFalse(self.service(self.allow).tools)

    def test_no_post_after_executable_or_cli_configuration_change(self):
        def switch(*_):
            self.hosts.write_text("changed")
            return True

        def upgrade(*_):
            self.exe.write_text(self.exe.read_text() + "\n# changed\n")
            return True

        for review in (switch, upgrade):
            service = self.service(review)
            out = self.invoke(service, "issue_create", dict(_WRITE, title="Test"), fail=True)
            self.assertIn("changed", out["error"])
        self.assertFalse(self.posts())

    def test_moved_repository_invalid_grants_or_target_replacement(self):
        service = self.service(self.allow)
        for mode, op, args in (("transfer", "issue_create", dict(title="Test")),
                               ("disabled", "issue_create", dict(title="Test")),
                               ("archived", "issue_comment_create", dict(issueNumber=22, body="Test")),
                               ("restrict", "repository_dispatch", dict(eventType="go")),
                               ("restrict", "release_create", dict(tagName="v1"))):
            self.scenario(mode)
            self.invoke(service, op, dict(_WRITE, **args), fail=True)
        self.assertFalse(self.posts())
        self.assertFalse(self.reviews)
        self.scenario("success")

        def replace(*_):
            self.scenario("replace")
            return True

        self.invoke(self.service(replace), "release_create", dict(_WRITE, tagName="v1"), fail=True)
        self.assertFalse(self.posts())
        self.scenario("restrict")
        self.invoke(service, "issue_create", dict(_WRITE, title="Contributor"))
        self.assertEqual(len(self.posts()), 1)

    def test_request_snapshot_and_durable_exact_replay(self):
        args = dict(_WRITE, title="Mark", labels=["visible"], body="original")
        original = dict(args, labels=args["labels"][:])

        def review(title, message):
            args["owner"] = "elsewhere"
            args["labels"].append("unreviewed")
            args["body"] = "different"
            return self.allow(title, message)

        first = self.invoke(self.service(review), "issue_create", args)
        self.assertFalse(first["replayed"])
        self.assertEqual(json.loads(self.posts()[0]["stdin"])["labels"], ["visible"])
        self.assertEqual(json.loads(self.posts()[0]["stdin"])["body"], "original")
        second = self.service(self.allow)
        result = self.invoke(second, "issue_create", original)
        self.assertTrue(result["replayed"])
        self.assertEqual(result["issueNumber"], 22)
        out = self.invoke(second, "issue_create", dict(original, body="changed"), fail=True)
        self.assertIn("different request", out["error"])
        self.assertEqual(len(self.posts()), 1)
        self.assertEqual(len(self.reviews), 1)

    def test_independent_sessions_cannot_double_submit(self):
        args = dict(_WRITE, issueNumber=22, body="Only once")
        other = self.service(self.allow)
        nested = []

        def review(*_):
            nested.append(other.call("github_issue_comment_create", args))
            return True

        out = self.invoke(self.service(review), "issue_comment_create", args, fail=True)
        self.assertIn("reserved", out["error"])
        self.assertFalse(nested[0]["isError"])
        self.assertEqual(len(self.posts()), 1)

    def test_uncertain_completion_cannot_retry(self):
        for mode in ("ambiguous", "invalid-post"):
            self.scenario(mode)
            args = dict(_WRITE, idempotencyKey="review-" + mode, title="Check")
            out = self.invoke(self.service(self.allow), "issue_create", args, fail=True)
            self.assertIn("uncertain", out["error"])
            self.assertNotIn("private", out["error"])
            self.scenario("success")
            out = self.invoke(self.service(self.allow), "issue_create", args, fail=True)
            self.assertIn("may already", out["error"])
        self.assertEqual(len(self.posts()), 2)
        self.assertEqual(len(self.reviews), 2)

    def test_input_boundary_rejects_before_transport(self):
        service = self.service(self.allow)
        for value in ("branch/name", "--help", "../other", "path%2f", "repo#1", "node?cmd", "{owner}",
                      "", "a\nb", "a" * 101, True, 42):
            self.invoke(service, "repo_get", dict(_BASE, repo=value), fail=True)
        for fields in (dict(sort="popularity"), dict(state="open&limit=100"), dict(direction="random"),
                       dict(limit=0), dict(limit=True), dict(limit=21), dict(limit="2")):
            self.invoke(service, "issue_list", dict(_BASE, **fields), fail=True)
        for value in (0, 2**53, True, 1.5, "1"):
            self.invoke(service, "issue_get", dict(_BASE, issueNumber=value), fail=True)
        for fields in (dict(approvalToken="not-allowed"), dict(idempotencyKey="short"), dict(labels=["a", "a"]),
                       dict(labels=["a"] * 21), dict(assignees=["@name"]), dict(assignees="name"),
                       dict(body=None), dict(body="a" * 65537), dict(title="line\nbreak"),
                       dict(title="  "), dict(body="\u202efake"), dict(body="\x1b[0m")):
            self.invoke(service, "issue_create", {**_WRITE, "title": "Example", **fields}, fail=True)
        self.invoke(service, "issue_create", dict(_BASE, title="Missing ID"), fail=True)
        self.invoke(service, "issue_create", dict(_WRITE), fail=True)
        self.invoke(service, "release_create", dict(_WRITE, draft=1, tagName="v1"), fail=True)
        self.invoke(service, "issue_comment_create", dict(_WRITE, issueNumber=22, body=" "), fail=True)
        self.invoke(service, "repo_get", dict(_BASE, apiHost="other"), fail=True)
        self.assertTrue(service.call("github_repo_get", None)["isError"])
        self.assertTrue(service.call("github_not_a_tool", {})["isError"])
        self.assertFalse(self.reviews)
        self.assertEqual(len(self.history()), 1)

    def test_credentials_and_invalid_payloads_never_appear_in_preview_or_output(self):
        service = self.service(self.allow)
        loop = []
        loop.append(loop)
        for payload in ([], {"key": loop}, {"v": float("nan")}, {"v": float("inf")}, {"v": set()},
                        {"key": "ع" * 32768}, {"nested": [{"apiKey": "dummy"}]}, {"access_token": "dummy"},
                        {str(i): i for i in range(11)}, {"key": {"": 1}}, {"key": 2**53}):
            self.invoke(service, "repository_dispatch", dict(_WRITE, eventType="test", clientPayload=payload),
                        fail=True)
        for body in ("github_pat_" + "z" * 28, "Authorization: placeholder", "x?token=example",
                     "password=placeholder", "Bearer " + "x" * 20, "-----BEGIN " + "PRIVATE KEY-----"):
            out = self.invoke(service, "issue_create", dict(_WRITE, title="x", body=body), fail=True)
            self.assertNotIn(body, str(out))
        self.assertFalse(self.reviews)
        self.assertEqual(len(self.history()), 1)
        self.scenario("sensitive")
        out = self.invoke(service, "issue_get", dict(_BASE, issueNumber=22))
        self.assertNotIn("ghp_", out["body"])
        self.assertNotIn("\x1b", out["title"])

    def test_large_input_and_bounded_result(self):
        service = self.service(self.allow)
        self.scenario("long")
        out = self.invoke(service, "issue_get", dict(_BASE, issueNumber=22))
        self.assertTrue(out["truncated"])
        self.assertEqual(out["issueNumber"], 22)
        result = self.invoke(service, "issue_list", _BASE)
        self.assertTrue(result["truncated"])
        self.assertGreater(result["count"], 0)
        self.assertEqual(len(result["issues"]), result["count"])
        self.scenario("success")
        body = "文" * 65536
        result = self.invoke(service, "issue_comment_create", dict(_WRITE, issueNumber=22, body=body))
        self.assertTrue(result["truncated"])
        self.assertEqual(json.loads(self.posts()[-1]["stdin"])["body"], body)
        self.assertIn("文", self.reviews[-1][1])
        self.assertEqual(json.loads(self.reviews[-1][1].split("Send this JSON to GitHub\n", 1)[1])["body"], body)

    def test_auth_unconfigured_untrusted_or_unavailable(self):
        self.hosts.rename(self.home / "backup")
        self.assertFalse(self.service().tools)
        (self.home / "backup").rename(self.hosts)
        self.exe.chmod(0o777)
        self.assertFalse(self.service().tools)
        self.exe.chmod(0o700)
        self.exe.rename(self.workspace / "gh")
        self.exe.symlink_to(self.workspace / "gh")
        self.assertFalse(self.service().tools)
        self.exe.rename(self.home / "shortcut")
        (self.workspace / "gh").rename(self.exe)
        with patch.dict(os.environ, {"GH_CONFIG_DIR": str(self.workspace)}):
            self.assertFalse(self.service().tools)
        self.assertFalse(self.history())
        self.scenario("offline")
        self.assertFalse(self.service(self.allow).tools)
        self.scenario("slow-status")
        with patch.object(gh, "_AUTH_TIMEOUT", .2):
            before = time.monotonic()
            self.assertFalse(self.service(self.allow).tools)
            self.assertLess(time.monotonic() - before, 2)
        self.assertFalse(self.state.exists())

    def test_response_failure_timeout_and_close(self):
        service = self.service()
        for scenario in ("wrong", "malformed", "invalid-id"):
            self.scenario(scenario)
            out = self.invoke(service, "issue_get", dict(_BASE, issueNumber=22), fail=True)
            self.assertNotIn("private", str(out))
        self.scenario("invalid-list")
        self.invoke(service, "release_list", _BASE, fail=True)
        self.scenario("huge")
        with patch.object(gh, "_MAX_RESPONSE", 10000):
            self.assertIn("too much", self.invoke(service, "repo_get", _BASE, fail=True)["error"])
        self.scenario("wait")
        with patch.object(gh, "_API_TIMEOUT", 1.0):
            self.assertIn("timed out", self.invoke(service, "repo_get", _BASE, fail=True)["error"])
        signal_file = self.home / "waiting"
        if signal_file.exists():
            signal_file.rename(self.home / "previous")
        output = []
        thread = threading.Thread(target=lambda: output.append(service.call("github_repo_get", _BASE)))
        thread.start()
        deadline = time.monotonic() + 2
        while not signal_file.exists() and time.monotonic() < deadline:
            time.sleep(.02)
        self.closed.set()
        thread.join(2)
        self.assertTrue(signal_file.exists())
        self.assertFalse(thread.is_alive())
        self.assertTrue(output[0]["isError"])
        self.assertIn("closed", str(output[0]))
        self.invoke(service, "repo_get", _BASE, fail=True)

    def test_receipts_never_written_inside_project(self):
        with patch.dict(os.environ, {"XDG_STATE_HOME": str(self.workspace)}):
            service = self.service(self.allow)
            self.assertEqual(len(service.tools), 6)
            self.invoke(service, "issue_create", dict(_WRITE, title="Test"), fail=True)
        self.state.parent.mkdir(parents=True)
        self.state.symlink_to(self.workspace)
        self.assertEqual(len(self.service(self.allow).tools), 6)
        self.assertFalse(list(self.workspace.iterdir()))
        self.assertFalse(self.posts())


if __name__ == "__main__":
    unittest.main()

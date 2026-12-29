"""Regression tests for TESolo hub-restart durability and sealed-release / host self-guards."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tesolo"))

from tesolo_controls import Controls
from tesolo_core_tools import Refused, guard_instruction_write
from tesolo_cycles import Cycles
from tesolo_execution import _check_instruction_write, _check_tokens_hub_self_stop, detect_own_service_unit
from tesolo_local_files import LocalFiles
from tesolo_tools import _guard_tool_instruction_write
from tesolo_workspace_tools import WorkspaceTools
import tesolo_teharness


class TestTesoloRestartDurability(unittest.TestCase):
    def test_hub_post_retries_across_hub_restart_and_refreshes_token(self):
        attempts = {"n": 0, "tokens": []}
        with tempfile.TemporaryDirectory() as td:
            state_dir = Path(td)
            token_file = state_dir / "operator-token"
            token_file.write_text("old-token\n", encoding="utf-8")

            class Handler(BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass

                def do_POST(self):
                    attempts["n"] += 1
                    attempts["tokens"].append(self.headers.get("Authorization"))
                    length = int(self.headers.get("Content-Length", "0") or 0)
                    if length:
                        self.rfile.read(length)
                    if attempts["n"] == 1:
                        # Simulate hub shutting down mid-restart
                        token_file.write_text("new-token\n", encoding="utf-8")
                        self.send_response(503)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(b'{"ok":false,"error":"restarting"}')
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"ok": True, "leadId": "lead-abc"}).encode("utf-8"))

            srv = HTTPServer(("127.0.0.1", 0), Handler)
            port = srv.server_address[1]
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            old_url = os.environ.get("TEHARNESS_HUB_URL")
            old_state = os.environ.get("TEHARNESS_STATE_DIR")
            try:
                os.environ["TEHARNESS_HUB_URL"] = f"http://127.0.0.1:{port}"
                os.environ["TEHARNESS_STATE_DIR"] = str(state_dir)
                sleeps = []
                resp = tesolo_teharness.hub_post(
                    "/api/tesolo/join",
                    {"sessionId": "s1"},
                    retry_delays=(0.01, 0.02, 0.05),
                    sleep_fn=sleeps.append,
                )
                self.assertEqual(resp, {"ok": True, "leadId": "lead-abc"})
                self.assertEqual(attempts["n"], 2)
                self.assertEqual(sleeps, [0.01])
                self.assertEqual(attempts["tokens"], ["Bearer old-token", "Bearer new-token"])
            finally:
                srv.shutdown()
                srv.server_close()
                if old_url is None:
                    os.environ.pop("TEHARNESS_HUB_URL", None)
                else:
                    os.environ["TEHARNESS_HUB_URL"] = old_url
                if old_state is None:
                    os.environ.pop("TEHARNESS_STATE_DIR", None)
                else:
                    os.environ["TEHARNESS_STATE_DIR"] = old_state

    def test_cycles_auto_retry_on_hub_restart_and_transient_errors_without_pausing(self):
        now = [1000.0]
        for mode, cmd in (
            ("goal", "/goal keep checking live site"),
            ("scheduler", "/scheduler 15m interval guard the deployment"),
            ("loop", "/loop every 10m verify health"),
            ("hillclimb", "/hillclimb 30m improve throughput"),
        ):
            with self.subTest(mode=mode):
                cycles = Cycles(None, f"sid-{mode}", "/tmp/scope", clock=lambda: now[0])
                cycles.command(cmd)
                turn1 = cycles.poll("/tmp/scope", ready=True, monitor_ready=True, metered=False)
                self.assertIsNotNone(turn1)
                note1 = cycles.finish(turn1.id, "error", transient=True)
                self.assertIn("auto-retrying in 15s", note1)
                self.assertEqual(cycles._jobs[mode].state, "active")
                self.assertEqual(cycles._jobs[mode].transient_retries, 1)
                self.assertEqual(cycles._jobs[mode].due, now[0] + 15.0)

                # Advance past backoff -> next poll dispatches automatically
                now[0] += 16.0
                turn2 = cycles.poll("/tmp/scope", ready=True, monitor_ready=True, metered=False)
                self.assertIsNotNone(turn2)
                self.assertIn("hub restart", turn2.prompt)

                # Second restart doubles backoff to 30s and stays active
                note2 = cycles.finish(turn2.id, "restarted")
                self.assertIn("auto-retrying in 30s", note2)
                self.assertEqual(cycles._jobs[mode].state, "active")
                self.assertEqual(cycles._jobs[mode].transient_retries, 2)

                # Backoff caps at 300s even after 10 consecutive restarts
                for expected_s in (60, 120, 240, 300, 300):
                    now[0] += 400.0
                    t_next = cycles.poll("/tmp/scope", ready=True, monitor_ready=True, metered=False)
                    self.assertIsNotNone(t_next)
                    note_next = cycles.finish(t_next.id, "error", transient=True)
                    self.assertIn(f"auto-retrying in {expected_s}s", note_next)
                    self.assertEqual(cycles._jobs[mode].state, "active")

                # A successful turn clears transient_retries
                now[0] += 400.0
                t_ok = cycles.poll("/tmp/scope", ready=True, monitor_ready=True, metered=False)
                self.assertIsNotNone(t_ok)
                reply = "<!-- SCHEDULER_WAKE: 15m | ok -->" if mode == "scheduler" else "Progress saved."
                cycles.finish(t_ok.id, "done", reply)
                self.assertEqual(cycles._jobs[mode].transient_retries, 0)

                # Non-transient error still pauses cleanly
                now[0] += 1000.0
                t_bad = cycles.poll("/tmp/scope", ready=True, monitor_ready=True, metered=False)
                if t_bad is not None:
                    cycles.finish(t_bad.id, "error", transient=False)
                    self.assertEqual(cycles._jobs[mode].state, "paused")

    def test_controls_transient_error_classifier(self):
        for msg in (
            "The hub restarted during this turn",
            "Could not reach TEHarness on 127.0.0.1:45281 (ConnectionRefusedError)",
            "HTTP 503 Service Unavailable",
            "Stream interrupted.",
            "ConnectionResetError: peer reset",
            "Request timed out",
        ):
            self.assertTrue(Controls.is_transient_error(msg), f"should be transient: {msg}")
        for msg in ("", "Invalid API key", "Permission denied", "JSON decode error"):
            self.assertFalse(Controls.is_transient_error(msg), f"should not be transient: {msg}")

    def test_sealed_release_and_hub_self_stop_guards(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            sealed = root / "releases" / "v1"
            (sealed / "server").mkdir(parents=True)
            (sealed / "RELEASE-MANIFEST.sha256").write_text("abc  server/app.py\n", encoding="utf-8")
            (sealed / "RELEASE-RECEIPT.json").write_text('{"ok":true}\n', encoding="utf-8")
            sealed_file = sealed / "server" / "app.py"
            sealed_file.write_text("OK = True\n", encoding="utf-8")
            current = root / "current"
            current.symlink_to(sealed)

            repo = root / "repo"
            repo.mkdir()
            repo_file = repo / "app.py"
            repo_file.write_text("OK = True\n", encoding="utf-8")

            # Direct & symlink file write guards
            with self.assertRaises(Refused):
                guard_instruction_write(sealed_file)
            with self.assertRaises(Refused):
                guard_instruction_write(current / "server" / "app.py")
            guard_instruction_write(repo_file)

            # LocalFiles, ToolBox guard, and WorkspaceTools block sealed release mutations (relative & symlink)
            lf = LocalFiles(sealed, threading.Event())
            with self.assertRaises(Refused):
                lf.write("server/app.py", content="HACK = True\n")
            with self.assertRaises(Refused):
                _guard_tool_instruction_write("workspace_write_file", {"path": "server/app.py"}, sealed)
            wt = WorkspaceTools(sealed)
            with self.assertRaises(Refused):
                wt.workspace_mkdir("server/sub", True)

            # Shell execution guards: chmod +w, FD redirections (1>, 2>>), quoted nested inline python, bare relative inline
            with self.assertRaises(Refused):
                _check_instruction_write(["chmod", "u+w", str(current / "server" / "app.py")], cwd=repo)
            with self.assertRaises(Refused):
                _check_instruction_write(["/bin/sh", "-c", f"echo x >> {sealed_file}"], cwd=repo)
            with self.assertRaises(Refused):
                _check_instruction_write(["/bin/sh", "-c", f"echo x 1>{sealed_file}"], cwd=repo)
            with self.assertRaises(Refused):
                _check_instruction_write(["/bin/sh", "-c", f"echo x 2>>{sealed_file}"], cwd=repo)
            with self.assertRaises(Refused):
                _check_instruction_write(
                    ["python3", "-c", f"open({str(sealed_file)!r}, 'w').write('x')"],
                    cwd=repo,
                )
            with self.assertRaises(Refused):
                _check_instruction_write(
                    ["python3", "-c", "open('app.py', 'w').write('x')"],
                    cwd=sealed / "server",
                )
            with self.assertRaises(Refused):
                _check_instruction_write(
                    ["/bin/sh", "-c", f'python3 -c "import os; open(\\\"{sealed_file}\\\", \\\"w\\\").write(\\\"x\\\")"'],
                    cwd=repo,
                )

            # Read-only commands (including > inside quotes in sealed cwd!) and normal git repo edits allowed
            _check_instruction_write(["cat", str(sealed_file)], cwd=repo)
            _check_instruction_write(["/bin/sh", "-c", "awk 'NR > 1 {print}' server/app.py"], cwd=sealed)
            _check_instruction_write(["/bin/sh", "-c", 'python3 -c "if len([1]) > 0: print(1)"'], cwd=sealed)
            _check_instruction_write(["/bin/sh", "-c", 'python3 -c "def f() -> int: return 1"'], cwd=sealed)
            _check_instruction_write(["chmod", "u+w", str(repo_file)], cwd=repo)

            # Dynamic cgroup unit detection (with and without app.slice) & hub self-stop / self-kill guard
            self.assertEqual(
                detect_own_service_unit(
                    env={},
                    cgroup_text="0::/user.slice/user-1000.slice/user@1000.service/app.slice/example-hub.service\n",
                ),
                "example-hub.service",
            )
            self.assertEqual(
                detect_own_service_unit(
                    env={},
                    cgroup_text="0::/user.slice/user-1000.slice/user@1000.service/example-hub.service\n",
                ),
                "example-hub.service",
            )

            with self.assertRaises(Refused):
                _check_tokens_hub_self_stop(
                    ["systemctl", "--user", "stop", "example-hub.service"],
                    env={"TEHARNESS_SERVICE_UNIT": "example-hub.service"},
                )
            with self.assertRaises(Refused):
                _check_tokens_hub_self_stop(
                    ["kill", "-9", "54321"],
                    env={"TEHARNESS_HUB_PID": "54321"},
                )
            with self.assertRaises(Refused):
                _check_tokens_hub_self_stop(
                    ["kill", "-9", "-54321"],
                    env={"TEHARNESS_HUB_PID": "54321"},
                )
            # Liveness probe kill -0 is allowed!
            _check_tokens_hub_self_stop(
                ["kill", "-0", "54321"],
                env={"TEHARNESS_HUB_PID": "54321"},
            )
            # Status and restart remain allowed
            _check_tokens_hub_self_stop(
                ["systemctl", "--user", "status", "example-hub.service"],
                env={"TEHARNESS_SERVICE_UNIT": "example-hub.service"},
            )
            _check_tokens_hub_self_stop(
                ["systemctl", "--user", "restart", "example-hub.service"],
                env={"TEHARNESS_SERVICE_UNIT": "example-hub.service"},
            )


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Rehearse a staged, offline npm upgrade with a real Preview conversation and Board."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request


HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
NAME = "@toolsenabled/teharness"
NOTE_TEXTS = ["Before the upgrade — 記録", "Second Board entry — café"]
PROMPT = "Keep this chat through the package upgrade — 雪"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def manifest(archive):
    files = {}
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            name = PurePosixPath(member.name)
            require(name.parts and name.parts[0] == "package" and ".." not in name.parts, "Invalid npm package member")
            if member.isdir():
                continue
            require(member.isfile(), "Expected ordinary files in the release archive")
            key = str(name.relative_to("package"))
            require(key not in files, "Duplicate file in npm package")
            content = tar.extractfile(member).read()
            # npm bin-links normalizes the executable's CRLF shebang on POSIX.
            if key == "bin/teharness.mjs":
                content = re.sub(br"\A(#![^\r\n]+)\r\n", br"\1\n", content, count=1)
            files[key] = digest(content)
    require("bin/teharness.mjs" in files and "package.json" in files, "Missing TEHarness package entry point")
    return files


def install(npm, archive, files, prefix, env, log):
    with log.open("wb") as output:
        subprocess.run([npm, "install", "--global", "--offline", "--prefix", prefix, "--ignore-scripts",
                        "--no-audit", "--no-fund", archive], env=env, cwd=prefix.parent,
                       stdout=output, stderr=subprocess.STDOUT, timeout=120, check=True)
    cli = prefix / "bin/teharness"
    root = cli.resolve(strict=True).parents[1]
    require(root == (prefix / "lib/node_modules" / NAME).resolve(), "npm linked the CLI outside the expected prefix")
    require(json.loads((root / "package.json").read_text())["name"] == NAME, "Unexpected npm package name")
    for name, expected in files.items():
        require(digest((root / name).read_bytes()) == expected, f"Installed {name} differs from {archive.name}")
    return cli, root


# Operator sign-in (server/lib/operator-auth.mjs): a hub that writes an operator token to its state folder
# requires it on /api/*. Older releases write none and need none.
HUB_TOKENS = {}


def api(url, route, body=None):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"}
    token = HUB_TOKENS.get(urllib.parse.urlsplit(url).netloc)
    if token and route.startswith("/api/"):
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(url + route, data=data, headers=headers)
    with HTTP.open(request, timeout=12) as response:
        return json.load(response)


def until(check, description):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    raise RuntimeError(f"Timed out waiting for {description}")


@contextmanager
def hub(cli, env, home, log, state_dir):
    with log.open("wb") as output:
        proc = subprocess.Popen([cli, "serve", "--host", "127.0.0.1", "--port", "0"],
                                env=env, cwd=home, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT)
        try:
            def listening():
                require(proc.poll() is None, f"Hub exited with {proc.returncode}; see {log.name}")
                return re.search(r"TEHarness GUI: (http://127\.0\.0\.1:\d+)", log.read_text(errors="replace"))
            url = until(listening, "the installed hub").group(1)
            health = api(url, "/health")
            require(health.get("ok") and health.get("execMode") == "preview", "Expected a healthy private Preview hub")
            token_file = Path(state_dir) / "operator-token"
            if health.get("operatorAuth"):
                require(token_file.is_file(), "The hub requires sign-in but wrote no operator token")
                token = token_file.read_text(encoding="utf-8").strip()
                require(re.fullmatch(r"thop_[A-Za-z0-9_-]{43}", token), "The operator token file holds no token")
                HUB_TOKENS[urllib.parse.urlsplit(url).netloc] = token
            yield url, (health.get("operatorAuth") or {}).get("mode")
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise RuntimeError("The hub did not stop gracefully before the upgrade step")
            require(proc.returncode == 0, f"Hub shutdown returned {proc.returncode}; see {log.name}")


def saved_state(state_dir):
    """Read a saved workspace the way the hub does: since history format split-v1 each lead's messages live in
    lead-history/<lead id>.json beside harness-state.json, not in it (server/lib/store.mjs)."""
    state_dir = Path(state_dir)
    state = json.loads((state_dir / "harness-state.json").read_bytes())
    if state.get("historyFormat") == "split-v1":
        for lead in state.get("leads") or []:
            if not isinstance(lead, dict) or not isinstance(lead.get("id"), str) or isinstance(lead.get("messages"), list):
                continue
            history = state_dir / "lead-history" / (re.sub(r"[^A-Za-z0-9._-]", "_", lead["id"]) + ".json")
            lead["messages"] = json.loads(history.read_bytes())["messages"] if history.exists() else []
    return state


def saved_history_bytes(state_dir, lead_id):
    history = Path(state_dir) / "lead-history" / (re.sub(r"[^A-Za-z0-9._-]", "_", lead_id) + ".json")
    return history.read_bytes() if history.exists() else None


def records(state, lead_id):
    matches = [lead for lead in state["leads"] if lead["id"] == lead_id]
    require(len(matches) == 1, "Expected one saved lead with its original ID")
    lead = matches[0]
    if "messages" in lead:
        messages = lead["messages"]
    elif state.get("historyFormat") == "split-v1" and state_dir is not None:
        hist_path = Path(state_dir) / "lead-history" / f"{lead_id}.json"
        require(hist_path.is_file(), f"Missing split lead history file: {hist_path.name}")
        messages = json.loads(hist_path.read_bytes())["messages"]
    else:
        raise KeyError("messages")
    return {"leadId": lead_id, "messages": messages, "board": state["board"]}


def verify_preserved(before, after):
    require(after["messages"] == before["messages"], "The upgraded lead's ordered messages changed")
    original_ids = {b["id"] for b in before["board"]}
    current_ids = [b["id"] for b in after["board"]]
    require(len(current_ids) == len(set(current_ids)), "The upgraded Board contains duplicate IDs")
    require([b for b in after["board"] if b["id"] in original_ids] == before["board"],
            "The upgraded Board changed or reordered original entries")
    require([b["text"] for b in after["board"] if b.get("text") in NOTE_TEXTS] == NOTE_TEXTS[::-1],
            "The upgraded Board lost or duplicated an authored note")
    # The new hub can append notices about unfinished turns in an old workspace.
    return [entry_id for entry_id in current_ids if entry_id not in original_ids]


def seed(url, workspace):
    lead = api(url, "/api/leads", {"name": "Offline upgrade", "workspace": str(workspace),
                                   "provider": "claude", "mode": "READ"})["lead"]
    for text in NOTE_TEXTS:
        api(url, "/api/board", {"text": text, "author": "Upgrade fixture", "tag": "NOTE"})
    result = api(url, "/api/leads/" + lead["id"] + "/message", {"text": PROMPT, "mode": "READ"})
    user, assistant = result["userMsg"]["id"], result["assistantMsg"]["id"]

    def completed():
        history = records(api(url, "/api/state"), lead["id"])
        replies = [m for m in history["messages"] if m.get("id") == assistant and m.get("role") == "assistant"
                   and m.get("text") and m.get("streaming") is False]
        return history if len(replies) == 1 else None

    history = until(completed, "the old package's completed Preview reply")
    require([m["id"] for m in history["messages"] if m.get("role") == "user" and m.get("text") == PROMPT] == [user],
            "The original user message was missing or duplicated")
    notes = [b["text"] for b in history["board"] if b.get("text") in NOTE_TEXTS]
    require(notes == NOTE_TEXTS[::-1], "The original Board notes were missing or reordered")
    return history


def qualify(args, work, out, report):
    require(platform.system() in ("Linux", "Darwin"), "Use this qualification on macOS or Linux")
    node, npm = shutil.which("node"), shutil.which("npm")
    require(node and npm, "Install Node.js 20+ and npm before qualification")
    previous, current = args.previous.resolve(strict=True), args.current.resolve(strict=True)
    old_files, new_files = manifest(previous), manifest(current)
    require(old_files != new_files, "Choose two revisions whose packed files differ")
    home, prefix, stage = work / "private home", work / "install prefix", work / "staged candidate"
    home.mkdir()
    env = dict(HOME=str(home), PATH=os.pathsep.join([str(Path(node).parent), "/usr/bin", "/bin"]),
               TEHARNESS_EXEC_MODE="preview", TECI_API_URL="http://127.0.0.1:9", TECI_LOCAL_URL="http://127.0.0.1:9",
               NPM_CONFIG_CACHE=str(work / "npm cache"), NPM_CONFIG_USERCONFIG=os.devnull,
               NPM_CONFIG_OFFLINE="true", NPM_CONFIG_UPDATE_NOTIFIER="false")
    runtime = subprocess.check_output([node, "--version"], env=env, text=True).strip()
    require(int(runtime.lstrip("v").split(".")[0]) >= 20, "Node.js 20+ is required")
    report.update(system=platform.system(), machine=platform.machine(), node=runtime,
                  previousSha256=digest(previous.read_bytes()), currentSha256=digest(current.read_bytes()))
    cli, root = install(npm, previous, old_files, prefix, env, out / "install-previous.log")
    stage_cli, _ = install(npm, current, new_files, stage, env, out / "stage-current.log")
    legacy, durable = root / "state", home / ".local/state/teharness"
    legacy.mkdir(exist_ok=True)
    old_env = env.copy()
    # A prior release may itself support migration. Set only its fixture path in
    # that case so the upgrade still starts with real package-local customer data.
    if "migrate-state" in subprocess.check_output([cli, "--help"], env=env, cwd=home, text=True):
        old_env["TEHARNESS_STATE_DIR"] = str(legacy)
        report["previousLayout"] = "package-local via explicit old-hub setting"
    else:
        report["previousLayout"] = "package-local via old installed default"
    workspace = home / "workspace"
    workspace.mkdir()
    with hub(cli, old_env, home, out / "previous-hub.log", old_env.get("TEHARNESS_STATE_DIR") or legacy) as (url, _):
        before = seed(url, workspace)
    source = legacy / "harness-state.json"
    require(records(saved_state(legacy), before["leadId"]) == before, "Old package did not persist the accepted records")
    history = saved_history_bytes(legacy, before["leadId"])
    require(not durable.exists(), "Durable destination unexpectedly existed before migration")
    (out / "before.json").write_text(json.dumps(before, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    original = digest(source.read_bytes())
    with (out / "migration.json").open("wb") as log:
        subprocess.run([stage_cli, "migrate-state", "--from", legacy, "--json"], cwd=home, env=env,
                       stdout=log, stderr=subprocess.STDOUT, timeout=45, check=True)
    migrated = json.loads((out / "migration.json").read_bytes())
    require(migrated.get("action") == "migrated" and Path(migrated["source"]).samefile(legacy)
            and Path(migrated["destination"]).samefile(durable), "The staged command did not migrate the expected workspace")
    require(digest(source.read_bytes()) == original == digest((durable / source.name).read_bytes()),
            "Source and migrated workspace bytes changed during migration")
    require(saved_history_bytes(legacy, before["leadId"]) == history == saved_history_bytes(durable, before["leadId"]),
            "The lead's saved message history changed during migration")
    upgraded_cli, upgraded_root = install(npm, current, new_files, prefix, env, out / "install-current.log")
    require(upgraded_cli == cli and upgraded_root == root, "npm installed into a different prefix")
    require(not source.exists(), "npm did not replace the old package-local state")
    with hub(upgraded_cli, env, home, out / "upgraded-hub.log", durable) as (url, sign_in_mode):
        after = records(api(url, "/api/state"), before["leadId"])
    # An upgraded install keeps its programs working through the recorded sign-in transition.
    report["upgradedOperatorAuth"] = sign_in_mode
    (out / "after.json").write_text(json.dumps(after, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    added = verify_preserved(before, after)
    verify_preserved(after, records(saved_state(durable), before["leadId"]))
    report.update(leadId=before["leadId"], messageIds=[m["id"] for m in before["messages"]],
                  boardIds=[b["id"] for b in before["board"]], newBoardIdsOnRestart=added, migratedWorkspaceSha256=original)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("previous", "current", "artifacts"):
        parser.add_argument("--" + name, required=True, type=Path)
    args = parser.parse_args()
    out = args.artifacts.resolve()
    out.mkdir(parents=True, exist_ok=True)
    if any(out.iterdir()):
        parser.error("--artifacts must be a new or empty directory")
    report = {"ok": False}
    try:
        with tempfile.TemporaryDirectory(prefix="teharness upgrade ", ignore_cleanup_errors=True) as path:
            qualify(args, Path(path).resolve(), out, report)
        report["ok"] = True
    except Exception as error:
        report["error"] = str(error)
        print(error, file=sys.stderr)
    (out / "result.json").write_text(json.dumps(report, indent=2) + "\n")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())

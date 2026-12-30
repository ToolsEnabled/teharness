"""Exercise the connector registrations emitted by an unpacked TEHarness npm archive."""

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tarfile
import tempfile
import threading


@contextmanager
def session(spec, env, cwd):
    """Use native newline-delimited MCP; keep stdin open between tool requests."""
    proc = subprocess.Popen([spec["command"], *spec["args"]], env=env, cwd=cwd,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    replies = queue.Queue()
    request_id = 0

    def read_lines():
        try:
            for line in proc.stdout:
                replies.put(json.loads(line))
        finally:
            replies.put(None)

    reader = threading.Thread(target=read_lines, daemon=True)
    reader.start()

    def send(method, params, notify=False):
        nonlocal request_id
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            request_id += 1
            message["id"] = request_id
        proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()
        if not notify:
            while True:
                reply = replies.get(timeout=30)
                if reply is None:
                    raise RuntimeError(f"Connector exited while handling {method}")
                if reply.get("id") == request_id:
                    assert "error" not in reply, reply.get("error")
                    return reply["result"]

    try:
        info = send("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                   "clientInfo": {"name": "package-test", "version": "1"}})
        send("notifications/initialized", {}, notify=True)
        catalog = {item["name"] for item in send("tools/list", {})["tools"]}

        def call(name, **arguments):
            return send("tools/call", {"name": name, "arguments": arguments})

        yield info["serverInfo"], catalog, call
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait(timeout=5)
        reader.join(timeout=5)
        proc.stdout.close()


def unpack(archive, root):
    with tarfile.open(archive) as package:
        for member in package:
            path = Path(member.name)
            assert path.parts[0] == "package" and ".." not in path.parts
            assert member.isfile() or member.isdir()
        package.extractall(root, filter="data")
    package = root / "package"
    vendor = package / "server/vendor/connectors"
    manifest = json.loads((vendor / "manifest.json").read_text())
    engine = manifest["toolsengine"]
    assert hashlib.sha256((vendor / engine["archive"]).read_bytes()).hexdigest() == engine["sha256"]
    assert (vendor / manifest["tevault"]["entry"]).is_file()
    vault = vendor / "tevault"
    allowed = {vault / filename for filename in ("LICENSE", "NOTICE", "package.json")}
    allowed.update((vault / "src").rglob("*.js"))
    allowed.update((vault / "bin").glob("*.js"))
    allowed.update((vault / "skills").rglob("SKILL.md"))
    allowed.update([vendor / engine["archive"], vendor / "manifest.json"])
    assert {p for p in vendor.rglob("*") if p.is_file()} == allowed
    return vendor, manifest


def inventory(call):
    response = call("vault_list")
    result = response["structuredContent"]
    assert result["ok"] and result["readable"] and result["code"] == "VAULT_NAMES_READ"
    assert "test-password-marker" not in json.dumps(response)
    return result


def test_package(archive, require_browser):
    with tempfile.TemporaryDirectory(prefix="teharness package ") as tmp:
        root = Path(tmp).resolve()
        vendor, manifest = unpack(archive, root)
        cli = (vendor / manifest["launcher"]).resolve()
        assert cli == root / "package/bin/teharness.mjs"
        home = root / "home"
        workspace = root / "work space"
        home.mkdir()
        (home / "data").mkdir()
        (home / "cache").mkdir()
        workspace.mkdir()
        (workspace / "marker.txt").write_text("packaged workspace")
        (root / "outside.txt").write_text("outside marker")
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC",
                                          "TEHARNESS_BROWSER_EXECUTABLE") if k in os.environ}
        env.update(HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home / "local"),
                   XDG_DATA_HOME=str(home / "data"), XDG_CACHE_HOME=str(home / "cache"),
                   TMPDIR=str(root), TEMP=str(root), TMP=str(root), TEVAULT_GROUPS="use")
        output = subprocess.check_output(["node", cli, "connectors", workspace], cwd=root, env=env, timeout=30)
        specs = json.loads(output)["mcpServers"]
        assert set(specs) == {"toolsengine", "tevault", "telogins"}
        for name, spec in specs.items():
            assert Path(spec["command"]).is_absolute()
            assert spec["args"] == [str(cli), "connector", name] + ([str(workspace)] if name == "toolsengine" else [])
        print("PASS portable manifest, archive digest, package contents and connector registrations")

        with session(specs["tevault"], env, root) as (info, catalog, call):
            assert info["version"] == manifest["tevault"]["packageVersion"]
            assert "vault_list" in catalog and "vault_capture" not in catalog
            empty = inventory(call)
            assert empty["sites"] == [] and empty["cards"] == []
            denied = call("vault_capture", sites=["example.org"])
            assert denied["isError"] and denied["structuredContent"]["code"] == "GROUP_DISABLED"
        print("PASS native vault_list on a fresh home and use-only group enforcement")

        store = home / "data/teaa-vault"
        if os.name == "nt":
            store = home / "local/teaa-vault"
        elif sys.platform == "darwin":
            store = home / "Library/Application Support/teaa-vault"
        assert (store / "vault.key").is_file()
        if os.name == "posix":
            assert store.stat().st_mode & 0o777 == 0o700
            assert (store / "vault.key").stat().st_mode & 0o777 == 0o600
        # Seed a known encrypted test record with the packaged store implementation.
        seed = """
        const { Store, defaultHome } = await import(process.argv[1]);
        new Store(defaultHome()).transact(doc => {
          doc.sites['example.org'] = {accounts: [{account: 'Demo', ref: 'demo',
            login: {username: 'demo-user', password: 'test-password-marker'}}]};
        });
        """
        subprocess.run(["node", "--input-type=module", "-e", seed, (vendor / "tevault/src/store.js").as_uri()],
                       env=env, cwd=root, check=True, timeout=30)
        assert b"test-password-marker" not in (store / "vault.enc").read_bytes()
        with session(specs["tevault"], env, root) as (_, _, call):
            sites = inventory(call)["sites"]
            assert len(sites) == 1 and sites[0]["site"] == "example.org"
            assert sites[0]["accounts"][0]["label"] == "Demo"
        other = root / "second vault"
        with session(specs["tevault"], {**env, "TEVAULT_HOME": str(other)}, root) as (_, _, call):
            assert inventory(call)["sites"] == []
        assert (other / "vault.key").is_file()
        print("PASS opaque inventory, encrypted per-user storage and explicit vault selection")

        with session(specs["toolsengine"], env, root) as (info, catalog, call):
            assert info["version"] == manifest["toolsengine"]["packageVersion"]
            assert {"system_status", "workspace_read_file"} <= catalog
            status = json.loads(call("system_status")["content"][0]["text"])
            assert status["name"] == "ToolsEngine" and status["version"] == info["version"]
            assert Path(status["workspace"]) == workspace and not status["desktopEnabled"]
            read = call("workspace_read_file", path="marker.txt")
            assert json.loads(read["content"][0]["text"])["content"] == "packaged workspace"
            denied = call("workspace_read_file", path="../outside.txt")
            assert denied["isError"] and "outside marker" not in str(denied)
            print("PASS native system_status, workspace read and out-of-workspace refusal")
            if require_browser:
                assert status["browserEnabled"] and status["headless"] and status["browserMode"] == "isolated"
                tabs = call("browser_tabs", action="list")
                assert not tabs.get("isError") and "about:blank" in tabs["content"][0]["text"]
                print("PASS native browser_tabs on a dedicated headless browser")

        # Verify the first-use integrity failure in the disposable installation and a cold cache.
        with (vendor / manifest["toolsengine"]["archive"]).open("ab") as handle:
            handle.write(b"modified")
        cold = root / "new cache"
        result = subprocess.run([specs["toolsengine"]["command"], *specs["toolsengine"]["args"]],
                                env={**env, "XDG_CACHE_HOME": str(cold), "LOCALAPPDATA": str(cold)},
                                cwd=root, input="", capture_output=True, text=True, timeout=30)
        assert result.returncode and "failed its integrity check" in result.stderr
        print("PASS modified ToolsEngine archive refused before first use")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", nargs="?", type=Path, default=None)
    parser.add_argument("--require-browser", action="store_true")
    args = parser.parse_args()
    if args.archive is not None:
        test_package(args.archive, args.require_browser)
    else:
        repo_root = Path(__file__).resolve().parents[1]
        npm_cmd = "npm.cmd" if os.name == "nt" else "npm"
        with tempfile.TemporaryDirectory(prefix="teharness-pack-test-") as pack_dir:
            pack = subprocess.run(
                [npm_cmd, "pack", "--silent", "--pack-destination", pack_dir],
                cwd=repo_root, capture_output=True, text=True, check=True, timeout=120,
            )
            tgz_name = [ln.strip() for ln in pack.stdout.splitlines() if ln.strip()][-1]
            test_package(Path(pack_dir) / tgz_name, args.require_browser)

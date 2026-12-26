"""Print the offline Instance Manager installer as an ASCII Python script.

Build with python3 -ISB build/build_installer.py > instance-manager.txt
Verify with python3 -ISB instance-manager.txt --verify-source
"""
from __future__ import annotations

import ast
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import stat
import sys
import zipfile
import zlib


ROOT = Path(__file__).resolve().parents[1]
# Updating the local installer's list does not implicitly publish new files.
FILES = (
    "bootstrap/install.py",
    "bootstrap/install.sh",
    "catalog/gpus.json",
    "cli/im_bindings.py",
    "cli/im_picker.py",
    "cli/im_prefill.py",
    "cli/preset_catalog.py",
    "cli/te-instance-manager",
    "cli/tegpu_cloud.py",
    "cli/tegpu_guard.py",
    "cli/tegpu_host.py",
    "cli/tegpu_hpcc.py",
    "cli/tegpu_job.py",
    "cli/tegpu_launcher.py",
    "cli/tegpu_managed.py",
    "cli/tegpu_nebius.py",
    "cli/tegpu_picker.py",
    "cli/tegpu_presets.py",
    "cli/tegpu_rent.py",
    "cli/tegpu_terminal.py",
    "cli/tegpu_vast.py",
    "config/business.json",
    "server/tegpu_server.py",
    "server/vendors/__init__.py",
    "server/vendors/colab.py",
    "server/vendors/readiness.py",
    "server/vendors/simulator.py",
)
PROGRAMS = ("bootstrap/install.sh", "cli/im_picker.py", "cli/te-instance-manager")
MAX_BYTES = 4 * 1024**2
PRIVATE = re.compile(
    r"(?:/home/[^/]+/|(?-i:/Users/[^/]+/)|(?i:[A-Z]:\\Users\\)|"
    r"[a-z\d._%+-]+@[a-z\d.-]+\.[a-z]{2,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|"
    r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:ghp_|sk-)[a-z0-9_-]{24,}|"
    r"(?:access_token|refresh_token|api_key|api_token|password|client_secret)"
    r"""["']?\s*[:=]\s*["'][^"'\r\n]+["'])"""
)


def validate_file(name, raw):
    text = raw.decode("utf8")
    if PRIVATE.search(text):
        raise ValueError(f"Unexpected private content in {name}.")
    if name.endswith(".py") or name == "cli/te-instance-manager":
        compile(text, name, "exec", dont_inherit=True)


def validate_source(payload):
    tree = ast.parse(payload["bootstrap/install.py"])
    values = {node.targets[0].id: ast.literal_eval(node.value) for node in tree.body
              if isinstance(node, ast.Assign) and len(node.targets) == 1
              and isinstance(node.targets[0], ast.Name) and node.targets[0].id in ("RUNTIME", "PROGRAMS")}
    if (tuple(sorted(values["RUNTIME"])) != FILES or tuple(sorted(values["PROGRAMS"])) != PROGRAMS):
        raise ValueError("Review changes to the bootstrap runtime list before building an installer.")
    cfg = json.loads(payload["config/business.json"])
    if (not isinstance(cfg, dict) or cfg.get("host") not in ("127.0.0.1", "localhost", "::1")
            or cfg.get("api_token") or cfg.get("state_dir") != "state"
            or set(cfg) - {"host", "port", "vendor", "max_instances", "api_token", "colab_manager",
                           "python", "launch_timeout_s", "pricing_cache_ttl_s", "reconcile_ttl_s",
                           "idle_timeout_min", "state_dir"}):
        raise ValueError("Use public loopback defaults and empty credentials.")
    catalog = json.loads(payload["catalog/gpus.json"])
    if (not isinstance(catalog, dict) or not isinstance(catalog.get("gpus"), list)
            or set(catalog) - {"version", "generated_at", "vendor", "disclosure", "gpus"}):
        raise ValueError("Unexpected GPU catalog fields.")
    for name, raw in payload.items():
        if True:
            validate_file(name, raw)



def bundle(root):
    root = root.resolve()
    payload = {}
    for name in FILES:
        path = root/name
        if (path.resolve() != path or not path.is_file() or path.is_symlink()
                or path.stat().st_size > MAX_BYTES):
            raise ValueError(f"Missing, indirect or oversized package file {name}.")
        payload[name] = path.read_bytes()
    validate_source(payload)
    index = [[name, len(raw), hashlib.sha256(raw).hexdigest()] for name, raw in payload.items()]
    record = json.dumps(index, separators=(",", ":")).encode("ascii") + b"\n" + b"".join(payload.values())
    if len(record) > MAX_BYTES:
        raise ValueError("Installer exceeds the reviewed payload size.")
    return zlib.compress(record, level=9)


INSTALLER = '''#!/usr/bin/env -S python3 -ISB
"""ToolsEnabled Instance Manager and TESolo. Offline per-user installer.

Run python3 -ISB instance-manager.txt to install.
Use --verify-source, --check, --rollback or --env for maintenance.
"""
import sys


def main():
    if sys.version_info < (3, 10) or sys.platform not in ("linux", "darwin"):
        raise SystemExit("Use Python 3.10 or later on Linux or macOS.")
    if not (sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode):
        if sys.argv[0] in ("-", "-c", ""):
            raise SystemExit("Use python3 -ISB - when reading the installer from standard input.")
        # Use only built-in modules before starting the isolated interpreter.
        import posix
        posix.execv(sys.executable, [sys.executable, "-ISB", "--", *sys.argv])

    import base64
    import hashlib
    import json
    import os
    from pathlib import Path
    import shlex
    import subprocess
    import tempfile
    import zlib

    def require(condition):
        if not condition:
            raise ValueError("Installer integrity check failed.")

    def verified():
        # The checksum detects corruption. Verify the entire script against the
        # published download hash separately before trusting its origin.
        compressed = base64.b64decode(DATA, validate=True)
        require(hashlib.sha256(compressed).hexdigest() == SHA256)
        decoder = zlib.decompressobj()
        raw = decoder.decompress(compressed, LIMIT + 1)
        require(decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail and len(raw) <= LIMIT)
        header, separator, body = raw.partition(b"\\n")
        require(separator and len(header) <= 16384)
        entries = json.loads(header)
        require(type(entries) is list and len(entries) == len(FILES))
        result, cursor = {}, 0
        for name, item in zip(FILES, entries):
            # Only fixed paths in this script can be created. No archive
            # extraction, links, permissions or paths supplied by the payload.
            require(type(item) is list and len(item) == 3 and item[0] == name)
            require(name not in result and all(part and part not in (".","..") and
                    "\\\\" not in part and ":" not in part for part in name.split("/")))
            size = item[1]
            require(type(size) is int and 0 <= size <= len(body) - cursor)
            data = body[cursor:cursor+size]
            require(hashlib.sha256(data).hexdigest() == item[2])
            result[name] = data
            cursor += size
        require(cursor == len(body))
        return result

    try:
        package = verified()
    except (ValueError, zlib.error, RecursionError, OverflowError):
        raise SystemExit("Installer integrity check failed. Download a fresh copy.") from None
    os.umask(0o077)
    try:
        with tempfile.TemporaryDirectory(prefix="te-install-") as temp:
            root = Path(temp).resolve()
            for name, content in package.items():
                path = root/name
                path.parent.mkdir(parents=True, exist_ok=True)
                if path.resolve() != path:
                    raise SystemExit("Unsafe installer destination.")
                with path.open("xb") as stream:
                    stream.write(content)
                    os.fchmod(stream.fileno(), 0o700 if name in PROGRAMS else 0o600)
            env = dict(os.environ, TEGPU_SOURCE=str(root), TMPDIR=str(root))
            for key in ("HOME", "TEGPU_DEST", "TEGPU_BINDIR"):
                if env.get(key):
                    env[key] = str(Path(env[key]).expanduser().absolute())
            args = [sys.executable, "-ISB", str(root/"bootstrap/install.py"), *sys.argv[1:]]
            result = subprocess.run(args, env=env, cwd=root, stdin=subprocess.DEVNULL)
            if result.returncode == 0 and not sys.argv[1:]:
                bindir = Path(env.get("TEGPU_BINDIR") or Path.home()/".local/bin")
                target = Path(env.get("TEGPU_DEST") or Path.home()/".local/share/tegpu")/"current/cli/te-instance-manager"
                command = target
                for alias in ("instance-manager", "te-instance-manager"):
                    if (bindir/alias).is_symlink() and os.readlink(bindir/alias) == str(target):
                        command = bindir/alias
                        break
                print("Open Instance Manager with", shlex.quote(str(command)))
            return result.returncode
    except OSError as error:
        raise SystemExit(f"Could not prepare the installer. {error.strerror}.") from None


FILES = @FILES@
PROGRAMS = @PROGRAMS@
LIMIT = @LIMIT@
SHA256 = "@SHA@"
DATA = (
@DATA@
)

if __name__ == "__main__":
    sys.exit(main())
'''


def render(root=ROOT):
    data = bundle(root)
    encoded = base64.b64encode(data).decode("ascii")
    lines = "\n".join(f'    "{encoded[i:i+100]}"' for i in range(0, len(encoded), 100))
    code = (INSTALLER.replace("@FILES@", repr(FILES)).replace("@PROGRAMS@", repr(PROGRAMS))
            .replace("@LIMIT@", str(MAX_BYTES)).replace("@SHA@", hashlib.sha256(data).hexdigest())
            .replace("@DATA@", lines))
    compile(code, "instance-manager.txt", "exec", dont_inherit=True)
    return code


if __name__ == "__main__":
    if sys.version_info < (3, 10):
        sys.exit("Build with Python 3.10 or later.")
    try:
        sys.stdout.buffer.write(render().encode("ascii"))
    except (OSError, KeyError, TypeError, SyntaxError, ValueError, zipfile.BadZipFile) as error:
        sys.exit(f"Cannot build installer. {error}")

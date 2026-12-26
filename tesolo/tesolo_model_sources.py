"""Where the /model list comes from: hub, agents, GPUs, rentals and servers.

Everything is read live and in the background. Nothing is started, no message
is sent to a model and no key leaves this computer. The last known list is kept
so that the window opens at once.
"""
from __future__ import annotations

import base64
from dataclasses import replace
try:
    import fcntl
except ImportError:
    fcntl = None
import gzip
import hashlib
import hmac
import http.client
import io
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

from tesolo_lens_ui import safe
from tesolo_model_list import (LOOPBACK, ORDER, VENDOR_OF, VENDORS, Agent, Seen, address, gpu_slot,
                               same_place)

# Programs that serve a model on this computer by default.
SERVERS = ((11434, "Ollama"), (1234, "LM Studio"), (8080, "llama.cpp"), (8000, "vLLM"))


class Missing(Exception):
    """A source that is not available. The text is for the user."""

    def __init__(self, text, *, passing=False):
        super().__init__(text)
        self.passing = passing    # it is here but gives no answer right now


def _read_private(path, limit=65536):
    """A small file only this user can read. Links are not followed."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as data:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
                or info.st_size > limit):
            raise OSError("not a private file")
        return data.read(limit)


def _json(path, limit=65536):
    try:
        data = json.loads(_read_private(path, limit))
    except (OSError, ValueError, RecursionError):
        return {}
    return data if isinstance(data, dict) else {}


class _Status(ValueError):
    """The server answered, but not with the page."""


def _get(url, path, *, headers=None, timeout=5, limit=2**20):
    """GET from an address on this computer. Redirects are not followed."""
    where = urlsplit(url)
    con = http.client.HTTPConnection(where.hostname, where.port, timeout=timeout)
    try:
        con.request("GET", path, headers={"Accept": "application/json", "Connection": "close", **(headers or {})})
        with con.getresponse() as answer:
            raw = answer.read(limit + 1)
            if answer.status != 200:
                raise _Status(answer.status)
            if len(raw) > limit:
                raise ValueError("too large")
            if answer.headers.get("Content-Encoding") == "gzip":
                with gzip.GzipFile(fileobj=io.BytesIO(raw)) as data:
                    raw = data.read(2**26)
            return json.loads(raw)
    finally:
        con.close()


def _state_root():
    raw = os.environ.get("XDG_STATE_HOME", "")
    return Path(raw) if raw.startswith("/") else Path.home() / ".local/state"


def _hub_folders():
    chosen = os.environ.get("TEHARNESS_STATE_DIR", "")
    root = _state_root()
    return [*([Path(chosen)] if chosen.startswith("/") else []),
            *(root / name for name in ("teharness", "teharness-client"))]


def _hub_records():
    """Hubs that registered themselves on this computer and still run."""
    for path in sorted((_state_root() / "teharness/hubs").glob("*.json")):
        row = _json(path)
        pid, folder = row.get("pid"), row.get("stateDir")
        if type(pid) is int and pid > 1 and isinstance(folder, str) and folder.startswith("/"):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            except OSError:
                pass
            yield row.get("port"), Path(folder)


def hub_addresses():
    """Loopback addresses where a TEHarness hub may answer, the named ones first."""
    named = [os.environ.get(k, "").strip() for k in ("TESOLO_TEHARNESS_URL", "TEHARNESS_HUB_URL", "TEHARNESS_URL")]
    if named[0].lower() == "off":
        return []
    ports = [port for port, _ in _hub_records()]
    ports += [_json(folder / "remote-hub.json").get("localPort") for folder in _hub_folders()]
    found = []
    for url in [*named, *(f"http://127.0.0.1:{p}" for p in (*ports, 45280, 45281) if type(p) is int)]:
        where = address(url)
        if where and where[0] in LOOPBACK and url.startswith("http://"):
            host = f"[{where[0]}]" if ":" in where[0] else where[0]
            found.append(f"http://{host}:{where[1]}")
    return list(dict.fromkeys(found))


def _hub_token(fingerprint):
    """The saved sign-in this hub issued. It is matched by fingerprint and never shown."""
    tokens = [os.environ.get("TEHARNESS_OPERATOR_TOKEN", "").strip()]
    for folder in _hub_folders():
        hubs = _json(folder / "hub-credentials.json").get("hubs")
        tokens += [row.get("token") for row in (hubs.values() if isinstance(hubs, dict) else ())
                   if isinstance(row, dict)]
    for folder in (*_hub_folders(), *(folder for _, folder in _hub_records())):
        try:
            tokens.append(_read_private(folder / "operator-token", 256).decode("ascii").strip())
        except (OSError, ValueError):
            continue
    for token in tokens:
        if isinstance(token, str) and re.fullmatch(r"thop_[A-Za-z0-9_-]{43}", token):
            if hashlib.sha256(b"teharness-operator:" + token.encode()).hexdigest()[:16] == fingerprint:
                return token
    return ""


def _hub_sign_in(url, auth):
    """Send the token only to a server that has shown it holds the same one."""
    token = _hub_token(auth.get("fingerprint"))
    if not token:
        if auth.get("mode") == "required":
            raise Missing("TEHarness needs a sign-in on this computer")
        return {}
    nonce = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
    answer = _get(url, "/health/operator-proof?nonce=" + nonce, timeout=15)
    proof = str((answer if isinstance(answer, dict) else {}).get("proof"))
    wanted = hmac.new(token.encode(), b"teharness-operator-proof:v1:" + nonce.encode(), "sha256").hexdigest()
    if not hmac.compare_digest(proof.encode(), wanted.encode()):
        raise Missing("TEHarness could not be confirmed")
    return {"Authorization": "Bearer " + token}


def _texts(row, *names):
    return {k: safe(row[k])[:200] for k in names if isinstance(row.get(k), str)}


def hub_list(state):
    """Only the parts of the hub's state that make up its model list."""
    def rows(value):
        return [r for r in value if isinstance(r, dict)] if isinstance(value, list) else []

    def levels(row):
        value = row.get("efforts")
        return {"efforts": [e for e in value if isinstance(e, str)]} if isinstance(value, list) else {}

    providers = {}
    for key, value in (state.get("providers") or {}).items():
        if isinstance(value, dict) and isinstance(key, str):
            providers[key] = dict(_texts(value, "name", "short"), models=[
                dict(_texts(m, "id", "label", "short", "defaultEffort"), **levels(m),
                     **({} if isinstance(m.get("label"), str) else {"label": safe(m["id"])}))
                for m in rows(value.get("models")) if isinstance(m.get("id"), str)])
    te = state.get("te") if isinstance(state.get("te"), dict) else {}
    custom = []
    for value in rows(state.get("customProviders")):
        row = _texts(value, "id", "kind", "label", "preset", "protocol", "baseUrl", "model", "command")
        row.update({k: value[k] for k in ("enabled", "hasApiKey") if isinstance(value.get(k), bool)})
        if row.get("baseUrl") and address(row["baseUrl"]) is None:
            row.pop("baseUrl")
        custom.append(row)
    out = dict(providers=providers, customProviders=custom,
               providerPriority=[v for v in state.get("providerPriority") or () if isinstance(v, str)],
               te=dict(_texts(te, "label"), choices=[dict(_texts(c, "id", "label"), **levels(c))
                                                     for c in rows(te.get("choices"))]))
    from tesolo_logins import _sanitize_telogins_state
    telogins = _sanitize_telogins_state(state.get("telogins"))
    if telogins:
        out["telogins"] = telogins
    return out


def read_hub():
    """The model list of a TEHarness hub on this computer."""
    addresses, problem = hub_addresses(), Missing("TEHarness hub not found")
    if not addresses:
        raise Missing("")                    # switched off by its owner
    for url in addresses:
        try:
            health = _get(url, "/health", timeout=15)
            if not isinstance(health, dict) or health.get("service") != "teharness":
                continue
            auth = health.get("operatorAuth")
            headers = _hub_sign_in(url, auth) if isinstance(auth, dict) else {}
            state = _get(url, "/api/state", headers={**headers, "Accept-Encoding": "gzip"},
                         timeout=30, limit=2**25)
            return hub_list(state if isinstance(state, dict) else {})
        except Missing as exc:
            if "could not be confirmed" not in str(problem):
                problem = exc
        except ConnectionRefusedError:
            continue
        except (OSError, ValueError, http.client.HTTPException, RecursionError, EOFError):
            if "could not be confirmed" not in str(problem):
                problem = Missing("TEHarness hub does not answer", passing=True)
    raise problem


def agent_here(name, account=None):
    """Installed and signed in, from local files only. Nothing is started."""
    from tesolo_logins import executable, logins, telogins_candidates
    choices = logins(name)
    if account in (None, "auto", "telogins"):
        candidates = telogins_candidates(name)
        login = candidates[0] if candidates else choices["cli"]
        found = any(item.has_file() for item in candidates) if candidates else login.has_file()
    else:
        login = choices.get(account) or choices["cli"]
        found = login.has_file()
    # The Gemini programs may keep their sign-in in the system keyring instead of a file.
    sign_in = "found" if found else "unsure" if login.command in ("agy", "gemini") else "missing"
    return Agent(login.command, bool(executable(login.command)), sign_in)


def read_agent(name, account, workspace):
    """Ask one agent for its menu. No message is sent to a model."""
    from types import SimpleNamespace
    from tesolo_models import ModelQuery
    from tesolo_providers import Provider
    provider = Provider.from_args(SimpleNamespace(provider=name, account=account, workspace=workspace,
                                                  model=None, effort=None, timeout=0))
    return ModelQuery(provider)


def manager_program():
    from tesolo_instance import _standalone_helper
    return _standalone_helper()


def read_gpus(home=None):
    """Running GPUs, from Instance Manager's read-only status."""
    helper = manager_program()
    with tempfile.TemporaryDirectory(prefix="tesolo-models-") as folder:
        result = Path(folder) / "result.json"
        argv = [sys.executable, "-B", str(helper), *(["--tesolo-home", str(home)] if home else []),
                "--action", "join-status", "--result-file", str(result)]
        try:
            subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=45, start_new_session=True)
            data = json.loads(result.read_bytes())
        except (OSError, ValueError, subprocess.SubprocessError, RecursionError):
            raise Missing("Instance Manager does not answer") from None
    if not isinstance(data, dict) or data.get("ok") is False:
        raise Missing("Instance Manager does not answer")
    return gpu_rows(data)


def gpu_rows(data):
    slots = data.get("slots") if isinstance(data.get("slots"), dict) else {}
    rows = []
    for number, info in (("0", data.get("desktop")), *slots.items()):
        if not isinstance(info, dict) or not re.fullmatch("[0-8]", str(number)):
            continue
        used = info.get("bound_window_count")
        if type(used) is not int:
            used = len(info.get("bound_windows") or ())
        places, free = info.get("instance_slots"), info.get("free_instance_slots")
        if type(places) is int and type(free) is int:
            used = max(used, places - free)
        rows.append(dict(slot=int(number), active=bool(info.get("active")), healthy=bool(info.get("healthy")),
                         starting=bool(info.get("launch_active") or info.get("allocated_only")),
                         model=safe(info.get("model") or info.get("model_family") or "")[:120],
                         used=used, places=places if type(places) is int and places > 0 else None))
    return tuple(rows)


def _ask_server(url, headers=None, timeout=.8):
    """(answers, wants a key, model IDs) of a private server on this computer. None when it is too slow to tell."""
    where = address(url)
    host = "127.0.0.1" if where[0] == "0.0.0.0" else where[0]
    base = f"http://[{host}]:{where[1]}" if ":" in host else f"http://{host}:{where[1]}"
    try:
        data = _get(base, where[2] + "/models", headers=headers, timeout=timeout)
        return True, False, [r["id"] for r in data["data"] if isinstance(r, dict) and isinstance(r.get("id"), str)]
    except _Status as exc:
        return True, exc.args[0] in (401, 403), []
    except TimeoutError:
        return None, False, []
    except (OSError, http.client.HTTPException):
        return False, False, []
    except (ValueError, KeyError, TypeError, RecursionError):
        return True, False, []


def answers(url):
    """False when nothing serves this address on this computer. Other addresses are tried by the next message."""
    where = address(url)
    here = where and str(url).startswith("http://") and where[0] in (*LOOPBACK, "0.0.0.0")
    return not here or _ask_server(url)[0] is not False


def _rental_folder():
    return Path.home() / ".local/state/tegpu/managed"


class RentalHold:
    """This window's share in a rented GPU, which ends after its last holder has left."""

    def __init__(self, name):
        folder = _rental_folder() / "holders" / name
        for path in (folder.parent, folder):
            path.mkdir(mode=0o700, exist_ok=True)
            info = path.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ValueError("The folder of the rented GPU is not private.")
        self.path = folder / f"solo-{secrets.token_hex(8)}.lock"
        self.file = os.fdopen(os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "r+b")
        if fcntl is not None: fcntl.flock(self.file, fcntl.LOCK_EX)
        if all(row["id"] != name for row in rentals()):
            self.close()
            raise ValueError("This rented GPU has ended.")

    @classmethod
    def handed_over(cls, fd):
        """The same share in the program that /hotload has started in this window."""
        share = cls.__new__(cls)
        os.set_inheritable(fd, False)
        share.path, share.file = Path(os.readlink(f"/proc/self/fd/{fd}")), os.fdopen(fd, "r+b")
        return share

    def close(self):
        self.path.unlink(missing_ok=True)
        self.file.close()


def rentals():
    """Rented GPUs whose private connection is open on this computer."""
    for path in sorted(_rental_folder().glob("tegpu-*.json")):
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
            with os.fdopen(fd, "rb") as data:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    continue
                try:
                    if fcntl is not None: fcntl.flock(data, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    continue                 # nobody holds this connection open
                except BlockingIOError:
                    row = json.loads(data.read(4096))
        except (OSError, ValueError, RecursionError):
            continue
        if (isinstance(row, dict) and row.get("id") == path.stem and address(row.get("endpoint_url"))
                and isinstance(row.get("model"), str) and row.get("expires", 0) > time.time()):
            yield dict(kind="rental", id=path.stem, label="Rented " + safe(row.get("gpu_id") or "GPU")[:40],
                       url=row["endpoint_url"], model=safe(row["model"]), tools=row.get("tools") is not False,
                       settings={k: row[k] for k in ("slots", "instance_slots", "context", "output_limit",
                                                     "timeout", "idle_timeout") if type(row.get(k)) is int})


def read_places(hub=None):
    """Model addresses of this computer: providers.json, rentals and running servers.

    TEHarness lists a local server once it was added there. With a hub TESolo does the same.
    """
    from tesolo_instance import DirectEndpoint, load_custom_providers
    found = []
    for entry in load_custom_providers():
        row = dict(id=entry["id"], label=entry["label"], url=entry["base_url"], model=entry["model"],
                   needs_key=bool(entry["api_key_env"]), has_key=entry["has_key"], entry=entry)
        if entry["model"] and address(row["url"]) or row["url"].startswith("unix://"):
            found.append(row)
    for entry in (hub or {}).get("customProviders") or ():
        url = entry.get("baseUrl")
        if url and entry.get("model") and not any(p["id"] == entry.get("id") for p in found):
            found.append(dict(id=entry.get("id"), label=entry.get("label") or "", url=url, model=entry["model"],
                              has_key=False, hub=True))
    for row in found:
        url = row["url"]
        if url.startswith("http://") and gpu_slot(url) is None and address(url)[0] in (*LOOPBACK, "0.0.0.0"):
            try:
                headers = DirectEndpoint.parse(url, row["model"], provider_id=row["id"] or "").auth_headers()
            except (ValueError, TypeError):
                headers = {}
            row["up"], row["denied"], _ = _ask_server(url, headers)
            row["has_key"] = row["has_key"] or bool(headers) and not row["denied"]
    found += rentals()
    for port, label in () if hub else SERVERS:
        url = f"http://127.0.0.1:{port}/v1"
        for model in _ask_server(url)[2][:40]:
            found.append(dict(id=f"{label} {model}", label=label, url=url, model=safe(model), up=True))
    return tuple(found)


class Catalog:
    """What each source last told. Reading happens in the background."""

    def __init__(self, folder=None, *, changed=None):
        self.path = Path(folder) / "model-list.json" if folder else None
        self.changed = changed or (lambda: None)
        self.lock = threading.Lock()
        self.hub, self.hub_at = None, 0.0
        self.agents, self.agents_at = {}, {}
        self.states, self.states_at = {}, 0.0
        self.gpus, self.gpus_at = None, 0.0
        self.places = ()
        self.started_on = None               # the endpoint this window was opened with
        self.jobs, self.reading, self.missing = set(), [], {}
        self.query = None
        self.loaded = self.closed = False

    # -- last known list ---------------------------------------------------
    def load(self):
        if self.loaded:
            return
        self.loaded = True
        data = _json(self.path, 2**20) if self.path else {}
        if data.get("version") != 1:
            return
        from tesolo_models import Model
        try:
            hub = hub_list(data["hub"]) if isinstance(data.get("hub"), dict) else None
            agents = {name: tuple(Model(r[0], tuple(r[1]), bool(r[2]), str(r[3]), str(r[4])) for r in rows)
                      for name, rows in (data.get("agents") or {}).items() if name in VENDOR_OF}
        except (TypeError, ValueError, KeyError, IndexError, AttributeError):
            return
        with self.lock:
            self.hub, self.agents = hub, agents

    def save(self):
        if not self.path:
            return
        with self.lock:
            data = dict(version=1, hub=self.hub, agents={
                name: [[r.name, list(r.efforts), r.default, r.default_effort, r.alias] for r in rows]
                for name, rows in self.agents.items()})
        name = None
        try:
            self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile("w", dir=self.path.parent, prefix=".model-list-", delete=False) as out:
                name = out.name
                json.dump(data, out)
            os.replace(name, self.path)
        except OSError:
            if name:
                Path(name).unlink(missing_ok=True)

    # -- reading -----------------------------------------------------------
    def seen(self, here):
        """A snapshot for the window."""
        now = time.monotonic()
        if not self.states or now - self.states_at > 5:
            self.states, self.states_at = self._look(here), now
        with self.lock:
            hub, agents, gpus = self.hub, dict(self.agents), self.gpus
            places, reading, missing = self.places, tuple(self.reading), tuple(filter(None, self.missing.values()))
            start = self.started_on
        if start and not any(start["model"] == p.get("model") and (
                same_place(start["url"], p.get("url")) or start["url"] == p.get("url")) for p in places):
            places = (start, *places)
        return Seen(hub, {name: replace(state, rows=agents.get(name)) for name, state in self.states.items()},
                    manager_program().is_file(), gpus, places, reading, missing)

    def _look(self, here):
        """Which agents are installed and signed in. Only file names are checked."""
        states = {}
        for name, vendor in VENDOR_OF.items():
            try:
                states[name] = agent_here(name, here.account if vendor == here.vendor else None)
            except (OSError, ValueError, KeyError):
                states[name] = Agent()
        return states

    def refresh(self, here, workspace, *, force=False, home=None):
        """Start whatever is not being read already."""
        self.load()
        if force:
            self.states = {}
        if force or not self.hub_at or time.monotonic() - self.hub_at > 20:
            self._start("lists", "TEHarness", self._read_lists, here, workspace, force)
        self.refresh_gpus(home)

    def refresh_gpus(self, home=None):
        if manager_program().is_file():
            self._start("gpus", "GPUs", self._read_gpus, home)

    def _start(self, job, name, work, *args):
        with self.lock:
            if job in self.jobs or self.closed:
                return
            self.jobs.add(job)
            self.reading.append(name)
        def run():
            try:
                work(*args)
            finally:
                with self.lock:
                    self.jobs.discard(job)
                self._read(name)
        threading.Thread(target=run, daemon=True).start()

    def _read(self, name, problem=""):
        """This source is done, or it is missing."""
        with self.lock:
            if name in self.reading:
                self.reading.remove(name)
            self.missing[name] = problem or self.missing.get(name, "")
        self.changed()

    def _read_gpus(self, home):
        try:
            rows, problem = read_gpus(home), ""
        except Missing as exc:
            rows, problem = None, str(exc)
        with self.lock:
            self.gpus, self.gpus_at, self.missing["GPUs"] = rows, time.monotonic(), problem

    def _read_lists(self, here, workspace, force):
        problem = ""
        try:
            hub = read_hub()
        except Missing as exc:
            # A hub that is only slow keeps its last known list.
            hub, problem = self.hub if exc.passing else None, str(exc)
            if problem:
                problem += " · last known list" if hub else " · list from this computer"
        asked = self._to_ask(hub, here, force)
        with self.lock:
            self.hub, self.hub_at, self.missing["TEHarness"] = hub, time.monotonic(), problem
            self.reading += [vendor for vendor, _, _ in asked]
        self._read("TEHarness")
        try:
            places = read_places(hub)
            with self.lock:
                self.places = places
            self.changed()
            for vendor, name, account in asked:
                if self.closed:
                    return
                self._read_agent(name, account, workspace)
                self._read(vendor)
        finally:
            for vendor, _, _ in asked:
                self._read(vendor)
        self.save()

    def _to_ask(self, hub, here, force):
        """(vendor, agent, account) of the agents that have to name their models themselves."""
        known, asked = (hub or {}).get("providers") or {}, []
        for vendor in sorted(ORDER, key=lambda v: v != here.vendor):
            name, own = VENDORS[vendor][0], vendor == here.vendor
            if known.get(vendor, {}).get("models") and not (own and not here.model):
                continue
            if not force and time.monotonic() - self.agents_at.get(name, -1e9) < 600:
                continue
            account = here.account if own else None
            try:
                state = agent_here(name, account)
            except (OSError, ValueError, KeyError):
                continue
            if state.installed and state.sign_in != "missing":
                asked.append((vendor, name, account))
        return asked

    def _read_agent(self, name, account, workspace):
        from tesolo_logins import telogins_candidates
        tl = (self.hub or {}).get("telogins")
        accounts = [account] if account not in (None, "auto", "telogins") else [
            item.account for item in telogins_candidates(name, hub_telogins=tl)
        ] or [None]
        for acct in accounts:
            if self.closed:
                return
            try:
                self.query = read_agent(name, acct, workspace)
                rows = self.query.read()
                if rows:
                    self.learned(name, rows)
                    return
            except (OSError, ValueError):
                continue
            finally:
                self.query = None

    def learned(self, name, rows):
        """Keep a model menu that an agent has just given."""
        if rows:
            with self.lock:
                self.agents[name] = tuple(rows)
                self.agents_at[name] = time.monotonic()

    def close(self):
        self.closed = True
        query = self.query
        if query is not None:
            query.stop()

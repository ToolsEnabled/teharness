"""Native chat ownership of one Instance Manager window and standalone model endpoints."""
from __future__ import annotations

from dataclasses import dataclass, field
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit


_MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:+@-]*|[A-Za-z0-9][A-Za-z0-9._:/+-]*")
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$|^[0-9A-Fa-f:]{2,45}$")
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
SLOT_PORTS = (18100, 18110, 18111, 18112, 18113, 18114, 18115, 18116, 18117)
VALID_SLOTS = tuple(str(i) for i in range(len(SLOT_PORTS)))


def _standalone_helper():
    """Resolve the standalone TESolo instance manager."""
    custom = os.environ.get("TESOLO_INSTANCE_MANAGER", "").strip()
    if custom:
        candidate = Path(custom).expanduser()
        if candidate.is_absolute():
            return candidate
    return Path.home() / ".local/share/tesolo/bin/tesolo-instance-manager"



class _UnixHTTPConnection(http.client.HTTPConnection):
    """Minimal stdlib HTTP/1.1 connection over a local AF_UNIX stream socket."""

    def __init__(self, socket_path, timeout=180):
        super().__init__("localhost", timeout=timeout)
        self._socket_path = str(socket_path)

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        if self.timeout is not None:
            sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock


class TransientRecordError(ValueError):
    """Temporary read/JSON race while reading a live window binding file."""


def _atomic_write_json(path: Path, data: dict) -> None:
    parent = path.parent
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp_name = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=parent, prefix=f".{path.name}.", suffix=".tmp", delete=False
        ) as fp:
            tmp_name = fp.name
            json.dump(data, fp)
            fp.flush()
            os.fsync(fp.fileno())
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, path)
        tmp_name = None
    finally:
        if tmp_name:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def _try_adopt_window_record(token: str, home: Path, env) -> dict | None:
    """Atomically adopt a popped-out window lease when window_pid is 0/None and adopt_token matches."""
    win_dir = home / "window-instances"
    win_path = win_dir / f"win-{token}.json"
    try:
        if not win_path.is_file() or win_path.is_symlink():
            return None
        with os.fdopen(os.open(win_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)), "rb") as fp:
            rec = json.loads(fp.read(1024 * 1024))
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(rec, dict):
        return None
    if rec.get("window_pid") not in (0, None):
        return None
    if rec.get("slot_released") or rec.get("release_requested"):
        return None
    if rec.get("window_token") not in (None, "", token):
        return None
    env_adopt = env.get("TESOLO_ADOPT_TOKEN", "")
    if rec.get("adopt_token") != token and env_adopt != token:
        return None
    pid = os.getpid()
    updated = dict(rec)
    updated["window_pid"] = pid
    updated["window_token"] = token
    updated.pop("adopt_token", None)
    try:
        _atomic_write_json(win_path, updated)
    except OSError:
        return None
    # Also stamp <sid>.json in window-instances/ if present.
    cand_sids = []
    for raw_sid in (rec.get("session_id"), rec.get("sid"), env.get("TESOLO_RESUME_SID")):
        if isinstance(raw_sid, str) and re.fullmatch(r"[A-Za-z0-9._-]{1,80}", raw_sid):
            cand_sids.append(raw_sid)
    if "--resume" in sys.argv:
        idx = sys.argv.index("--resume")
        if idx + 1 < len(sys.argv) and re.fullmatch(r"[A-Za-z0-9._-]{1,80}", sys.argv[idx + 1]):
            cand_sids.append(sys.argv[idx + 1])
    for sid in dict.fromkeys(cand_sids):
        sid_path = win_dir / f"{sid}.json"
        try:
            if sid_path.is_file() and not sid_path.is_symlink() and sid_path.resolve() != win_path.resolve():
                sid_rec = json.loads(sid_path.read_text(encoding="utf-8"))
                if isinstance(sid_rec, dict):
                    sid_rec["window_pid"] = pid
                    sid_rec.pop("adopt_token", None)
                    _atomic_write_json(sid_path, sid_rec)
        except (OSError, ValueError):
            pass
    return updated


@dataclass(unsafe_hash=True)
class Window:
    slot: int
    port: int
    token: str
    home: Path
    target: str
    origin: str
    model: str
    allocation: str
    output: int | None
    skip_stop_on_release: bool = field(default=False, repr=False, compare=False, hash=False)

    @classmethod
    def current(cls):
        env = os.environ
        pid = str(os.getpid())
        tesolo_pid = env.get("TESOLO_WINDOW_PID")
        legacy_pid = None
        token = env.get("TESOLO_WINDOW_TOKEN") or env.get("TESOLO_WINDOW_TOKEN", "")
        home_raw = env.get("TESOLO_HOME") or env.get("TESOLO_HOME")
        adopted = None
        pid_mismatch = tesolo_pid != pid or (legacy_pid is not None and legacy_pid != pid)
        adopt_requested = bool(token) and env.get("TESOLO_ADOPT_TOKEN", "") == token
        if pid_mismatch or adopt_requested:
            if re.fullmatch(r"[A-Za-z0-9._-]{1,80}", token) and home_raw:
                adopted = _try_adopt_window_record(token, Path(home_raw).expanduser(), env)
            if adopted is None:
                if pid_mismatch:
                    return None
        if adopted is not None:
            os.environ["TESOLO_WINDOW_PID"] = pid
            if legacy_pid is not None:
                os.environ["TESOLO_WINDOW_PID"] = pid
            os.environ.setdefault("TE_WINDOW_TAG", token)
            if adopted.get("slot") is not None and env.get("TESOLO_INSTANCE_SLOT") is None and env.get("TESOLO_INSTANCE_SLOT") is None:
                os.environ["TESOLO_INSTANCE_SLOT"] = str(adopted["slot"])
            raw_slot_val = int(os.environ.get("TESOLO_INSTANCE_SLOT") or os.environ.get("TESOLO_INSTANCE_SLOT") or adopted.get("slot") or 0)
            if 0 <= raw_slot_val < len(SLOT_PORTS):
                ep_default = f"http://127.0.0.1:{SLOT_PORTS[raw_slot_val]}/v1"
                if not (env.get("TESOLO_INSTANCE_ENDPOINT") or env.get("TESOLO_INSTANCE_ENDPOINT")):
                    os.environ["TESOLO_INSTANCE_ENDPOINT"] = ep_default
            if not (env.get("TESOLO_INSTANCE_TARGET") or env.get("TESOLO_INSTANCE_TARGET")):
                os.environ["TESOLO_INSTANCE_TARGET"] = str(adopted.get("target") or ("desktop" if raw_slot_val == 0 else "colab"))
            if not (env.get("TESOLO_INSTANCE_ORIGIN") or env.get("TESOLO_INSTANCE_ORIGIN")) and adopted.get("origin"):
                os.environ["TESOLO_INSTANCE_ORIGIN"] = str(adopted["origin"])
            if not (env.get("TESOLO_INSTANCE_MODEL") or env.get("TESOLO_INSTANCE_MODEL")):
                mod_val = adopted.get("model_id") or adopted.get("model")
                if mod_val:
                    os.environ["TESOLO_INSTANCE_MODEL"] = str(mod_val)
            if not env.get("TESOLO_ALLOCATION_ID") and adopted.get("allocation_id"):
                os.environ["TESOLO_ALLOCATION_ID"] = str(adopted["allocation_id"])
            if not (env.get("TESOLO_INSTANCE_OUTPUT_LIMIT") or env.get("TESOLO_INSTANCE_OUTPUT_LIMIT")) and adopted.get("output_limit"):
                os.environ["TESOLO_INSTANCE_OUTPUT_LIMIT"] = str(adopted["output_limit"])
            env = os.environ
        raw = env.get("TESOLO_INSTANCE_SLOT") if env.get("TESOLO_INSTANCE_SLOT") is not None else env.get("TESOLO_INSTANCE_SLOT")
        tag = env.get("TE_WINDOW_TAG") or token
        if (raw not in VALID_SLOTS or not re.fullmatch(r"[A-Za-z0-9._-]{1,80}", token)
                or token != tag or not home_raw):
            raise ValueError("Incomplete Instance Manager binding. Check instance-manager status.")
        slot = int(raw)
        port = SLOT_PORTS[slot]
        output = env.get("TESOLO_INSTANCE_OUTPUT_LIMIT") or env.get("TESOLO_INSTANCE_OUTPUT_LIMIT", "")
        return cls(slot, port, token, Path(home_raw).expanduser(),
                   env.get("TESOLO_INSTANCE_TARGET") or env.get("TESOLO_INSTANCE_TARGET", ""),
                   env.get("TESOLO_INSTANCE_ORIGIN") or env.get("TESOLO_INSTANCE_ORIGIN", ""),
                   env.get("TESOLO_INSTANCE_MODEL") or env.get("TESOLO_INSTANCE_MODEL", ""),
                   env.get("TESOLO_ALLOCATION_ID", ""),
                   int(output) if output.isdigit() and int(output) > 0 else None)

    def bind(self, args):
        if args.provider or args.endpoint or (args.port is not None and args.port != self.port):
            raise ValueError("This window belongs to an active GPU. Open another instance-manager for a different source.")
        if not self.target or (self.target == "desktop") != (self.slot == 0):
            raise ValueError("The GPU target and slot disagree. No connection was made.")
        ep = (os.environ.get("TESOLO_INSTANCE_ENDPOINT") or os.environ.get("TESOLO_INSTANCE_ENDPOINT", "")).rstrip("/")
        if ep not in (f"http://127.0.0.1:{self.port}/v1", f"http://localhost:{self.port}/v1"):
            raise ValueError("The selected GPU and its local endpoint disagree. Rejoin the slot.")
        args.port = self.port
        if not args.model and self.model:
            args.model = self.model
        args.window = self

    @property
    def helper(self):
        return _standalone_helper()

    def record(self, *, retries=3, delays=(0.03, 0.05, 0.07)):
        """Read the manager's current settings, retrying short concurrent write races."""
        path=self.home/"window-instances"/("win-"+self.token+".json")
        attempts=max(0,int(retries))
        for attempt in range(attempts+1):
            try:
                with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW),"rb") as data:
                    rec=json.loads(data.read(1024*1024))
            except (OSError,ValueError,RecursionError):
                if attempt<attempts:
                    time.sleep(delays[min(attempt,len(delays)-1)])
                    continue
                raise TransientRecordError("This GPU binding could not be read cleanly.")
            if (isinstance(rec,dict) and str(rec.get("window_pid"))==str(os.getpid())
                    and rec.get("window_token")==self.token and str(rec.get("slot"))==str(self.slot)
                    and rec.get("target")==self.target and not rec.get("slot_released")
                    and not rec.get("release_requested") and not rec.get("launching_slot")
                    and (not self.allocation or self.allocation==rec.get("allocation_id"))):
                return rec
            raise ValueError("This GPU binding changed. Rejoin the instance before sending a message.")

    def release_reason(self):
        """Return the manager's user-facing release reason when this window was released."""
        path=self.home/"window-instances"/("win-"+self.token+".json")
        try:
            with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW),"rb") as data:
                rec=json.loads(data.read(1024*1024))
        except (OSError,ValueError,RecursionError):
            return ""
        if not isinstance(rec,dict) or not (rec.get("slot_released") or rec.get("release_requested")):
            return ""
        raw=rec.get("released_reason")
        if not isinstance(raw,str):
            return ""
        clean=" ".join("".join(ch for ch in raw if ch.isprintable()).split())
        return clean[:160]

    @classmethod
    def from_record(cls, previous, record):
        """Build a verified Window binding from an Instance Manager result record."""
        if not isinstance(record,dict):
            raise ValueError("Instance Manager returned an invalid GPU binding.")
        raw_slot=str(record.get("slot") if record.get("slot") is not None else "").strip()
        if raw_slot not in VALID_SLOTS:
            raise ValueError("Instance Manager returned an invalid GPU slot.")
        slot=int(raw_slot)
        port=SLOT_PORTS[slot]
        target=str(record.get("target") or ("desktop" if slot==0 else "")).strip().lower()
        if not target or (target=="desktop")!=(slot==0):
            raise ValueError("Instance Manager returned a mismatched GPU target and slot.")
        origin=str(record.get("origin") or ("desktop" if slot==0 else "surface-direct")).strip()
        model=str(record.get("model_id") or record.get("model") or previous.model or "").strip()
        allocation=str(record.get("allocation_id") or "").strip()
        raw_out=record.get("output_limit")
        output=int(raw_out) if type(raw_out) is int and raw_out>0 else None
        return cls(slot,port,previous.token,previous.home,target,origin,model,allocation,output)

    def rebind(self, action, flags=(), *, session_id=""):
        """Explicitly invoke Instance Manager for this window token/PID (never automatic)."""
        # A window that never had a GPU has no folder yet. The manager names it in its result.
        home=["--tesolo-home",str(self.home)] if self.home else []
        argv=[sys.executable,"-B",str(self.helper),*home,"--action",action]
        if session_id:
            argv.extend(["--session-id",str(session_id)])
        argv.extend(str(f) for f in flags)
        pid=str(os.getpid())
        env=dict(os.environ,TESOLO_WINDOW_PID=pid,TESOLO_WINDOW_TOKEN=self.token,TE_WINDOW_TAG=self.token)
        if self.home:env["TESOLO_HOME"]=str(self.home)
        return PresetJob(argv,action in ("popup","join-popup"),env=env,action=action)

    def configure(self, action, flags):
        rec=self.record()
        argv=[sys.executable, "-B", str(self.helper), "--tesolo-home",str(self.home),
              "--action",action,"--target",self.target,"--slot",str(self.slot)]
        if self.origin:
            argv.extend(["--fallback-origin",self.origin])
        if rec.get("session_id"):
            argv.extend(["--session-id",str(rec["session_id"])])
        return PresetJob([*argv,*flags],action=="model-presets")

    def release(self):
        skip_stop = bool(self.skip_stop_on_release)
        win_file = self.home / "window-instances" / ("win-" + self.token + ".json")
        if not skip_stop:
            try:
                if win_file.is_file() and not win_file.is_symlink():
                    with os.fdopen(os.open(win_file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)), "rb") as fp:
                        rec = json.loads(fp.read(1024 * 1024))
                    if isinstance(rec, dict) and rec.get("skip_stop_on_release") is True:
                        skip_stop = True
                        self.skip_stop_on_release = True
            except (OSError, ValueError, RecursionError):
                pass
        if skip_stop:
            try:
                win_file.unlink(missing_ok=True)
            except OSError:
                pass
            return True
        # The shared manager compares PID, window token, allocation and the
        # remaining owners under its lock. A terminal hangup must not kill it.
        now = time.time_ns()
        argv = [sys.executable, "-B", str(self.helper), "--tesolo-home", str(self.home),
                "--action", "release-window-pid", "--pid", str(os.getpid()),
                "--window-token", self.token, "--before-binding-ns", str(now),
                "--fallback-slot", str(self.slot), "--json"]
        if self.origin:
            argv.extend(["--fallback-origin", self.origin])
        signals={sig:signal.signal(sig,signal.SIG_IGN) for sig in tuple(s for s in (getattr(signal,"SIGHUP",None),signal.SIGTERM,signal.SIGINT) if s is not None)}
        try:
            try:
                log=self.home/"window-teardown.log"
                fd=os.open(log,os.O_WRONLY|os.O_APPEND|os.O_CREAT|getattr(os,"O_NOFOLLOW",0)|getattr(os,"O_NONBLOCK",0),0o600)
            except OSError:
                fd=None
            try:
                # Do not retry a release when logging or waiting fails. A slow
                # verified stop can finish independently after a terminal loss.
                task=subprocess.Popen(argv,stdin=subprocess.DEVNULL,
                    stdout=fd if fd is not None else subprocess.DEVNULL,
                    stderr=subprocess.STDOUT,start_new_session=True)
            finally:
                if fd is not None:
                    os.close(fd)
            return task.wait(timeout=50)==0
        except (OSError,subprocess.TimeoutExpired):
            return False
        finally:
            for sig,old in signals.items():
                signal.signal(sig,old)


class PresetJob:
    """One editor per window. The manager alone commits settings and owns the slot."""
    def __init__(self,argv,interactive,*,env=None,action=""):
        self.interactive=interactive
        self.action=action
        self._tty=None
        self.directory=tempfile.TemporaryDirectory(prefix="tesolo-settings-")
        self.path=Path(self.directory.name)/"result.json"
        stream=None if interactive else subprocess.DEVNULL
        try:
            if interactive:
                self._give_terminal()
            self.process=subprocess.Popen([*argv,"--result-file",str(self.path)],
                                          env=env,stdin=stream,stdout=stream,stderr=stream)
        except BaseException:
            self._release_tty()
            self.directory.cleanup()
            raise

    def _give_terminal(self):
        if os.name!="posix" or not sys.stdin.isatty() or not sys.stdout.isatty():
            return
        try:
            try:
                import termios
            except ImportError:
                return
        except ImportError:
            return
        fd=sys.stdin.fileno()
        self._tty=(fd,termios.tcgetattr(fd))
        settings=termios.tcgetattr(fd)
        settings[0]|=termios.ICRNL
        settings[1]|=termios.OPOST|termios.ONLCR
        settings[3]|=termios.ICANON|termios.ECHO|termios.ISIG
        termios.tcsetattr(fd,termios.TCSADRAIN,settings)
        sys.stdout.write("\033[?1006l\033[?1002l\033[?1000l\033[?2004l\033[0m\033[?25h\033[2J\033[H")
        sys.stdout.flush()

    def _release_tty(self):
        if not self._tty:
            return
        try:
            try:
                import termios
            except ImportError:
                return
        except ImportError:
            return
        fd,settings=self._tty
        self._tty=None
        try:
            termios.tcsetattr(fd,termios.TCSADRAIN,settings)
        except (OSError,termios.error):
            pass

    def poll(self):
        if self.process.poll() is None:
            return None
        try:
            result=json.loads(self.path.read_bytes())
            if isinstance(result,dict):
                return result
        except (ValueError,OSError,RecursionError):
            pass
        finally:
            self._release_tty()
            self.directory.cleanup()
        if self.action in ("attach","join-popup","join-status","popup"):
            return {"ok":False,"error":"Instance Manager could not complete the GPU request. Check /join-instance status."}
        return {"ok":False,"error":"Instance Manager could not apply those settings. Check /preset list."}

    def cancel(self):
        if self.process.poll() is None:
            self.process.terminate()

    def close(self):
        self.cancel()
        try:
            self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self._release_tty()
        self.directory.cleanup()


def _validate_model(model, *, message="Specify a valid model ID with --model."):
    if not model or len(model) > 256 or not _MODEL_ID.fullmatch(str(model)):
        raise ValueError(message)
    return str(model)


def _check_model_list(connection, model, *, label="Instance Manager", path="/v1/models", extra_headers=None):
    hdrs = {"Accept": "application/json", "Connection": "close"}
    if extra_headers:
        hdrs.update(extra_headers)
    connection.request("GET", path, headers=hdrs)
    with connection.getresponse() as response:
        if response.status in (502, 503, 504):
            raise ConnectionError(f"{label} · The model endpoint is reconnecting.")
        if response.status in (401, 403):
            raise ValueError(f"{label} · The model endpoint denied authentication. Check your API key.")
        if response.status != 200:
            raise ValueError(f"{label} · Cannot confirm the model. No message was sent.")
        length = getattr(response, "length", None)
        body = response.read(1024 * 1024 + 1)
        try:
            if len(body) > 1024 * 1024:
                raise ValueError("Model list too large.")
            if type(length) is int and length != len(body):
                raise ConnectionError(f"{label} · Incomplete model list.")
            entries = json.loads(body)["data"]
            if any(row.get("id") == model for row in entries if isinstance(row, dict)):
                return
        except (ValueError, KeyError, TypeError):
            pass
    raise ValueError(f"{label} · The selected model is unavailable on this server. No message was sent.")


def _providers_config_paths(teharness_link=None) -> list[tuple[str, Path]]:
    paths: list[tuple[str, Path]] = []
    xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
    cfg_root = Path(xdg).expanduser() if xdg.startswith("/") else Path.home() / ".config"
    paths.append(("tesolo", cfg_root / "tesolo" / "providers.json"))
    th_dirs = []
    if os.environ.get("TEHARNESS_STATE_DIR", "").strip():
        th_dirs.append(Path(os.environ["TEHARNESS_STATE_DIR"]).expanduser())
    xdg_state = os.environ.get("XDG_STATE_HOME", "").strip()
    st_root = Path(xdg_state).expanduser() if xdg_state.startswith("/") else Path.home() / ".local" / "state"
    th_dirs.append(st_root / "teharness")
    seen_dirs = set()
    for td in th_dirs:
        key = str(td)
        if key in seen_dirs:
            continue
        seen_dirs.add(key)
        for fname in ("custom-providers.json", "providers.json"):
            paths.append(("teharness", td / fname))
    return paths


def _iter_raw_provider_entries(teharness_link=None) -> list[tuple[str, dict]]:
    entries: list[tuple[str, dict]] = []
    if isinstance(teharness_link, dict):
        for container in (teharness_link, teharness_link.get("services") or {}):
            if not isinstance(container, dict):
                continue
            raw_cp = container.get("customProviders")
            if isinstance(raw_cp, list):
                for item in raw_cp:
                    if isinstance(item, dict):
                        entries.append(("teharness", item))
            elif isinstance(raw_cp, dict):
                for pid, item in raw_cp.items():
                    if isinstance(item, dict):
                        entries.append(("teharness", {"id": pid, **item}))
    for source, path in _providers_config_paths(teharness_link):
        try:
            if not path.is_file() or path.is_symlink() or path.stat().st_size > 512 * 1024:
                continue
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, list):
            for item in data:
                if isinstance(item, dict):
                    entries.append((source, item))
        elif isinstance(data, dict):
            rows = data.get("providers") if isinstance(data.get("providers"), (list, dict)) else data.get("customProviders")
            if isinstance(rows, list):
                for item in rows:
                    if isinstance(item, dict):
                        entries.append((source, item))
            elif isinstance(rows, dict):
                for pid, item in rows.items():
                    if isinstance(item, dict):
                        entries.append((source, {"id": pid, **item}))
            else:
                for pid, item in data.items():
                    if isinstance(item, dict) and any(k in item for k in ("baseUrl", "base_url", "url", "endpoint")):
                        entries.append((source, {"id": pid, **item}))
    return entries


def load_custom_providers(teharness_link=None) -> list[dict]:
    """Read custom OpenAI/Anthropic-compatible providers without exposing secrets."""
    out: list[dict] = []
    seen_ids: set[str] = set()
    for source, raw in _iter_raw_provider_entries(teharness_link):
        pid = str(raw.get("id") or raw.get("name") or "").strip()
        if not pid or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", pid) or pid in seen_ids:
            continue
        url = str(raw.get("baseUrl") or raw.get("base_url") or raw.get("url") or raw.get("endpoint") or "").strip()
        if not url:
            continue
        models_raw = raw.get("models")
        models_list = [str(m).strip() for m in models_raw if isinstance(m, str) and str(m).strip()] if isinstance(models_raw, list) else []
        default_model = str(raw.get("model") or raw.get("defaultModel") or raw.get("default_model") or (models_list[0] if models_list else "")).strip()
        api_key_env = str(raw.get("apiKeyEnv") or raw.get("api_key_env") or "").strip()
        if api_key_env and not _ENV_NAME_RE.fullmatch(api_key_env):
            api_key_env = ""
        has_inline = bool(str(raw.get("apiKey") or raw.get("api_key") or "").strip())
        label = str(raw.get("label") or raw.get("title") or pid).strip()
        ctx_win = raw.get("contextWindow") or raw.get("context_window")
        seen_ids.add(pid)
        out.append({
            "id": pid,
            "label": label,
            "base_url": url,
            "model": default_model,
            "models": models_list,
            "api_key_env": api_key_env,
            "has_key": bool((api_key_env and os.environ.get(api_key_env)) or has_inline),
            "context_window": int(ctx_win) if type(ctx_win) is int and ctx_win >= 512 else None,
            "source": source,
        })
    return out


def _key_address(url):
    """Scheme, host, port and path. A saved key belongs to exactly one of these."""
    try:
        parts = urlsplit(str(url or "").strip())
        port = parts.port or {"http": 80, "https": 443}[parts.scheme]
        host = parts.hostname.lower()
    except (ValueError, KeyError, AttributeError):
        return None
    path = parts.path.rstrip("/").removesuffix("/chat/completions").rstrip("/")
    return parts.scheme, host, port, path or "/v1"


def _resolve_provider_secret(provider_id: str, base_url: str) -> str:
    """The key saved for this address. It is never used for another server."""
    wanted, found = _key_address(base_url), ""
    if wanted is None:
        return ""
    for _source, raw in _iter_raw_provider_entries():
        url = raw.get("baseUrl") or raw.get("base_url") or raw.get("url") or raw.get("endpoint")
        if _key_address(url) != wanted:
            continue
        env_key = str(raw.get("apiKeyEnv") or raw.get("api_key_env") or "").strip()
        secret = os.environ.get(env_key, "").strip() if _ENV_NAME_RE.fullmatch(env_key) else ""
        secret = secret or str(raw.get("apiKey") or raw.get("api_key") or "").strip()
        if secret and provider_id and str(raw.get("id") or raw.get("name") or "").strip() == provider_id:
            return secret
        found = found or secret
    return found


@dataclass(frozen=True)
class DirectEndpoint:
    """First-class standalone OpenAI-compatible HTTP/HTTPS/Unix model endpoint.

    Supports local llama-server endpoints (http://127.0.0.1:PORT/v1, unix:///...),
    custom LAN/HTTP servers, and arbitrary HTTPS OpenAI-compatible chatbots with
    opaque Bearer authentication (never storing, logging, or printing tokens).
    """
    port: int
    model: str
    host: str = "127.0.0.1"
    unix_socket: str = ""
    context_window: int | None = None
    preserve_reasoning: bool = False
    reasoning_format: str = "deepseek"
    cache_prompt: bool = True
    verify_once: bool = True
    scheme: str = "http"
    base_path: str = "/v1"
    api_key_env: str = ""
    provider_id: str = ""
    _verified: list = field(default_factory=lambda: [False], init=False, repr=False, compare=False, hash=False)
    _tools_unsupported: list = field(default_factory=lambda: [False], init=False, repr=False, compare=False, hash=False)

    def __post_init__(self):
        _validate_model(self.model, message="Specify a valid model ID for the direct endpoint.")
        if self.scheme not in ("http", "https"):
            raise ValueError("DirectEndpoint scheme must be 'http' or 'https'.")
        if self.unix_socket:
            sock = Path(self.unix_socket)
            if (not sock.is_absolute() or ".." in sock.parts or not self.unix_socket.isprintable()
                    or len(self.unix_socket) > 108):
                raise ValueError("Use a valid absolute Unix socket path for the direct endpoint.")
            if self.port != 0 or self.scheme != "http":
                raise ValueError("Set port=0 and scheme='http' when connecting via a Unix socket.")
        else:
            if (not isinstance(self.host, str) or not self.host or not self.host.isprintable()
                    or any(c in self.host for c in " \t\r\n/?#@") or not _HOST_RE.fullmatch(self.host)):
                raise ValueError("Specify a valid hostname or IP address for DirectEndpoint.")
            if type(self.port) is not int or not 1 <= self.port <= 65535:
                raise ValueError("Use a TCP port between 1 and 65535 for DirectEndpoint.")
        if (not isinstance(self.base_path, str) or not self.base_path.startswith("/")
                or ".." in self.base_path.split("/") or any(c in self.base_path for c in " \t\r\n?#")):
            raise ValueError("Specify a valid URL base path starting with '/'.")
        if self.api_key_env and not _ENV_NAME_RE.fullmatch(self.api_key_env):
            raise ValueError("Use a valid environment variable name for --api-key-env.")
        if self.context_window is not None and (type(self.context_window) is not int or self.context_window < 512):
            raise ValueError("Context window must be an integer >= 512.")
        if self.reasoning_format not in ("", "deepseek", "none", "auto"):
            raise ValueError("Choose a supported reasoning format ('deepseek', 'none', 'auto', or '').")

    @property
    def is_remote(self) -> bool:
        return not self.unix_socket and (self.scheme == "https" or self.host not in _LOOPBACK_HOSTS)

    @property
    def tools_unsupported(self) -> bool:
        return bool(self._tools_unsupported[0])

    def mark_tools_unsupported(self) -> None:
        self._tools_unsupported[0] = True

    @classmethod
    def parse(cls, url, model, *, context_window=None, preserve_reasoning=False,
              reasoning_format="deepseek", cache_prompt=True, verify_once=True,
              api_key_env="", provider_id=""):
        raw = str(url or "").strip()
        model = _validate_model(model, message="Specify the model ID with --model.")
        if raw.startswith("unix://"):
            sock_path = raw[len("unix://"):]
            return cls(0, model, host="localhost", unix_socket=sock_path,
                       context_window=context_window, preserve_reasoning=preserve_reasoning,
                       reasoning_format=reasoning_format, cache_prompt=cache_prompt,
                       verify_once=verify_once, api_key_env=api_key_env, provider_id=provider_id)
        try:
            parts = urlsplit(raw)
        except ValueError as exc:
            raise ValueError("Invalid endpoint URL.") from exc
        if parts.scheme not in ("http", "https"):
            raise ValueError("Use an https://, http://, or unix:///abs/path.sock URL for DirectEndpoint.")
        if parts.username is not None or parts.password is not None or parts.query or parts.fragment:
            raise ValueError("Do not embed credentials, query parameters, or fragments in the endpoint URL.")
        host = parts.hostname
        if not host:
            raise ValueError("Specify a valid host in the endpoint URL.")
        try:
            port = parts.port
        except ValueError as exc:
            raise ValueError("Specify a valid port between 1 and 65535.") from exc
        if port is None:
            port = 443 if parts.scheme == "https" else 80
        path = (parts.path or "").rstrip("/")
        if path.endswith("/chat/completions"):
            path = path[: -len("/chat/completions")].rstrip("/")
        if not path:
            path = "/v1"
        return cls(int(port), model, host=host, context_window=context_window,
                   preserve_reasoning=preserve_reasoning, reasoning_format=reasoning_format,
                   cache_prompt=cache_prompt, verify_once=verify_once,
                   scheme=parts.scheme, base_path=path,
                   api_key_env=str(api_key_env or "").strip(),
                   provider_id=str(provider_id or "").strip())

    @classmethod
    def from_provider_entry(cls, entry: dict, *, model_override: str | None = None):
        model = str(model_override or entry.get("model") or "").strip()
        if not model:
            raise ValueError(f"Custom provider '{entry.get('id', '?')}' has no default model; pass a model ID.")
        return cls.parse(
            entry["base_url"],
            model,
            context_window=entry.get("context_window"),
            api_key_env=entry.get("api_key_env") or "",
            provider_id=entry.get("id") or "",
        )

    @property
    def base_url(self):
        if self.unix_socket:
            return f"unix://{self.unix_socket}"
        host = f"[{self.host}]" if ":" in self.host else self.host
        default_port = (self.scheme == "https" and self.port == 443) or (self.scheme == "http" and self.port == 80)
        port_part = "" if default_port else f":{self.port}"
        return f"{self.scheme}://{host}{port_part}{self.base_path}"

    @property
    def models_path(self) -> str:
        return f"{self.base_path.rstrip('/')}/models"

    @property
    def chat_completions_path(self) -> str:
        return f"{self.base_path.rstrip('/')}/chat/completions"

    def auth_headers(self) -> dict[str, str]:
        """Resolve optional Bearer token dynamically without storing or logging secrets."""
        token = ""
        if self.api_key_env:
            token = os.environ.get(self.api_key_env, "").strip()
        if not token and not self.provider_id:
            # For the address given at startup, not for one chosen from the model list.
            token = os.environ.get("TESOLO_API_KEY", "").strip()
        if not token:
            token = _resolve_provider_secret(self.provider_id, self.base_url)
        if not token and self.scheme == "https" and self.host.lower() == "api.openai.com":
            token = os.environ.get("OPENAI_API_KEY", "").strip()
        if not token or any(ch in token for ch in ("\r", "\n", "\0")):
            return {}
        return {"Authorization": f"Bearer {token}"}

    def connect(self, timeout=180):
        if self.unix_socket:
            return _UnixHTTPConnection(self.unix_socket, timeout=timeout)
        if self.scheme == "https":
            import ssl
            ctx = ssl.create_default_context()
            return http.client.HTTPSConnection(self.host, self.port, timeout=timeout, context=ctx)
        return http.client.HTTPConnection(self.host, self.port, timeout=timeout)

    def expect_reason(self, effort):
        return effort != "off"

    def prepare_request(self, payload):
        """Preserve native reasoning/caching controls on local llama-server; send standard OpenAI schema to remote hosts."""
        out = dict(payload)
        if self.is_remote:
            for key in ("cache_prompt", "reasoning_format", "reasoning_budget_tokens", "chat_template_kwargs"):
                out.pop(key, None)
            return out
        if not self.cache_prompt:
            out.pop("cache_prompt", None)
        if not self.reasoning_format:
            out.pop("reasoning_format", None)
        else:
            out["reasoning_format"] = self.reasoning_format
        return out

    def invalidate(self):
        self._verified[0] = False

    def verify(self, connection, *, force=False):
        if self.verify_once and self._verified[0] and not force:
            return False
        hdrs = self.auth_headers()
        if self.is_remote or self.base_path != "/v1" or self.provider_id or self.api_key_env:
            req_headers = {"Accept": "application/json", "Connection": "close", **hdrs}
            connection.request("GET", self.models_path, headers=req_headers)
            with connection.getresponse() as response:
                response.read(1024 * 1024)
                if response.status in (502, 503, 504):
                    raise ConnectionError("TESolo · The model endpoint is reconnecting.")
                if response.status in (401, 403):
                    where = self.api_key_env or ("its key in providers.json" if self.provider_id else "TESOLO_API_KEY")
                    raise ValueError(f"TESolo · The endpoint refused the sign-in. Check {where}.")
            self._verified[0] = True
            return True
        _check_model_list(connection, self.model, label="TESolo", path=self.models_path, extra_headers=hdrs)
        self._verified[0] = True
        return True

    def probe_capabilities(self, timeout=5.0):
        """Best-effort GET /props capability probe for local llama-server instances.

        Returns an empty dict if the server is remote or does not implement /props.
        """
        if self.is_remote:
            return {}
        con = self.connect(timeout=timeout)
        try:
            con.request("GET", "/props", headers={"Accept": "application/json", "Connection": "close", **self.auth_headers()})
            with con.getresponse() as resp:
                if resp.status != 200:
                    return {}
                raw = resp.read(1024 * 1024 + 1)
                if len(raw) > 1024 * 1024:
                    return {}
                data = json.loads(raw)
        except (OSError, http.client.HTTPException, ValueError, RecursionError):
            return {}
        finally:
            con.close()
        if not isinstance(data, dict):
            return {}
        caps = data.get("chat_template_caps")
        caps = caps if isinstance(caps, dict) else {}
        gen = data.get("default_generation_settings")
        gen = gen if isinstance(gen, dict) else {}
        modalities = data.get("modalities")
        modalities = modalities if isinstance(modalities, dict) else {}
        n_ctx = gen.get("n_ctx")
        levels = caps.get("reasoning_effort_levels")
        return {
            "n_ctx": n_ctx if type(n_ctx) is int and n_ctx > 0 else None,
            "supports_reasoning_effort": bool(caps.get("supports_reasoning_effort")),
            "reasoning_effort_levels": [str(x) for x in levels] if isinstance(levels, list) else [],
            "supports_preserve_reasoning": bool(caps.get("supports_preserve_reasoning")),
            "supports_parallel_tool_calls": bool(caps.get("supports_parallel_tool_calls")),
            "supports_vision": modalities.get("vision") is True,
        }


def probe_vision(port, timeout=1.5):
    """Best-effort check for multimodal image input support via llama-server GET /props."""
    if isinstance(port, DirectEndpoint):
        return bool(port.probe_capabilities(timeout=timeout).get("supports_vision"))
    if type(port) is not int or not 1024 <= port <= 65535:
        return False
    con = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        con.request("GET", "/props", headers={"Accept": "application/json", "Connection": "close"})
        with con.getresponse() as resp:
            if resp.status != 200:
                return False
            raw = resp.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                return False
            data = json.loads(raw)
        modalities = data.get("modalities") if isinstance(data, dict) else None
        return isinstance(modalities, dict) and modalities.get("vision") is True
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        return False
    finally:
        con.close()


@dataclass(frozen=True)
class RentalEndpoint:
    """A user-selected, loopback-only tunnel. Distinct from a local GPU slot."""
    port: int
    model: str

    @classmethod
    def parse(cls, url, model):
        match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{3,4})/v1/?", str(url))
        if not match or not 1024 <= int(match[1]) <= 65535:
            raise ValueError("Use the private http://127.0.0.1:PORT/v1 URL shown by Instance Manager.")
        if not model or len(model)>256 or not _MODEL_ID.fullmatch(model):
            raise ValueError("Specify the selected rental model with --model.")
        return cls(int(match[1]),model)

    def verify(self, connection):
        # Inspect only the model list. Never probe owner-only routes on rentals
        # or share workspace data if a port was recycled for a different GPU.
        connection.request("GET", "/v1/models", headers={"Accept":"application/json","Connection":"close"})
        with connection.getresponse() as response:
            if response.status in (502,503,504):
                raise ConnectionError("Instance Manager · The rental tunnel is reconnecting.")
            if response.status != 200:
                raise ValueError("Instance Manager · Cannot confirm the rental model. No message was sent.")
            length=getattr(response,"length",None)
            body = response.read(1024*1024+1)
            try:
                if len(body)>1024*1024:
                    raise ValueError("Model list too large.")
                if type(length) is int and length!=len(body):
                    raise ConnectionError("Instance Manager · Incomplete model list.")
                entries = json.loads(body)["data"]
                if any(row.get("id") == self.model for row in entries if isinstance(row,dict)):
                    return
            except (ValueError, KeyError, TypeError):
                pass
        raise ValueError("Instance Manager · The selected model is unavailable on this GPU. No message was sent.")

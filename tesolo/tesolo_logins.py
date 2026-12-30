"""Local subscription profiles. Discovery never opens a credential file.

TELogins owns delivery. Its interactive terminal command also changes cwd and
permissions, so use its profile metadata and single-account checks with our own
stdio clients. Never execute a command supplied by a registry or a transcript.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys


PROVIDERS = {
    "codex": ("Codex", ("codex",)),
    "grok": ("Grok", ("grok",)),
    "gemini": ("Gemini", ("agy", "gemini")),
    "claude": ("Claude", ("claude",)),
}
_VENDOR_PROVIDER = {"antigravity": "gemini", "gemini": "gemini", "codex": "codex", "grok": "grok", "claude": "claude"}
_LEVEL_SUFFIX = re.compile(r"^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$")
_CONFIG = {"codex": "CODEX_HOME", "claude": "CLAUDE_CONFIG_DIR", "grok": "GROK_HOME"}
_MARKER = {"codex": "auth.json", "claude": ".credentials.json", "grok": "auth.json",
           "agy": "antigravity-cli/antigravity-oauth-token", "gemini": "oauth_creds.json"}
_ACCOUNT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,119}")


def _state_root():
    raw = os.environ.get("XDG_STATE_HOME", "")
    return Path(raw) if raw.startswith("/") else Path.home() / ".local/state"


def _read_private_json(path, limit=2**20):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        with os.fdopen(fd, "rb") as data:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_size > limit):
                return {}
            parsed = json.loads(data.read(limit))
            return parsed if isinstance(parsed, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}


def executable(command):
    found = shutil.which(command) or shutil.which(str(Path.home()/".local/bin"/command))
    return os.path.abspath(found) if found else None


def _metadata(path):
    try:
        if path.is_file() and path.stat().st_size <= 2**20:
            data = json.loads(path.read_bytes())
            if isinstance(data, dict):
                return data
    except (OSError, ValueError, RecursionError):
        pass
    return {}


@dataclass(frozen=True)
class Login:
    provider: str
    account: str
    command: str
    profile: Path
    home: Path
    source: str
    identity: str = ""
    email: str = ""

    @property
    def binding(self):
        # Stable across access-token refreshes. Keep paths and identity metadata
        # out of chat archives. Re-resolve the account against local state first.
        fields = (self.provider, self.source, self.account, self.command, str(self.profile),
                  str(self.home), self.identity, self.email)
        return hashlib.sha256(json.dumps(fields).encode()).hexdigest()

    def has_file(self):
        marker = self.profile / _MARKER[self.command]
        try:
            return marker.is_file() and not marker.is_symlink() and marker.stat().st_size > 0
        except OSError:
            return False

    def status(self):
        if not executable(self.command):
            return "CLI missing"
        if self.has_file():
            return "profile found"
        return "CLI managed" if self.source == "CLI" else "login missing"

    def environment(self):
        # Scope this overlay to Popen and its descendants, including native
        # subagents. A nested launcher may have a different account or API key.
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith((
            "OPENAI_", "CODEX_", "CLAUDE_", "ANTHROPIC_", "XAI_", "GROK_",
            "GEMINI_", "AGY_", "ANTIGRAVITY_", "GOOGLE_", "TELOGINS_", "TEHARNESS_"))
            and k.upper() not in ("CLAUDECODE", "CLOUD_ML_REGION", "TECI_API_KEY",
                                  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
                                  "AWS_BEARER_TOKEN_BEDROCK", "AWS_BEDROCK_API_KEY")}
        env["HOME"] = str(self.home)
        if self.provider in _CONFIG:
            env[_CONFIG[self.provider]] = str(self.profile)
        if self.home != Path.home():
            for key, suffix in (("CONFIG", ".config"), ("CACHE", ".cache"),
                                ("DATA", ".local/share"), ("STATE", ".local/state")):
                env["XDG_" + key + "_HOME"] = str(self.home/suffix)
            if self.provider == "gemini":
                env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=/nonexistent/antigravity-profile-bus"
        return env

    def check_command(self):
        """Only fixed installed helpers, scoped to this exact account."""
        if self.source != "TELogins":
            return None
        share = Path.home()/".local/share"
        if self.command == "codex":
            helper = share/"telogins/codex-terminal-client.mjs"
            if helper.is_file():
                return [executable("node") or "node", str(helper), "ensure", "--home", str(self.profile)]
        if self.command == "agy":
            helper = share/"telogins/telogins_gemini_pull.py"
            if helper.is_file():
                return [sys.executable, "-I", "-B", str(helper), "ensure", "--account", self.account,
                        "--profile", str(self.profile)]
        if self.command == "claude":
            helper = share/"telogins/claude_profile_guard.py"
            if helper.is_file() and self.email:
                return [sys.executable, "-I", "-B", str(helper), str(self.profile), self.email]
        return None


def _terminal_profiles(provider):
    share = Path.home()/".local/share"
    root = share/"telogins/terminal-accounts"
    catalog = _metadata(root/"catalog.json")
    if catalog.get("schema") != "telogins-terminal/1":
        return
    launch = root/"launch.json"
    routes = _metadata(launch).get("commands", {}) if launch.exists() else None
    aliases = share/"grok-accounts/accounts.json"
    grok = _metadata(aliases) if provider == "grok" and aliases.exists() else None
    accounts = catalog.get("accounts")
    if not isinstance(accounts, list):
        return
    for row in accounts:
        if not isinstance(row, dict) or row.get("provider") != provider:
            continue
        name = row.get("account")
        if not isinstance(name, str) or not _ACCOUNT.fullmatch(name):
            continue
        if routes is not None:
            route = routes.get(provider+":"+name) if isinstance(routes, dict) else None
            if (not isinstance(route, list) or not route or not isinstance(route[0], str)
                    or not Path(route[0]).is_absolute()):
                continue
        home = Path.home()
        home_resolved = home.resolve()
        profile = share/"telogins/accounts"/provider/name
        command = provider
        if grok is not None:
            # Terminal aliases may differ from the underlying profile names.
            alias = grok.get(name)
            path = alias.get("profile") if isinstance(alias, dict) else None
            if not isinstance(path, str) or not Path(path).is_absolute():
                continue
            profile = Path(path)
        if provider == "gemini":
            command = "agy"
            home = share/"telogins/homes/gemini"/name
            try:
                if (home/".gemini").resolve() != profile.resolve():
                    continue
            except OSError:
                continue
        if home.is_symlink() or not home.is_dir():
            continue
        try:
            resolved_profile = profile.resolve(strict=True)
            info = resolved_profile.stat()
        except OSError:
            continue
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            continue
        if profile.is_symlink():
            try:
                resolved_profile.relative_to(home_resolved)
            except ValueError:
                continue
            profile = resolved_profile
        email = row.get("email")
        yield Login(provider, name, command, profile, home, "TELogins",
                    str(row.get("id", "")), email if isinstance(email, str) else "")


def _registry_profiles(provider):
    """Optional TELogins local-cli registry (the same input as TEHarness)."""
    path = os.environ.get("TELOGINS_REGISTRY")
    if not path or not Path(path).is_absolute():
        return
    rows = _metadata(Path(path)).get("accounts")
    if not isinstance(rows, list):
        return
    for row in rows:
        if not isinstance(row, dict) or row.get("authKind", "local-cli") != "local-cli":
            continue
        if row.get("computerId", "local") != "local" or row.get("enabled") is False:
            continue
        command = "agy" if row.get("provider") == "antigravity" else row.get("provider")
        name, folder = row.get("id"), row.get("profileDir")
        if (command not in PROVIDERS[provider][1] or not isinstance(name, str)
                or not _ACCOUNT.fullmatch(name) or not isinstance(folder, str)
                or not Path(folder).is_absolute() or not Path(folder).is_dir()):
            continue
        profile = home = Path(folder).resolve()
        nested = home/("."+provider)
        if provider == "gemini" or nested.is_dir():
            profile = nested.resolve()
        yield Login(provider, name, command, profile, home, "Registry")


def logins(provider):
    """Return explicit choices, never a queue of accounts to try."""
    home = Path.home()
    default = (home/("."+provider)).resolve()
    override = os.environ.get(_CONFIG[provider]) if provider in _CONFIG else None
    profile = Path(override).expanduser().resolve() if override else default
    commands = PROVIDERS[provider][1]
    installed = [cmd for cmd in commands if executable(cmd)]
    local = [Login(provider, "cli", cmd, profile, home, "CLI") for cmd in installed or commands[:1]]
    # Prefer a detected CLI login over an installed but unconfigured binary.
    local.sort(key=lambda login: not login.has_file())
    choices = {"cli": local[0]}
    if profile != default:
        standard = replace(local[0], account="cli:default", profile=default)
        if standard.has_file():
            choices["cli:default"] = standard
    for login in local[1:]:
        if login.has_file():
            key = "cli:"+login.command
            choices[key] = replace(login, account=key)
    duplicates = set()
    for source in (_terminal_profiles, _registry_profiles):
        try:
            for login in source(provider):
                if login.account == "cli":
                    continue
                if login.account in choices:
                    duplicates.add(login.account)
                choices[login.account] = login
        except (OSError, RuntimeError, ValueError):
            continue
    for key in duplicates:
        choices.pop(key)
    return choices


def _model_base(name):
    raw = str(name or "").strip().lower()
    if not raw:
        return ""
    match = _LEVEL_SUFFIX.match(raw)
    return match.group(1) if match else raw


def _model_matches(wanted, available):
    if not wanted or not available:
        return False
    w, a = str(wanted).strip().lower(), str(available).strip().lower()
    return w == a or _model_base(w) == _model_base(a)


def _seat_account_key(seat_id, provider):
    """Map a hub/TELogins seat identifier (e.g. tl-antigravity-name) to a local login key."""
    if not isinstance(seat_id, str) or not seat_id:
        return ""
    prefixes = [f"tl-{provider}-"]
    if provider == "gemini":
        prefixes.insert(0, "tl-antigravity-")
    for prefix in prefixes:
        if seat_id.startswith(prefix) and len(seat_id) > len(prefix):
            return seat_id[len(prefix):]
    return seat_id


def _sanitize_telogins_state(raw):
    """Keep only non-sensitive scheduling metadata (seat status, priority, models)."""
    if not isinstance(raw, dict):
        return None
    accounts = []
    for row in raw.get("accounts") if isinstance(raw.get("accounts"), list) else ():
        if not isinstance(row, dict):
            continue
        prov = _VENDOR_PROVIDER.get(str(row.get("provider") or "").lower(), "")
        ident = row.get("id")
        if not prov or not isinstance(ident, str) or not ident:
            continue
        cat = row.get("catalog") if isinstance(row.get("catalog"), dict) else {}
        models = row.get("models") if isinstance(row.get("models"), list) else cat.get("models")
        models = [m for m in models if isinstance(m, str) and m][:80] if isinstance(models, list) else []
        quota = row.get("quota") if "quota" in row else row.get("quotaRemainingPct", cat.get("remainingPct"))
        if not isinstance(quota, (int, float)) or isinstance(quota, bool):
            quota = None
        prio = row.get("priority")
        accounts.append(dict(
            id=ident, provider=prov,
            enabled=row.get("enabled") is not False,
            fallbackOnly=bool(row.get("fallbackOnly")),
            priority=prio if type(prio) is int else 9999,
            health=str(row.get("health") or "").lower(),
            status=str(row.get("status") or cat.get("status") or "").lower(),
            quota=quota,
            models=models,
        ))
    presented = {}
    raw_presented = raw.get("presentedModels")
    if isinstance(raw_presented, dict):
        for tier in ("lead", "worker"):
            rows = []
            for entry in raw_presented.get(tier) if isinstance(raw_presented.get(tier), list) else ():
                if not isinstance(entry, dict):
                    continue
                prov = _VENDOR_PROVIDER.get(str(entry.get("provider") or "").lower(), "")
                model = entry.get("model")
                if not prov or not isinstance(model, str) or not model:
                    continue
                seats = [s for s in entry.get("seatIds") or () if isinstance(s, str) and s][:32]
                selected = entry.get("selectedSeatId") if isinstance(entry.get("selectedSeatId"), str) else ""
                rows.append(dict(provider=prov, model=model, selectedSeatId=selected, seatIds=seats))
            if rows:
                presented[tier] = rows
    order = [s for s in raw.get("failoverOrder") or () if isinstance(s, str) and s][:100]
    if not (accounts or presented or order):
        return None
    return dict(accounts=accounts, presentedModels=presented, failoverOrder=order)


def _local_telogins_state():
    """Read cached TELogins status from local TESolo or TEHarness state files (no network)."""
    root = _state_root()
    cached = _read_private_json(root / "tesolo/model-list.json")
    hub = cached.get("hub") if isinstance(cached.get("hub"), dict) else {}
    state = _sanitize_telogins_state(hub.get("telogins"))
    if state:
        return state
    for folder in ("teharness", "teharness-client"):
        local = _sanitize_telogins_state(_read_private_json(root / folder / "telogins-local.json"))
        if local:
            return local
    return None


def _local_gemini_quota(login):
    """Best-effort local quota percentage for isolated Antigravity homes."""
    if login.provider != "gemini" or login.home == Path.home():
        return None
    data = _read_private_json(login.home / ".local/state/telogins/gemini-quota.json", 65536)
    if not data:
        return None
    for key in ("Gemini Models", "gemini_models", "gemini"):
        val = data.get(key)
        if isinstance(val, dict):
            for sub in ("remainingPct", "remaining_pct", "percent", "pct"):
                if isinstance(val.get(sub), (int, float)) and not isinstance(val.get(sub), bool):
                    return float(val[sub])
        elif isinstance(val, (int, float)) and not isinstance(val, bool):
            return float(val)
    return None


def _usable_login(login):
    if login.source == "CLI":
        return True
    return login.has_file() or bool(login.command in ("codex", "agy") and login.check_command())


def has_telogins(provider):
    return any(item.source != "CLI" for key, item in logins(provider).items()
               if key != "cli" and not key.startswith("cli:"))


def telogins_candidates(provider, *, model=None, hub_telogins=None, command=None):
    """Ordered logins for automatic TELogins serving of (provider, model).

    Falls back to the plain CLI login only on machines with no TELogins profiles.
    """
    choices = logins(provider)
    managed = [item for key, item in choices.items()
               if key != "cli" and not key.startswith("cli:") and item.source != "CLI"
               and (not command or item.command == command) and _usable_login(item)]
    if not managed:
        cli = choices.get("cli")
        if cli and command and cli.command != command:
            cli = replace(cli, command=command) if command in PROVIDERS[provider][1] and executable(command) else None
        return [cli] if cli else []

    state = _sanitize_telogins_state(hub_telogins) or _local_telogins_state() or {}
    meta_by_key = {}
    for row in state.get("accounts") or ():
        if row.get("provider") != provider:
            continue
        key = _seat_account_key(row.get("id"), provider)
        if key in choices:
            meta_by_key[key] = row
        else:
            for item in managed:
                if item.identity and item.identity == row.get("id"):
                    meta_by_key[item.account] = row
                    break

    preferred_selected, preferred_seats = [], []
    if model:
        for tier in ("lead", "worker"):
            for entry in (state.get("presentedModels") or {}).get(tier) or ():
                if entry.get("provider") != provider or not _model_matches(model, entry.get("model")):
                    continue
                sel = _seat_account_key(entry.get("selectedSeatId"), provider)
                if sel and sel not in preferred_selected:
                    preferred_selected.append(sel)
                for seat in entry.get("seatIds") or ():
                    key = _seat_account_key(seat, provider)
                    if key and key not in preferred_seats:
                        preferred_seats.append(key)

    failover_rank = {}
    for idx, seat in enumerate(state.get("failoverOrder") or ()):
        key = _seat_account_key(seat, provider)
        if key in choices and key not in failover_rank:
            failover_rank[key] = idx

    def rank(pair):
        order_idx, item = pair
        meta = meta_by_key.get(item.account) or {}
        disabled = 0 if meta.get("enabled", True) else 1
        health, status = meta.get("health", ""), meta.get("status", "")
        if health == "unavailable" or status == "unavailable":
            health_rank = 3
        elif health == "rate-limited" or status == "limited":
            health_rank = 2
        elif health == "healthy" or status == "ready":
            health_rank = 0
        else:
            health_rank = 1

        models_list = meta.get("models") or ()
        if not model:
            model_rank = 1
        elif item.account in preferred_selected:
            model_rank = 0
        elif item.account in preferred_seats or any(_model_matches(model, m) for m in models_list):
            model_rank = 1
        elif not models_list:
            model_rank = 2
        else:
            model_rank = 3

        fallback_rank = 1 if meta.get("fallbackOnly") else 0
        quota = meta.get("quota")
        if quota is None and provider == "gemini":
            quota = _local_gemini_quota(item)
        if quota is not None:
            quota_rank = 0 if quota > 0 else 2
        else:
            quota_rank = 1

        prio = meta.get("priority", 9999)
        fo = failover_rank.get(item.account, 9999)
        seat_pos = preferred_seats.index(item.account) if item.account in preferred_seats else 9999
        return (disabled, health_rank, model_rank, fallback_rank, quota_rank, seat_pos, prio, fo, order_idx)

    return [item for _, item in sorted(enumerate(managed), key=rank)]


def select_login(provider, account=None, command=None, *, model=None, hub_telogins=None):
    choices = logins(provider)
    if account in (None, "auto", "telogins"):
        ranked = telogins_candidates(provider, model=model, hub_telogins=hub_telogins, command=command)
        if ranked:
            return ranked[0]
        key = "cli"
    else:
        key = account
    login = choices.get(key) if isinstance(key, str) else None
    if login and command and login.command != command and key == "cli":
        login = (replace(login, command=command)
                 if command in PROVIDERS[provider][1] and executable(command) else None)
    if not login or (command and command != login.command):
        raise ValueError("This login is unavailable. Check --list-accounts or /account. No account was substituted.")
    if not _usable_login(login):
        raise ValueError("The selected profile has no login. Check TELogins or choose another /account.")
    return login

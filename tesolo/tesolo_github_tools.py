"""Workspace-scoped GitHub tools. Only the user's installed gh handles sign-in.

The CLI supplies an interactive review callback for writes. Other transports
expose reads only. Hash receipts prevent replay after interrupted requests.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import re
import selectors
import signal
import stat
import subprocess
import threading
import time
from urllib.parse import urlencode

_HOST = "github.com"
_AUTH_TIMEOUT = 4
_API_TIMEOUT = 35
_MAX_RESPONSE = 4 * 1024 * 1024
_MAX_ID = 2**53 - 1
_LISTS = {"issue_list": "issues", "pull_request_list": "pullRequests", "release_list": "releases"}
_WRITES = {
    "issue_create": "Create issue",
    "issue_comment_create": "Post comment",
    "pull_request_create": "Open pull request",
    "release_create": "Create release",
    "repository_dispatch": "Send repository event",
}
_SEGMENT = dict(type="string", minLength=1, maxLength=100, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$")
_ID = dict(type="integer", minimum=1, maximum=_MAX_ID)
_KEY = dict(type="string", minLength=8, maxLength=200, pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$",
            description="Unique request ID for this change. Reuse it for retries of the same change.")
_TITLE = dict(type="string", minLength=1, maxLength=500)
_REF = dict(type="string", minLength=1, maxLength=300)
_BODY = dict(type="string", maxLength=65536, default="")
_FALSE = dict(type="boolean", default=False)
_LIMIT = dict(type="integer", minimum=1, maximum=20, default=20)
_LIST = dict(state=dict(type="string", enum=["open", "closed", "all"], default="open"),
             direction=dict(type="string", enum=["asc", "desc"], default="desc"), limit=_LIMIT)


def _spec(op, description, fields=None, *required):
    properties = dict(owner=_SEGMENT, repo=_SEGMENT, **(fields or {}))
    keys = ["owner", "repo", *required]
    write = op in _WRITES
    if write:
        properties["idempotencyKey"] = _KEY
        keys.append("idempotencyKey")
        description += " Requires your one-time review in TESolo."
    return dict(name="github_" + op, description=description,
                inputSchema=dict(type="object", properties=properties, required=keys, additionalProperties=False),
                annotations=dict(readOnlyHint=not write, destructiveHint=op == "repository_dispatch",
                                 openWorldHint=True, idempotentHint=not write))


_TOOLS = (
    _spec("repo_get", "Inspect a GitHub repository, its visibility, default branch and archive status."),
    _spec("issue_list", "List GitHub issues by state and sort order. Omits pull requests from the first page.",
          dict(**_LIST, sort=dict(type="string", enum=["created", "updated", "comments"], default="created"))),
    _spec("issue_get", "Read a GitHub issue by number, including body, labels and assignees.",
          dict(issueNumber=_ID), "issueNumber"),
    _spec("pull_request_list", "List GitHub pull requests with source and target branches.",
          dict(**_LIST, sort=dict(type="string", enum=["created", "updated", "popularity", "long-running"],
                                  default="created"))),
    _spec("pull_request_get", "Read a GitHub pull request by number, including body, branch tips and merge status.",
          dict(pullNumber=_ID), "pullNumber"),
    _spec("release_list", "List GitHub releases, tags, publication dates and asset counts.", dict(limit=_LIMIT)),
    _spec("issue_create", "Create a GitHub issue with optional labels and assignees.",
          dict(title=_TITLE, body=_BODY,
               labels=dict(type="array", maxItems=20, uniqueItems=True, default=[],
                           items=dict(type="string", minLength=1, maxLength=100)),
               assignees=dict(type="array", maxItems=10, uniqueItems=True, default=[],
                              items=dict(type="string", minLength=1, maxLength=39,
                                         pattern=r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$"))), "title"),
    _spec("issue_comment_create", "Post a GitHub issue or pull request comment.",
          dict(issueNumber=_ID, body=dict(type="string", minLength=1, maxLength=65536)), "issueNumber", "body"),
    _spec("pull_request_create", "Open a GitHub pull request from head (branch or owner:branch) to base.",
          dict(title=_TITLE, head=_REF, base=_REF, body=_BODY, draft=_FALSE,
               maintainerCanModify=dict(type="boolean", default=True)), "title", "head", "base"),
    _spec("release_create", "Publish a GitHub release or set draft=true to keep it unpublished.",
          dict(tagName=_REF, targetCommitish=dict(type="string", maxLength=300),
               name=dict(type="string", maxLength=500), body=_BODY, draft=_FALSE,
               prerelease=_FALSE, generateReleaseNotes=_FALSE), "tagName"),
    _spec("repository_dispatch", "Send a GitHub repository event. Matching workflows may run.",
          dict(eventType=dict(type="string", minLength=1, maxLength=100,
                              pattern=r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$"),
               clientPayload=dict(type="object", maxProperties=10, default={},
                                  description="JSON object under 64 KiB. Never include credentials.")), "eventType"),
)
_SCHEMAS = {item["name"]: item["inputSchema"] for item in _TOOLS}
_SECRET_KEY = re.compile(r"(?i)(?:password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?key|"
                         r"token|authorization|credential|cookie)")
_SECRET = re.compile(r"(?i)(?:gh[pousr]_[a-z0-9_]{16,}|github_pat_[a-z0-9_]{12,}|sk-[a-z0-9_-]{20,}|"
                     r"-----BEGIN [A-Z ]*PRIVATE KEY|(?:bearer|basic)\s+\S{10,}|"
                     r"(?:password|passwd|secret|api[_-]?key|access[_-]?key|token|authorization|cookie)"
                     r"""["']?\s*[:=]\s*["']?[^\s"']+|://[^:/\s]{1,256}:[^/\s@]{1,1024}@)""")
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]")


class _Error(Exception):
    pass


def _encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def _text(value, multiline=False):
    if type(value) is not str or _CONTROL.search(value) or (not multiline and not value.isprintable()):
        raise _Error("Use printable text. Only the body or event data may contain line breaks.")
    if _SECRET.search(value):
        raise _Error("Remove credentials from the request.")
    return value


def _payload(value):
    # Walk with a budget before encoding. This also bounds circular or deeply nested inputs.
    budget = 65536

    def visit(item, depth):
        nonlocal budget
        budget -= 1
        if budget < 0 or depth > 24:
            raise _Error("Use a smaller event payload with at most 24 levels of nesting.")
        if type(item) is str:
            budget -= len(item)
            if budget < 0:
                raise _Error("Event data must be smaller than 64 KiB.")
            return _text(item, True)
        if item is None or type(item) is bool or (type(item) is int and abs(item) <= _MAX_ID):
            return item
        if type(item) is float and math.isfinite(item):
            return item
        if type(item) is list:
            return [visit(v, depth + 1) for v in item]
        if type(item) is dict:
            result = {}
            for key, v in item.items():
                if type(key) is not str or not 1 <= len(key) <= 100 or _SECRET_KEY.search(key):
                    raise _Error("Use short, non-sensitive event property names.")
                budget -= len(key)
                result[_text(key)] = visit(v, depth + 1)
            return result
        raise _Error("Use finite JSON values in the event payload.")

    if type(value) is not dict or len(value) > 10:
        raise _Error("Supply up to ten event properties.")
    result = visit(value, 0)
    if len(_encode(result)) >= 65536:
        raise _Error("Event data must be smaller than 64 KiB.")
    return result


def _checked(key, value, rule):
    kind = rule["type"]
    if kind == "array":
        if type(value) is list and len(value) <= rule["maxItems"]:
            items = [_checked(key, v, rule["items"]) for v in value]
            if len(set(items)) == len(items):
                return items
    elif kind == "object":
        return _payload(value)
    elif kind == "boolean":
        if type(value) is bool:
            return value
    elif kind == "integer":
        if type(value) is int and rule["minimum"] <= value <= rule["maximum"]:
            return value
    elif (type(value) is str and rule.get("minLength", 0) <= len(value) <= rule.get("maxLength", 100)
          and (not rule.get("minLength") or value.strip()) and ("enum" not in rule or value in rule["enum"])
          and ("pattern" not in rule or re.fullmatch(rule["pattern"], value))):
        return _text(value, key == "body")
    raise _Error(f"Invalid {key}. Check its type, length and allowed values.")


def _request(name, args):
    schema = _SCHEMAS[name]
    fields = schema["properties"]
    if type(args) is not dict or args.keys() - fields.keys():
        raise _Error("Use only the listed arguments.")
    if missing := [k for k in schema["required"] if k not in args]:
        raise _Error("Required fields missing: " + ", ".join(missing))
    data = {k: _checked(k, args.get(k, rule.get("default")), rule) for k, rule in fields.items()
            if k in args or "default" in rule}
    op = name.removeprefix("github_")
    repository = data.pop("owner") + "/" + data.pop("repo")
    key = data.pop("idempotencyKey", None)
    path = "repos/" + repository
    if op != "repo_get":
        resource = {"issue": "issues", "pull": "pulls", "release": "releases",
                    "repository": "dispatches"}[op.split("_", 1)[0]]
        path += "/" + resource
    for number in ("issueNumber", "pullNumber"):
        if number in data:
            path += "/" + str(data.pop(number))
    if op == "issue_comment_create":
        path += "/comments"
    if op in _LISTS:
        query = {k: data[k] for k in ("state", "sort", "direction") if k in data}
        path += "?" + urlencode(dict(**query, per_page=data["limit"]))
    if op == "release_create":
        data = {k: v for k, v in data.items() if v != ""}
    body = None
    if op in _WRITES:
        body = _encode({re.sub(r"[A-Z]", lambda m: "_" + m[0].lower(), k): v for k, v in data.items()})
    return op, repository, path, body, key, data.get("limit")


def _candidates():
    return (Path.home() / ".local/bin/gh", Path.home() / "bin/gh",
            Path("/usr/bin/gh"), Path("/usr/local/bin/gh"), Path("/opt/homebrew/bin/gh"))


def _external(path, root):
    """Only use trusted paths outside the selected project, even through symlinks."""
    resolved = path.resolve()
    if (not path.is_absolute() or ".." in path.parts or path.is_relative_to(root)
            or resolved.is_relative_to(root)):
        raise _Error("Use a GitHub CLI installation, configuration and state outside this workspace.")
    home = Path.home().resolve()
    for item in (resolved, *resolved.parents):
        try:
            info = item.stat()
        except FileNotFoundError:
            continue
        sticky = info.st_uid == 0 and stat.S_ISDIR(info.st_mode) and info.st_mode & stat.S_ISVTX
        if info.st_uid not in (0, os.geteuid()) or (info.st_mode & 0o022 and not sticky):
            raise _Error("The GitHub CLI needs user-owned or system-owned paths.")
        if item == home:
            break
    return resolved


def _stamp(path):
    info = path.stat()
    if not stat.S_ISREG(info.st_mode):
        raise _Error("Expected a regular GitHub CLI file.")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _program(root):
    for candidate in _candidates():
        try:
            exe = _external(candidate, root)
            if exe.is_file() and os.access(exe, os.X_OK) and exe.stat().st_nlink == 1:
                return exe
        except (OSError, RuntimeError, _Error):
            continue
    raise _Error("GitHub CLI unavailable.")


def _settings(root):
    home = Path.home()
    config = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config")
    gh_dir = _external(Path(os.environ.get("GH_CONFIG_DIR") or config / "gh"), root)
    # Configuration contents are exclusively gh's concern. Detect a change
    # in the selected credentials during review from file metadata only.
    stamps = []
    for name in ("hosts.yml", "config.yml"):
        path = _external(gh_dir / name, root)
        stamps.append(_stamp(path) if path.exists() else None)
    if stamps[0] is None:
        raise _Error("No configured GitHub CLI connection.")
    # Don't inherit token, debug, proxy, Git, pager or shell overrides.
    env = {k: os.environ[k] for k in ("DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR") if k in os.environ}
    env.update(HOME=str(home), PATH="/usr/bin:/bin", LANG="C.UTF-8", TERM="dumb",
               GH_CONFIG_DIR=str(gh_dir), GH_HOST=_HOST, GH_PROMPT_DISABLED="1",
               GH_NO_UPDATE_NOTIFIER="1", GH_NO_EXTENSION_UPDATE_NOTIFIER="1", NO_COLOR="1",
               GH_PAGER="cat", GIT_TERMINAL_PROMPT="0")
    return env, tuple(stamps)


def _run(exe, argv, env, closed, body=None, *, status=False):
    """Literal arguments, no working copy, no stderr, bounded cancellable pipes."""
    if closed.is_set():
        raise _Error("GitHub tools are closed.")
    end = time.monotonic() + (_AUTH_TIMEOUT if status else _API_TIMEOUT)
    child = subprocess.Popen([str(exe), *argv], cwd="/", env=env, start_new_session=True, bufsize=0,
                             stdin=subprocess.PIPE if body is not None else subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL if status else subprocess.PIPE,
                             stderr=subprocess.DEVNULL)
    output = bytearray()
    try:
        with selectors.DefaultSelector() as poll:
            if child.stdin is not None:
                pending = memoryview(body)
                os.set_blocking(child.stdin.fileno(), False)
                poll.register(child.stdin, selectors.EVENT_WRITE)
            if child.stdout is not None:
                poll.register(child.stdout, selectors.EVENT_READ)
            while True:
                if closed.is_set():
                    raise _Error("GitHub tools are closed.")
                delay = min(.06, end - time.monotonic())
                if delay <= 0:
                    raise _Error("GitHub CLI timed out.")
                if not poll.get_map():
                    try:
                        child.wait(delay)
                        break
                    except subprocess.TimeoutExpired:
                        continue
                for entry, event in poll.select(delay):
                    if event & selectors.EVENT_READ:
                        chunk = os.read(entry.fd, 65536)
                        if not chunk:
                            poll.unregister(entry.fd)
                        output.extend(chunk)
                        if len(output) > _MAX_RESPONSE:
                            raise _Error("GitHub returned too much data. Request a smaller selection.")
                    else:
                        try:
                            pending = pending[os.write(entry.fd, pending):]
                        except BlockingIOError:
                            continue
                        if not pending:
                            poll.unregister(entry.fd)
                            child.stdin.close()
        if child.returncode:
            raise _Error("GitHub CLI failed. Check the repository, connection and GitHub permissions.")
        return bytes(output)
    finally:
        if child.poll() is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)
            child.wait()
        for stream in (child.stdin, child.stdout):
            if stream is not None:
                stream.close()


def _number(raw, key):
    value = raw.get(key)
    if type(value) is not int or not 1 <= value <= _MAX_ID:
        raise _Error("Invalid GitHub response identifier.")
    return value


def _clean(value, size):
    if type(value) is not str:
        return None
    if _SECRET.search(value):
        return "[sensitive value omitted]"
    return _CONTROL.sub("", value)[:size]


def _member(obj, key):
    item = obj.get(key)
    return item if type(item) is dict else {}


def _record(op, raw, *, detail=False):
    if type(raw) is not dict:
        raise _Error("Malformed GitHub record.")
    data = {}
    if "id" in raw:
        data["id"] = _number(raw, "id")
    for key, field, size in (("html_url", "htmlUrl", 2048), ("created_at", "createdAt", 100),
                             ("updated_at", "updatedAt", 100), ("closed_at", "closedAt", 100)):
        if key in raw:
            data[field] = _clean(raw[key], size)
    user = "author" if op.startswith("release") else "user"
    if user in raw:
        data["author"] = _clean(_member(raw, user).get("login"), 100)
    if op == "repo_get":
        if type(raw.get("full_name")) is not str or not raw["full_name"]:
            raise _Error("Malformed GitHub repository response.")
        data.update(name=_clean(raw.get("name"), 100), fullName=_clean(raw["full_name"], 201),
                    owner=_clean(_member(raw, "owner").get("login"), 100),
                    private=raw.get("private") is True, visibility=_clean(raw.get("visibility"), 30),
                    defaultBranch=_clean(raw.get("default_branch"), 300),
                    description=_clean(raw.get("description"), 4000),
                    archived=raw.get("archived") is True, disabled=raw.get("disabled") is True)
    elif op.startswith("release"):
        if not _clean(raw.get("tag_name"), 300):
            raise _Error("Malformed GitHub release response.")
        data.update(id=_number(raw, "id"), tagName=_clean(raw["tag_name"], 300),
                    targetCommitish=_clean(raw.get("target_commitish"), 300),
                    name=_clean(raw.get("name"), 500), draft=raw.get("draft") is True,
                    prerelease=raw.get("prerelease") is True, publishedAt=_clean(raw.get("published_at"), 100),
                    assetCount=len(raw["assets"]) if type(raw.get("assets")) is list else 0)
    elif op == "issue_comment_create":
        data["id"] = _number(raw, "id")
    else:
        data.update(title=_clean(raw.get("title"), 500), state=_clean(raw.get("state"), 30))
        if op.startswith("issue"):
            data.update(issueNumber=_number(raw, "number"), isPullRequest="pull_request" in raw)
            for field, attr in (("labels", "name"), ("assignees", "login")):
                if type(raw.get(field)) is list:
                    data[field] = [_clean(item.get(attr) if type(item) is dict else item, 100)
                                   for item in raw[field][:50]]
        else:
            data.update(pullNumber=_number(raw, "number"), draft=raw.get("draft") is True)
            if type(raw.get("merged")) is bool:
                data["merged"] = raw["merged"]
            for side in ("head", "base"):
                ref = _member(raw, side)
                data[side] = dict(ref=_clean(ref.get("ref"), 300), sha=_clean(ref.get("sha"), 200),
                                  label=_clean(ref.get("label"), 300),
                                  repository=_clean(_member(ref, "repo").get("full_name"), 201))
    if detail and (op.startswith("issue") or op.startswith("pull")) and type(raw.get("body")) is str:
        data["body"] = _clean(raw["body"], 16000)
        if len(data["body"]) < len(raw["body"]):
            data["truncated"] = True
    return data


def _summary(op, repository, raw, limit):
    result = dict(repository=repository, contentTrust="untrusted")
    if op in _LISTS:
        if type(raw) is not list:
            raise _Error("Malformed GitHub list.")
        rows = [_record(op, item) for item in raw[:limit]]
        rows = [item for item in rows if not item.get("isPullRequest")]
        result.update({_LISTS[op]: rows, "count": len(rows)})
        if len(raw) >= limit:
            result["pageFull"] = True
    else:
        result.update(_record(op, raw, detail=True))
    return result


def _result(data, *, error=False):
    # Stay below the MCP display limit without cutting a JSON object in half.
    text = _encode(data)
    if len(text) > 23000:
        data["truncated"] = True
        for field in _LISTS.values():
            if field in data:
                data[field] = [{k: v for k, v in row.items() if k not in ("labels", "assignees")}
                               for row in data[field]]
                while len(data[field]) > 1 and len(_encode(data)) > 23000:
                    data[field].pop()
                    data["count"] -= 1
        for field in ("body", "labels", "assignees", "description", "htmlUrl"):
            if field in data and len(_encode(data)) > 23000:
                data[field] = data[field][:len(data[field]) // 5]
        text = _encode(data)
        if len(text) > 23000:
            text = _encode({k: v for k, v in data.items() if k in (
                "id", "issueNumber", "pullNumber", "repository", "truncated", "contentTrust", "replayed")})
    return dict(isError=error, content=[dict(type="text", text=text.decode())])


def _verify_repo(repo, raw, op):
    if (type(raw) is not dict or type(raw.get("full_name")) is not str
            or raw["full_name"].casefold() != repo.casefold()):
        raise _Error("The repository moved or does not match the target. Review its current name.")
    if raw.get("archived") or raw.get("disabled"):
        raise _Error("This repository is archived or disabled.")
    if op in ("release_create", "repository_dispatch"):
        grants = _member(raw, "permissions")
        if not any(grants.get(key) is True for key in ("push", "maintain", "admin")):
            raise _Error("This action requires repository write access.")
    if op == "issue_create" and raw.get("has_issues") is False:
        raise _Error("This repository has disabled issues.")
    # Readers are allowed to comment, contribute a PR from a fork and
    # propose an issue. GitHub enforces the final per-action permissions.
    return _number(raw, "id"), raw.get("private"), raw.get("visibility"), raw.get("default_branch")


def _preview(root, repo, op, path, body, target):
    data = json.loads(body)
    _, private, visibility, branch = target
    branch = _clean(branch, 300)
    if visibility not in ("private", "public", "internal"):
        visibility = "private" if private is True else "public" if private is False else "visibility unknown"
    lines = [f"Workspace {json.dumps(str(root))}", f"Repository {repo} ({visibility})"]
    if op == "pull_request_create":
        lines.append("From " + json.dumps(data["head"]) + " into " + json.dumps(data["base"]))
    elif op == "issue_comment_create":
        lines.append("Issue or pull request #" + path.split("/")[-2])
    elif op == "release_create":
        lines.append(("Save draft " if data["draft"] else "Publish release ") + json.dumps(data["tag_name"]))
        lines.append("Target for a new tag " + json.dumps(data.get("target_commitish") or branch or "default branch"))
    elif op == "repository_dispatch":
        lines.append("This event may start workflows on " + json.dumps(branch or "the default branch") + ".")
    # Escaping line breaks prevents request content from imitating review controls.
    payload = json.dumps(data, ensure_ascii=False, sort_keys=True, indent=2)
    # Preserve readable multilingual text while exposing invisible characters.
    payload = "".join(c if c == "\n" or c.isprintable() else json.dumps(c)[1:-1] for c in payload)
    lines.extend(["Send this JSON to GitHub", payload])
    return f"GitHub · {_WRITES[op]} · {repo}", "\n".join(lines)


def _digest(parts):
    return hashlib.sha256(_encode(parts)).hexdigest()


def _ledger(folder, root, *, create):
    if _external(folder, root) != folder:
        raise _Error("Choose a private state folder outside the workspace.")
    if create:
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(folder, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | os.O_NOFOLLOW)
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or info.st_mode & 0o077 or info.st_ino != folder.stat().st_ino:
        os.close(fd)
        raise _Error("The GitHub request history needs a private state folder.")
    return fd


def _lookup(folder, root, name, digest):
    try:
        directory = _ledger(folder, root, create=False)
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as receipt:
        info = os.fstat(receipt.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or info.st_mode & 0o077 or info.st_size > 512):
            raise _Error("Invalid GitHub request receipt.")
        rows = receipt.read(513).splitlines()
    if rows and rows[0] != digest.encode():
        raise _Error("This idempotencyKey belongs to a different request.")
    if len(rows) != 2:
        raise _Error("This request may already have completed. Check GitHub before taking further action.")
    details = json.loads(rows[1])
    if type(details) is not dict or details.keys() - {"id", "issueNumber", "pullNumber"}:
        raise _Error("Invalid GitHub request receipt.")
    return {key: _number(details, key) for key in details}


@contextlib.contextmanager
def _reserve(folder, root, name, digest):
    """Reserve exactly once across processes. An incomplete receipt blocks replay."""
    directory = _ledger(folder, root, create=True)
    try:
        try:
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        except FileExistsError:
            raise _Error("This request was already reserved. Check its result before continuing.") from None
        with os.fdopen(fd, "wb", buffering=0) as record:
            record.write(digest.encode() + b"\n")
            os.fsync(record.fileno())
            os.fsync(directory)
            yield record
    finally:
        os.close(directory)


class GitHubTools:
    """Six authenticated reads. Five writes require the native permission UI."""

    def __init__(self, root, closed, approve=None):
        self.tools = []
        self._names = frozenset()
        self._closed = closed
        self._approve = approve if callable(approve) else None
        self._review = threading.Lock()
        if os.name != "posix" or closed.is_set():
            return
        try:
            self.root = Path(root).resolve(strict=True)
            if not self.root.is_dir() or self.root == Path(self.root.anchor):
                return
            self._scope = self._identity()
            self._exe = _program(self.root)
            self._version = _stamp(self._exe)
            self._settings = _settings(self.root)
            # The CLI checks its own connection, both output streams discarded.
            _run(self._exe, ["auth", "status", "--hostname", _HOST], self._settings[0], closed, status=True)
            self._settings = _settings(self.root)
            if self._approve:
                state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
                if not state.is_absolute():
                    state = Path.home() / ".local/state"
                try:
                    self._folder = state.resolve() / "tesolo/github"
                    if _external(self._folder, self.root) != self._folder:
                        self._approve = None
                except (_Error, OSError, RuntimeError):
                    self._approve = None
            if closed.is_set():
                return
            self.tools = [spec for spec in _TOOLS if spec["annotations"]["readOnlyHint"] or self._approve is not None]
            self._names = frozenset(spec["name"] for spec in self.tools)
        except (_Error, OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            return

    def _identity(self):
        info = self.root.stat()
        return info.st_dev, info.st_ino

    def _check(self):
        if self._closed.is_set():
            raise _Error("GitHub tools are closed.")
        if self.root.resolve(strict=True) != self.root or self._identity() != self._scope:
            raise _Error("The selected workspace changed. Reopen the workspace.")
        if (_external(self._exe, self.root) != self._exe or _stamp(self._exe) != self._version
                or _settings(self.root) != self._settings):
            raise _Error("GitHub CLI settings changed. Reconnect your tools.")

    def _api(self, path, body=None):
        self._check()
        args = ["api", "--hostname", _HOST, "--method", "POST" if body is not None else "GET", path]
        if body is not None:
            args += ["--input", "-"]
        output = _run(self._exe, args, self._settings[0], self._closed, body)
        if path.endswith("/dispatches") and not output.strip():
            return None
        try:
            return json.loads(output)
        except (ValueError, RecursionError):
            raise _Error("Invalid GitHub response.") from None

    def _write(self, op, repo, path, body, key):
        if self._approve is None or not self._review.acquire(blocking=False):
            raise _Error("This change requires an available TESolo permission prompt.")
        try:
            name = _digest([str(self.root), op, key])
            digest = _digest([str(self.root), _HOST, "POST", path, body.decode()])
            prior = _lookup(self._folder, self.root, name, digest)
            if prior is not None:
                if op == "repository_dispatch":
                    prior.update(dispatched=True, eventType=json.loads(body)["event_type"])
                elif op == "release_create":
                    prior["tagName"] = json.loads(body)["tag_name"]
                return dict(prior, repository=repo, replayed=True, contentTrust="untrusted")
            target = _verify_repo(repo, self._api("repos/" + repo), op)
            try:
                approved = self._approve(*_preview(self.root, repo, op, path, body, target))
            except Exception:
                approved = False
            if approved is not True:
                raise _Error("GitHub change declined. No change sent.")
            # The review can take time. Re-check the selected repository and
            # use the same immutable request bytes the user just reviewed.
            if target != _verify_repo(repo, self._api("repos/" + repo), op):
                raise _Error("The target changed during review. No change sent.")
            with _reserve(self._folder, self.root, name, digest) as record:
                try:
                    raw = self._api(path, body)
                    if op == "repository_dispatch":
                        if raw is not None:
                            raise _Error("Unexpected event response.")
                        result = dict(repository=repo, eventType=json.loads(body)["event_type"],
                                      dispatched=True, contentTrust="untrusted")
                    else:
                        result = _summary(op, repo, raw, None)
                    # Keep just IDs, never response text, account names, payloads or keys.
                    receipt = {k: result[k] for k in ("id", "issueNumber", "pullNumber") if k in result}
                    record.write(_encode(receipt) + b"\n")
                    os.fsync(record.fileno())
                    return dict(result, replayed=False)
                except (_Error, OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                    raise _Error("GitHub completion uncertain. Check the repository before retrying. "
                                 "This request cannot be replayed automatically.") from None
        finally:
            self._review.release()

    def call(self, name, args):
        try:
            if type(name) is not str or name not in self._names:
                raise _Error("Choose a connected GitHub tool. Changes require the TESolo permission UI.")
            self._check()
            op, repo, path, body, key, limit = _request(name, args)
            if body is not None:
                return _result(self._write(op, repo, path, body, key))
            return _result(_summary(op, repo, self._api(path), limit))
        except _Error as exc:
            return _result(dict(error=str(exc)), error=True)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            return _result(dict(error="GitHub CLI unavailable. Check the workspace and reconnect your tools."),
                           error=True)

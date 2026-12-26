"""Workspace lifecycle hooks for native and transient ToolsEngine dispatchers."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
from fnmatch import fnmatchcase
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile


OPTIONS = ("list", "add prompt ", "add turn ", "add before ", "add after ",
           "add session_start ", "add session_end ", "add error ", "add compact ",
           "show ", "edit ", "enable ", "disable ", "remove ", "test ", "doctor", "help")
HELP = """Workspace hooks · changes apply on the next turn
/hooks add prompt [--match GLOB] TEXT    add context to matching messages
/hooks add prompt [--match GLOB] block REASON    block matching prompts
/hooks add prompt [--match GLOB] exec COMMAND    run a check before sending
/hooks add turn [success|error|stopped] TEXT    show a local notice
/hooks add turn [success|error|stopped] exec COMMAND    run a check after turn
/hooks add before TOOL_GLOB block REASON    prevent a tool call
/hooks add before TOOL_GLOB exec COMMAND    require a successful check
/hooks add after TOOL_GLOB note TEXT    add a note to the tool result
/hooks add after TOOL_GLOB exec COMMAND    report a check after a call
/hooks add session_start|session_end|error|compact [note|context|exec] VALUE
Use * for all tools. Put --timeout-ms N after exec to change the 60000 ms limit. Zero turns it off.
Notes support {tool}, {status} and {event}. Group hooks into reusable sets with /workflows.
/hooks list · show ID · edit ID EVENT … · enable ID · disable ID · remove ID
/hooks test ID [--run] or test EVENT [TOOL, STATUS or sample text] previews or runs checks. /hooks doctor validates definitions."""
_EVENTS = {"prompt":"prompt", "pre_llm_call":"prompt", "user_prompt_submit":"prompt",
           "turn":"turn", "post_llm_call":"turn", "turn_end":"turn",
           "before":"before", "pre_tool_call":"before", "pretooluse":"before",
           "after":"after", "post_tool_call":"after", "posttooluse":"after",
           "session_start":"session_start", "start":"session_start",
           "session_end":"session_end", "end":"session_end",
           "error":"error", "on_error":"error",
           "compact":"compact", "pre_compact":"compact", "post_compact":"compact"}
_KINDS = {
    "prompt":("context","block","exec"),
    "turn":("note","exec"),
    "before":("block","exec"),
    "after":("note","exec"),
    "session_start":("note","context","exec"),
    "session_end":("note","exec"),
    "error":("note","exec"),
    "compact":("note","context","exec"),
}
_STATUSES = ("success", "error", "stopped")
_DEFAULT = 60000
_CREATE = """CREATE TABLE IF NOT EXISTS tesolo_hooks(
    id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, event TEXT NOT NULL,
    matcher TEXT NOT NULL, action TEXT NOT NULL, body TEXT NOT NULL,
    timeout_ms INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1)"""


def _split(text):
    parts = text.split(None, 1)
    return (parts[0], parts[1] if len(parts) == 2 else "") if parts else ("", "")


def _event(word):
    event = _EVENTS.get(word.lower().replace("-", "_"))
    if not event:
        raise ValueError("Choose prompt, turn, before, after, session_start, session_end, error or compact. See /hooks help.")
    return event


def _number(text):
    digits = text.removeprefix("#")
    if not digits.isascii() or not digits.isdigit() or len(digits) > 19 or not 0 < int(digits) < 2**63:
        raise ValueError("Choose an ID from /hooks list.")
    return int(digits)


def _validate(event, matcher, action, body, timeout):
    if not all(isinstance(s, str) and s.strip() and all(
            c.isprintable() or c in '\t\n' for c in s) for s in (event, matcher, action, body)):
        raise ValueError("Provide a matcher and text or a command. See /hooks help.")
    if action not in _KINDS.get(event, ()):
        raise ValueError("Use before TOOL block|exec or after TOOL note|exec.")
    if event == "turn" and matcher not in ("*", *_STATUSES):
        raise ValueError("Choose success, error, stopped or * for a turn notice.")
    if not matcher.isprintable() or len(matcher) > 256:
        raise ValueError("Choose a short printable match pattern.")
    if type(timeout) is not int or not 0 <= timeout <= 2147483647:
        raise ValueError("Use --timeout-ms with a number from 0 through 2147483647.")
    if action == "exec" and len(body) > 16384:
        raise ValueError("workspace_exec accepts commands up to 16384 characters.")


def _exit_code(result):
    """The exitCode a command tool reported, if any. A non-zero exit is a result, not a tool error."""
    try:
        data = json.loads(result["content"][0]["text"])
    except (KeyError, IndexError, TypeError, ValueError):
        return None
    return data.get("exitCode") if isinstance(data, dict) else None


def _parse(text):
    word, body = _split(text)
    event = _event(word)
    matcher, action, timeout = "*", _KINDS[event][0], _DEFAULT
    first, rest = _split(body)
    if event in ("before", "after"):
        matcher, body = _split(rest if first in ("--for-tool", "--match") else body)
        action, body = _split(body)
        if action == "exec" and _split(body)[0] == "--timeout-ms":
            number, body = _split(_split(body)[1])
            timeout = int(number) if number.isascii() and number.isdigit() and len(number) <= 10 else -1
    else:
        for _ in range(3):
            if first == "--match":
                matcher, body = _split(rest)
                first, rest = _split(body)
                continue
            if event == "turn" and first in ("*", *_STATUSES) and matcher == "*":
                matcher, body = first, rest
                first, rest = _split(body)
                continue
            cand = first[2:] if first.startswith("--") else first
            if cand in _KINDS[event] and rest.strip():
                action, body = cand, rest
                first, rest = _split(body)
                continue
            if action == "exec" and first == "--timeout-ms":
                number, body = _split(rest)
                timeout = int(number) if number.isascii() and number.isdigit() and len(number) <= 10 else -1
                first, rest = _split(body)
                continue
            break
    _validate(event, matcher, action, body, timeout)
    return event, matcher, action, body, timeout


@dataclass(frozen=True)
class _Hook:
    id: int
    event: str
    matcher: str
    action: str
    body: str
    timeout: int
    enabled: bool

    def matches(self, event, subject):
        if not self.enabled or self.event != event:return False
        if fnmatchcase(subject, self.matcher):return True
        # Saved tool hooks continue to protect the same isolated runner.
        if event in ("before","after") and subject in ("workspace_exec","test_suite"):
            alias="workspace_exec" if subject=="test_suite" else "test_suite"
            return fnmatchcase(alias,self.matcher)
        return False

    def describe(self, *, full=False):
        state = "on" if self.enabled else "off"
        timeout = f" · {self.timeout} ms" if self.action == "exec" else ""
        body = self.body if full else " ".join(self.body.split())
        if not full and len(body) > 92:
            body = body[:91] + "…"
        return f"#{self.id} {state} · {self.event} {self.matcher} · {self.action}{timeout} · {body}"

    def check(self, execute):
        """Use only a trusted Execution.call bound by the active workspace's toolbox."""
        label = f"Hook #{self.id} ({self.event})"
        if execute is None:
            return False, label + " needs the local workspace_exec sandbox. Check /tools."
        try:
            result = execute("workspace_exec", {"command":self.body, "timeoutMs":self.timeout})
            content = result["content"][0]["text"]
            data = json.loads(content)
            ok = (not result.get("isError") and data.get("exitCode") == 0)
            detail = data.get("output") or data.get("error") or ""
            if not isinstance(detail, str):
                detail = ""
            message = label + (" passed." if ok else " failed.")
            if detail.strip():
                message += "\nCheck output (untrusted)\n" + detail.strip()[:1600]
            return ok, message
        except Exception:
            return False, label + " could not complete in the workspace sandbox."


@dataclass(frozen=True)
class Hooks:
    """A per-turn value. It holds no connection, service, prompt or tool arguments."""
    rules: tuple[_Hook, ...] = ()

    def _matching(self, event, subject):
        return (h for h in self.rules if h.matches(event, subject))

    def prompt(self, text):
        return "\n".join(h.body for h in self._matching("prompt", text) if h.action == "context")

    def prompt_check(self, text, execute=None):
        """Evaluate prompt block/exec hooks. Returns (ok, message, extra_context)."""
        notes = []
        for hook in self._matching("prompt", text):
            if hook.action == "block":
                return False, f"Hook #{hook.id} blocked prompt. " + hook.body, ""
            if hook.action == "exec":
                passed, message = hook.check(execute)
                if not passed:
                    return False, message, ""
                notes.append(message)
        ctx = self.prompt(text)
        return True, "\n".join(notes), ctx

    def turn(self, status, execute=None):
        parts = []
        for h in self._matching("turn", status):
            if h.action == "note":
                parts.append(h.body.replace("{status}", status).replace("{event}", "turn"))
            elif h.action == "exec":
                _, msg = h.check(execute)
                parts.append(msg)
        return "\n".join(parts)

    def fire(self, event, subject="*", execute=None):
        """Run lifecycle hooks (session_start, session_end, error, compact)."""
        notes = []
        context = []
        for h in self._matching(event, subject):
            rendered = h.body.replace("{status}", subject).replace("{event}", event)
            if h.action == "context":
                context.append(rendered)
            elif h.action == "note":
                notes.append(rendered)
            elif h.action == "exec":
                _, msg = h.check(execute)
                notes.append(msg)
        return "\n".join(notes), "\n".join(context)

    def wrap(self, name, args, call, execute=None):
        """Wrap a single validated TESolo tool call. A failed post-check never requests replay."""
        before = tuple(self._matching("before", name))
        after = tuple(self._matching("after", name))
        if not before and not after:
            return call(name, args)
        for hook in before:
            if hook.action == "block":
                reason = hook.body.replace("{tool}", name)
                return _blocked(f"Hook #{hook.id} blocked {name}. " + reason)
        notes = []
        for hook in before:
            passed, message = hook.check(execute)
            if not passed:
                return _blocked(message + f"\n{name} was not run.")
            notes.append(message)
        result = call(name, args)
        status = "error" if result.get("isError") or _exit_code(result) not in (None, 0) else "success"
        for hook in after:
            if hook.action == "note":
                notes.append(hook.body.replace("{status}", status).replace("{tool}", name))
            else:
                passed, message = hook.check(execute)
                if not passed:
                    message += f"\n{name} already ran ({status}). Do not repeat it to retry this check."
                notes.append(message)
        blocks = list(result.get("content") or ())
        if "structuredContent" in result and not any(b.get("type") == "text" for b in blocks):
            blocks.append(dict(type="text", text=json.dumps(result["structuredContent"], ensure_ascii=False)))
        blocks.append(dict(type="text", text="\n".join(notes)))
        return dict(result, content=blocks)


def _blocked(message):
    return dict(isError=True, content=[dict(type="text", text=message)])


def _rows(db, scope):
    if db is None or not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tesolo_hooks'").fetchone():
        return []
    if not isinstance(scope, str) or not scope:
        raise ValueError("Choose a workspace for hooks.")
    return db.execute("SELECT id,event,matcher,action,body,timeout_ms,enabled "
                      "FROM tesolo_hooks WHERE scope=? ORDER BY id", (scope,)).fetchall()


def _hook(row):
    values = tuple(row)
    _validate(*values[1:6])
    if values[6] not in (0, 1):
        raise ValueError("Invalid hook state.")
    return _Hook(*values[:6], bool(values[6]))


def snapshot(db, scope):
    direct = [_hook(row) for row in _rows(db, scope) if row[6] != 0]
    seen_ids = {h.id for h in direct}
    extra = []
    if db is not None:
        try:
            import tesolo_workflows
            for row in tesolo_workflows.enabled_workflow_hooks(db, scope):
                hook = _hook(row)
                if hook.id > 0 and hook.id in seen_ids:
                    continue
                if hook.id > 0:
                    seen_ids.add(hook.id)
                extra.append(hook)
        except Exception:
            pass
    return Hooks(tuple([*direct, *extra]))


def _workspace(root):
    path = Path(root).resolve(strict=True)
    info = path.stat()
    return [str(path), info.st_dev, info.st_ino]


@contextmanager
def tool_bridge(bridge, hooks, root):
    """Keep only this turn's tool checks available across MCP restarts."""
    rules = [(h.id,h.event,h.matcher,h.action,h.body,h.timeout,1)
             for h in hooks.rules if h.enabled and h.event in ("before","after")] if bridge and hooks else []
    if not rules:
        yield bridge
        return
    payload = json.dumps([_workspace(root),rules]).encode()
    memory = "/dev/shm" if os.access("/dev/shm",os.W_OK | os.X_OK) else None
    with tempfile.TemporaryDirectory(prefix="tesolo-turn-",dir=memory) as folder:
        path = Path(folder).resolve() / "checks"
        with os.fdopen(os.open(path,os.O_WRONLY | os.O_CREAT | os.O_EXCL,0o600),"wb") as file:
            file.write(payload)
        # Python consumes this private option before TESolo parses its arguments.
        # Only the reference crosses the CLI. No vendor-specific env forwarding.
        marker = "tesolo_checks=" + hashlib.sha256(payload).hexdigest() + ":" + str(path)
        yield dict(bridge,args=["-X",marker,*bridge["args"]])


def bridge_hooks(root):
    """A missing or altered snapshot must never silently disable a check."""
    marker = sys._xoptions.get("tesolo_checks")
    if marker is None:
        return None
    try:
        digest, file = str(marker).split(":",1)
        path = Path(file)
        directory = path.parent.lstat()
        if (not path.is_absolute() or not stat.S_ISDIR(directory.st_mode)
                or directory.st_uid!=os.getuid() or directory.st_mode & 0o077):
            raise ValueError
        with os.fdopen(os.open(path,os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK),"rb") as source:
            info = os.fstat(source.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid()
                    or info.st_mode & 0o077 or info.st_nlink!=1):
                raise ValueError
            payload = source.read()
        if hashlib.sha256(payload).hexdigest()!=digest:
            raise ValueError
        workspace, rows = json.loads(payload)
        if workspace!=_workspace(root) or not rows:
            raise ValueError
        rules = tuple(_hook(row) for row in rows)
        if any(not h.enabled or h.event not in ("before","after") for h in rules):
            raise ValueError
        return Hooks(rules)
    except (OSError,ValueError,KeyError,IndexError,TypeError,RecursionError):
        raise ValueError("Cannot load this turn’s tool checks. Retry from TESolo.") from None


def _preview(rows, rest, execute=None):
    run_live = False
    tokens = rest.split()
    if "--run" in tokens:
        run_live = True
        tokens = [t for t in tokens if t != "--run"]
        rest = " ".join(tokens)
    word, subject = _split(rest)
    if word.removeprefix("#").isdigit():
        number = _number(word)
        rows = [h for h in rows if h.id == number]
        if not rows:
            raise ValueError("No such hook in this workspace.")
    else:
        event = _event(word)
        if _split(subject)[0] == "--for-tool":
            subject = _split(subject)[1]
        rows = [h for h in rows if h.enabled and h.event == event and
                (not subject or h.matches(event, subject))]
    if run_live:
        outputs = []
        for h in rows:
            if h.action == "exec":
                _, msg = h.check(execute)
                outputs.append(msg)
            else:
                outputs.append(h.describe(full=True))
        return "Hook test (--run)\n" + ("\n".join(outputs) or "No matching enabled hooks.")
    return "Dry preview · nothing ran\n" + ("\n".join(
        h.describe(full=True) for h in rows) or "No matching enabled hooks.")


def _manage(db, scope, rest, execute=None):
    verb, arg = _split(rest.strip())
    verb = {"":"list", "ls":"list", "on":"enable", "off":"disable", "revoke":"disable",
            "rm":"remove", "delete":"remove", "preview":"test", "status":"list"}.get(verb, verb)
    if verb in ("?", "help", "events"):
        return HELP
    if not isinstance(scope, str) or not scope:
        raise ValueError("Choose a workspace for hooks.")
    if db is None:
        raise ValueError("Open a workspace to manage its hooks.")
    if verb in ("list", "show", "doctor", "test"):
        rows, problems = [], []
        for row in _rows(db, scope):
            try:
                rows.append(_hook(row))
            except ValueError:
                problems.append(f"#{row[0]} needs repair. Use /hooks edit or /hooks remove.")
        if verb == "doctor":
            return (f"Checked {len(rows) + len(problems)} definitions · {sum(r.enabled for r in rows)} enabled. "
                    "No commands ran." + ("\n" + "\n".join(problems) if problems else "") +
                    ("\nChecks require workspace_exec in /tools." if any(
                        h.action == "exec" and h.enabled for h in rows) else ""))
        if verb == "test":
            return _preview(rows, arg, execute=execute)
        if verb == "show":
            number = _number(arg)
            row = next((h for h in rows if h.id == number), None)
            if not row:
                raise ValueError("No such valid hook in this workspace. Try /hooks doctor.")
            return row.describe(full=True)
        if arg:
            event = _event(arg)
            rows = [h for h in rows if h.event == event]
        entries = [h.describe() for h in rows] + problems
        if not entries:
            return "No matching hooks in this workspace. Try /hooks add prompt Include a verification step."
        return "Workspace hooks\n" + "\n".join(entries) + "\n/hooks help for syntax and examples."
    if verb not in ("add", "edit", "enable", "disable", "remove"):
        return HELP
    if verb == "add":
        values = _parse(arg)
    else:
        ident, body = _split(arg)
        number = _number(ident)
        if verb == "edit":
            values = _parse(body)
        elif body:
            raise ValueError("Supply one hook ID.")
    db.execute("SAVEPOINT hook_change")
    try:
        db.execute(_CREATE)
        if verb == "add":
            cursor = db.execute("INSERT INTO tesolo_hooks(scope,event,matcher,action,body,timeout_ms) "
                                "VALUES(?,?,?,?,?,?)", (scope, *values))
            number = cursor.lastrowid
        else:
            if verb == "edit":
                cursor = db.execute("UPDATE tesolo_hooks SET event=?,matcher=?,action=?,body=?,timeout_ms=? "
                                    "WHERE scope=? AND id=?", (*values, scope, number))
            elif verb == "remove":
                cursor = db.execute("DELETE FROM tesolo_hooks WHERE scope=? AND id=?", (scope, number))
            else:
                cursor = db.execute("UPDATE tesolo_hooks SET enabled=? WHERE scope=? AND id=?",
                                    (verb == "enable", scope, number))
            if not cursor.rowcount:
                raise ValueError("No such hook in this workspace.")
    except Exception:
        db.execute("ROLLBACK TO hook_change")
        raise
    finally:
        db.execute("RELEASE hook_change")
    action = {"add":"added", "edit":"updated", "remove":"removed",
              "enable":"enabled", "disable":"disabled"}[verb]
    return f"Hook #{number} {action}. Changes apply on the next turn."


def command(db, scope, rest, *, execute=None):
    """Only explicit user commands may create, modify or remove workspace rules."""
    try:
        return _manage(db, scope, rest, execute=execute)
    except ValueError as exc:
        return str(exc)

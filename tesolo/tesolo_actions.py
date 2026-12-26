"""Local TESolo commands. Only explicit user input can file, branch or stage an image."""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import sqlite3
import stat
import subprocess
import sys

from tesolo_model_handoff import handoff, speaker
from tesolo_providers import native_input
import tesolo_workflows
import tesolo_hooks


KINDS = ("request", "task", "ask")
SCOPES = {
    "global": "all chats in this workspace on this client",
    "session": "this running session",
    "tree": "this chat and its branches",
    "thread": "this chat only",
}
FILING = {"/" + kind + ("" if scope == "global" else scope): (kind, scope)
          for kind in KINDS for scope in SCOPES}
LISTS = {"/" + kind + "s": kind for kind in KINDS}
COMMANDS = ("/interrupt", "/move ", "/copy", "/copy code", "/copy all",
            "/workflows", *("/workflows "+item for item in tesolo_workflows.OPTIONS),
            "/hooks", *("/hooks "+item for item in tesolo_hooks.OPTIONS),
            "/resume", "/rename ", "/files",
            "/messages", "/messages page ", "/fork", "/fork undo",
            "/queue remove ", "/queue clear", "/queue -- ",
            "/attach ", "/mention ", "/rewind ", "/cloud ",
            *(key + " " for key in FILING), *LISTS)
HELP = (
    ("Hooks", "/hooks lists your workspace rules. /hooks help shows prompt, turn and tool events. /hooks test previews a rule."),
    ("Workflows", "/workflows lists saved steps. Use /workflows add NAME prompt => prompt to save a sequence and /workflows run NAME to send it in order. /queue shows pending steps."),
    ("Saved chats", "/rename NAME labels this chat. /resume lists chats, /resume #1 opens the first one. Use /resume page 2 for older entries. No message is sent."),
    ("Browse", "/files lists this folder. /files #1 opens a folder or inserts a file path in your draft. /files .. goes up one level. /files page 2 shows more."),
    ("Interrupt", "/interrupt stops the active turn and keeps the chat."),
    ("Queue", "/queue MESSAGE sends now when idle or after the current turn. /queue lists positions. Use /queue edit N to open a draft, /queue edit N TEXT to replace it or /queue remove N to drop it."),
    ("Held drafts", "/queue clear clears the current queue. Drafts held after a stop or a chat change stay separate. Review them with /queue edit or discard them with /queue clear held."),
    ("Clipboard", "/copy copies the last reply. /copy code copies the latest code block. /copy all copies the conversation."),
    ("Messages", "/messages lists the latest completed messages. /messages page 1 shows the oldest page. /messages N copies that numbered message."),
    ("Branches", "/fork continues from the last completed reply in a separate chat. /fork undo returns to the previous chat. The new branch is saved after its first reply."),
    ("Files", "/mention PATH inserts a path. /attach PATH stages an image. Remove its marker to leave it out. /attach clear removes staged images."),
    ("History", "/rewind lists your messages. /rewind N opens a branch with that draft. /rewind undo returns to the original chat."),
    ("Reporting", "/move lists chat IDs. /move ID changes which chat passes down tree entries. /move root detaches. /move undo restores the previous parent."),
    ("Cloud", "/cloud [--workers 1|5|10|25] [--] [request] drafts a plan for review. It starts no workers."),
    ("Requests", "/Request saves a standing instruction, /Task saves work and /Ask saves a question. Each stays within this workspace and client."),
    ("Scope", "Add Session, Tree or Thread to any of these, for example /TaskTree, /AskSession or /RequestThread."),
    ("Records", "/requests, /tasks and /asks show local records. Use /tasks done T01, /tasks archived or /tasks restore T01."),
    ("Goal records", "/goal R1234 finish the tests also records a task for that request in this chat. /tasks shows it. /goal clear leaves the task available for review."),
)


def _queue_text(app, text):
    # Local commands stay in the composer. Explicit CLI input keeps its marker.
    if native_input(text) is not None:
        if not getattr(app,"provider",None):
            raise ValueError("Native commands require a CLI chat.")
        return text
    if re.match(r"^/[a-zA-Z][\w.-]*(?:\s|$)", text):
        raise ValueError("Run slash commands directly in the composer.")
    if not text.strip():
        raise ValueError("Add the message after /queue.")
    return text


def queue_command(app, rest):
    """Operate on drafts in display order without reactivating any paused work."""
    waiting, held = app.waiting, app.held_drafts
    text = rest.strip()
    if not text:
        if not (held or waiting):
            app.notify("No follow-ups queued.")
            return
        # Older chats may contain private text. Only reveal it in the composer.
        rows = [f"{i}  Held draft · /queue edit {i}" for i in range(1, len(held)+1)]
        status = "Queued" if app.turn else "Paused"
        for i, message in enumerate(waiting, len(held)+1):
            words = " ".join(message.split())
            preview = words[:159]+"…" if len(words)>160 else words
            rows.append(f"{i}  {status} · {preview}")
        app.add("Queue", "\n".join(rows))
        app.notify("Use /queue edit N or /queue remove N.")
        return
    parts = text.split(None, 2)
    op = parts[0].lower()
    if op == "clear":
        target = " ".join(parts[1:]).lower()
        if target not in ("", "held", "all"):
            raise ValueError("Use /queue clear, /queue clear held or /queue clear all.")
        cleared = 0
        if target != "held":
            cleared += len(waiting)
            waiting.clear()
        if target:
            cleared += len(held)
            held.clear()
        remaining = f" {len(held)} held for review." if held else ""
        app.notify(f"Cleared {cleared} message{'s' if cleared != 1 else ''}."+remaining)
        return
    if op == "move":
        if len(parts) != 3 or not re.fullmatch(r"[1-9][0-9]{0,17}", parts[1]) or not re.fullmatch(r"[1-9][0-9]{0,17}", parts[2]):
            raise ValueError("Use /queue move FROM TO with positions shown by /queue.")
        src_n, dst_n = int(parts[1]), int(parts[2])
        total = len(held) + len(waiting)
        if src_n > total or dst_n > total:
            raise ValueError("Choose positions shown by /queue.")
        if (src_n <= len(held)) != (dst_n <= len(held)):
            raise ValueError("Reorder within held drafts or within queued messages.")
        items, si, di = (held, src_n - 1, dst_n - 1) if src_n <= len(held) else (waiting, src_n - len(held) - 1, dst_n - len(held) - 1)
        item = items.pop(si)
        items.insert(di, item)
        app.notify(f"Moved message {src_n} to position {dst_n}.")
        return
    if op in ("edit","remove"):
        if len(parts)==1 and op=="edit":
            if not (held or waiting):
                app.notify("No unsent drafts.")
                return
            number = 1
        else:
            if (len(parts)<2 or (op=="remove" and len(parts)!=2)
                    or not re.fullmatch(r"[1-9][0-9]{0,17}",parts[1])):
                raise ValueError("Use /queue edit N [new text] or /queue remove N.")
            number = int(parts[1])
        if number > len(held)+len(waiting):
            raise ValueError("Choose a position shown by /queue.")
        items, index = (held,number-1) if number<=len(held) else (waiting,number-len(held)-1)
        if op=="remove":
            items.pop(index)
            app.notify(f"Removed message {number}.")
        elif len(parts)==3:
            items[index] = _queue_text(app, parts[2])
            state = "held for review" if items is held else "queued" if app.turn else "paused"
            app.notify(f"Updated message {number} · {state}.")
        else:
            draft = items.pop(index)
            previous = getattr(app, "saved_draft", None)
            if previous:
                held.append(previous[0])
                app.saved_draft = None
            app.editing_queue = (items is held, index, draft)
            note = "Previous draft held. " if previous else ""
            app.notify(note + ("Review draft. Enter queues it, Esc restores it." if app.turn else "Review draft. Enter sends it, Esc restores it."))
            return draft
        return
    message = _queue_text(app, text[2:].lstrip() if op=="--" else text)
    if getattr(app,"editor",None) or app.controls.job:
        raise ValueError("Finish the current command before queuing a message.")
    if app.turn or waiting:
        waiting.append(message)
        if app.turn:
            app.notify(f"Queued {len(waiting)} for after this turn. /unqueue removes the last.")
        elif getattr(app, "retry_needs_fresh", False):
            app.notify("Queue paused. /queue edit reviews drafts. Completed actions may repeat if you resend.")
        else:
            app.notify("Queue paused. Send the prompt again to continue, or /queue edit to review.")
        return
    app.begin(message)


def _folder(app):
    workspace = getattr(app, "workspace", None)
    agent = getattr(app, "agent", None)
    return Path(getattr(app,"tool_root",None) or getattr(agent, "cwd", None) or
                getattr(workspace, "root", None) or Path.cwd()).resolve()


def _domain(app):
    """Keep context separate even when two clients resume the same archive ID."""
    if app.provider:
        route = [app.provider, app.agent.command]
        login = getattr(app.agent, "login", None)
        if login and login.source != "CLI":
            route.append(login.binding)
    elif getattr(app, "rental", None):
        route = ["rental", app.rental.port, app.rental.model]
    elif getattr(app, "direct", None):
        route = ["direct", app.direct.base_url, app.direct.model]
    else:
        route = ["local", getattr(app, "port", None)]
    scope = [str(_folder(app)), *route]
    return hashlib.sha256(json.dumps(scope).encode()).hexdigest()


def _database(path):
    if path:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_nlink != 1):
                raise ValueError("Use a private local file for TESolo records.")
        finally:
            os.close(fd)
    db = sqlite3.connect(path or ":memory:", timeout=2)
    db.row_factory = sqlite3.Row
    db.executescript("""
        PRAGMA temp_store = MEMORY;
        PRAGMA trusted_schema = OFF;
        CREATE TABLE IF NOT EXISTS chats (
            domain TEXT, chat TEXT, parent TEXT, previous TEXT, PRIMARY KEY(domain, chat));
        CREATE TABLE IF NOT EXISTS saved_chats (
            chat TEXT PRIMARY KEY, workspace TEXT NOT NULL, label TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS numbers (
            domain TEXT, kind TEXT, n INTEGER, PRIMARY KEY(domain, kind));
        CREATE TABLE IF NOT EXISTS records (
            domain TEXT, kind TEXT, id TEXT, scope TEXT, chat TEXT, body TEXT, active INTEGER,
            PRIMARY KEY(domain, id));
        CREATE TABLE IF NOT EXISTS goal_links (
            domain TEXT, task TEXT, request_id TEXT, PRIMARY KEY(domain, task));
        CREATE TEMP TABLE current_session AS SELECT * FROM records WHERE 0;
        CREATE TEMP VIEW visible AS SELECT * FROM records UNION ALL SELECT * FROM current_session;
    """)
    return db


def _ancestors(db, domain, chat):
    return {row[0] for row in db.execute("""
        WITH RECURSIVE ancestors(id) AS (
            SELECT ? UNION
            SELECT parent FROM chats JOIN ancestors ON chat = ancestors.id
            WHERE domain = ? AND parent IS NOT NULL)
        SELECT id FROM ancestors
    """, (chat, domain))}


def _entries(db, domain, chat, kind=None, active=True):
    if db is None:
        return []
    ancestors = _ancestors(db, domain, chat)
    rows = db.execute("""SELECT v.*, g.request_id FROM visible AS v
                         LEFT JOIN goal_links AS g ON (v.domain = g.domain AND v.id = g.task)
                         WHERE v.domain = ? AND active = ?
                         AND (? IS NULL OR kind = ?) ORDER BY kind, length(id), id""",
                      (domain, int(active), kind, kind))
    return [r for r in rows if r["scope"] in ("global", "session") or r["chat"] == chat
            or (r["scope"] == "tree" and r["chat"] in ancestors)]


def _table(scope):
    return "current_session" if scope == "session" else "records"


def _insert_record(db, domain, chat, kind, scope, text):
    db.execute("""INSERT INTO numbers VALUES(?,?,1)
                  ON CONFLICT(domain,kind) DO UPDATE SET n = n+1""", (domain,kind))
    number = db.execute("SELECT n FROM numbers WHERE domain=? AND kind=?", (domain,kind)).fetchone()[0]
    code = f"{kind[0].upper()}{number:02d}"
    db.execute(f"INSERT INTO {_table(scope)} VALUES(?,?,?,?,?,?,1)",
               (domain, kind, code, scope, chat, text))
    return code


def _file(db, domain, chat, app, name, rest):
    kind, scope = FILING[name]
    if not rest or "\0" in rest:
        raise ValueError(f"Use {name} followed by the {kind} text.")
    with db:
        db.execute("BEGIN IMMEDIATE")
        code = _insert_record(db, domain, chat, kind, scope, rest)
    app.add(kind.title(), f"{code} saved for {SCOPES[scope]}. /{kind}s shows your entries.")


def _records(db, domain, chat, app, name, rest):
    kind = LISTS[name]
    parts = rest.lower().split()
    if not parts or parts == ["archived"]:
        rows = _entries(db, domain, chat, kind, active=not parts)
        text = "\n".join(f"{r['id']} · {r['scope']}   " +
                         (f"{r['request_id']} · " if r["request_id"] else "") + r["body"] for r in rows)
        app.add(kind.title()+"s", text or "No matching entries here.")
        return
    if len(parts) != 2 or parts[0] not in ("archive", "done", "restore"):
        raise ValueError(f"Use {name} [archived] or {name} archive|restore ID.")
    action, code = parts[0], parts[1].upper()
    restore = action == "restore"
    with db:
        db.execute("BEGIN IMMEDIATE")
        rows = _entries(db, domain, chat, kind, active=not restore)
        row = next((r for r in rows if r["id"] == code), None)
        if not row:
            raise ValueError(f"Check the entry ID with {name} or {name} archived.")
        db.execute(f"UPDATE {_table(row['scope'])} SET active=? WHERE domain=? AND id=?",
                   (int(restore), domain, code))
    app.notify(f"{code} restored." if restore else f"{code} archived. {name} restore {code} brings it back.")


def _move(db, domain, chat, app, rest):
    with db:
        db.execute("BEGIN IMMEDIATE")
        rows = {r["chat"]:r for r in db.execute("SELECT * FROM chats WHERE domain=? ORDER BY rowid", (domain,))}
        current = rows[chat]
        if not rest:
            lines = [f"This chat   {chat}", "Reports to   " + (current["parent"] or "root")]
            lines.extend("  " + key for key in rows if key != chat)
            lines.append("Use /move ID to inherit that chat’s tree entries, or /move root to detach.")
            app.add("Reporting", "\n".join(lines))
            return
        target = rest.lower()
        if target == "undo":
            target = current["previous"]
            if target is None:
                raise ValueError("This chat has no previous move.")
        parent = None if target == "root" else target
        if parent is not None:
            if parent not in rows:
                raise ValueError("Choose a chat listed by /move in this workspace and client.")
            if chat in _ancestors(db, domain, parent):
                raise ValueError("Choose a parent outside this chat’s own branches.")
        if current["parent"] == parent:
            raise ValueError("This chat already reports there.")
        db.execute("UPDATE chats SET previous=COALESCE(parent,'root'), parent=? WHERE domain=? AND chat=?",
                   (parent, domain, chat))
    app.notify(("Reports to "+parent+"." if parent else "Detached from the tree.")+" /move undo reverses this.")


def _clipboard(text):
    data = text.encode("utf-8")
    candidates = []
    if sys.platform == "darwin":
        candidates.append(["pbcopy"])
    if os.environ.get("WAYLAND_DISPLAY"):
        candidates.append(["wl-copy"])
    if os.environ.get("DISPLAY"):
        candidates += [["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]]
    for command in candidates:
        if not shutil.which(command[0]):
            continue
        try:
            subprocess.run(command, input=data, check=True, timeout=3,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return "Copied to the clipboard."
        except (OSError, subprocess.SubprocessError):
            continue
    if sys.stdout.isatty() and os.environ.get("TERM") != "dumb":
        sys.stdout.write("\033]52;c;" + base64.b64encode(data).decode("ascii") + "\a")
        sys.stdout.flush()
        return "Sent to the terminal clipboard. Enable OSC 52 if paste is unavailable."
    raise ValueError("Use a clipboard-enabled terminal or a local clipboard helper.")


def _copy(app, mode):
    messages = list(app.book.messages)
    if app.turn and app.answer:
        messages.extend(({"role":"user", "content":app.active_prompt}, {"role":"assistant", "content":app.answer}))
    if mode == "all" and messages:
        return "\n\n---\n\n".join(("You" if m["role"] == "user" else "TESolo") + "\n" + m["content"]
                                   for m in messages if m["role"] in ("user", "assistant"))
    if mode not in ("", "last", "all", "code"):
        raise ValueError("Use /copy, /copy code or /copy all.")
    for message in reversed(messages):
        if message["role"] != "assistant" or not message["content"].strip():
            continue
        if mode != "code":
            return message["content"]
        blocks = re.findall(r"(?ms)^ {0,3}(`{3,}|~{3,})[^\n]*\n(.*?)(?:^ {0,3}\1[ \t]*$|\Z)",
                            message["content"])
        if blocks:
            return blocks[-1][1].rstrip("\n")
    raise ValueError("No fenced code block in this chat." if mode == "code" else "No reply to copy yet.")


def _messages(app,rest,clipboard):
    # Index only completed turns, so the number still means the same thing
    # after a new reply arrives. Never include tool output or UI notifications.
    items=[item for item in app.book.messages if item.get("role") in ("user","assistant")
           and isinstance(item.get("content"),str)]
    if not items:
        app.notify("No completed messages in this chat.")
        return
    page_size=20
    pages=(len(items)+page_size-1)//page_size
    if re.fullmatch(r"[1-9][0-9]{0,15}",rest):
        n=int(rest)
        if n>len(items):
            raise ValueError("Choose a message number shown by /messages.")
        app.notify(clipboard(items[n-1]["content"]) or f"Copied message {n}.")
        return
    match=re.fullmatch(r"page\s+([1-9][0-9]{0,15})",rest,re.I)
    if rest and not match:
        raise ValueError("Use /messages, /messages N or /messages page N.")
    page=int(match[1]) if match else pages
    if page>pages:
        raise ValueError(f"Choose a page from 1 through {pages}.")
    start=(page-1)*page_size
    rows=[f"Page {page}/{pages} · /messages N copies one message."]
    if pages>1:
        rows.append("Use /messages page N to browse earlier or later messages.")
    for n,item in enumerate(items[start:start+page_size],start+1):
        role="You" if item["role"]=="user" else "TESolo"
        text=" ".join(item["content"].split())
        preview=text if len(text)<=80 else text[:79]+"…"
        rows.append(f"{n}  {role}  {preview}")
    app.add("Messages","\n".join(rows))


def _cloud(rest):
    workers = 5
    match = re.match(r"--workers(?:\s+|=)(1|5|10|25)(?:\s+|$)", rest, re.I)
    if match:
        workers = int(match[1])
        rest = rest[match.end():]
    if re.match(r"--(?:\s|$)", rest):
        rest = rest[2:].lstrip()
    elif rest.startswith("--"):
        raise ValueError("Use /cloud [--workers 1|5|10|25] [--] [request].")
    if "\0" in rest or len(rest.encode("utf-8")) > 16384:
        raise ValueError("Keep the cloud request within 16 KiB and remove NUL characters.")
    objective = rest or "Use the current unfinished objective. If there is none, ask what to work on."
    return (f"Plan cloud work for up to {workers} workers, with at most {min(workers,5)} submissions at once. "
            "Check for existing work before proposing new tasks. Explain what each worker would receive "
            "and any costs. Wait for explicit approval before starting workers, sharing data or spending money. "
            "Keep task IDs, reconcile uncertain submissions before retrying and verify results locally.\n\n"
            + objective)


IMAGE_EXTENSIONS = {".png", ".gif", ".jpg", ".jpeg", ".webp"}


def _image(path):
    if path.suffix.lower() not in IMAGE_EXTENSIONS:
        raise ValueError("Choose a PNG, JPEG, GIF or WebP image.")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode):
            raise ValueError("Choose a regular image file.")
        # Validate the header before loading an arbitrary local file into
        # memory. A renamed disk image must not become a giant chat request.
        header = stream.read(16)
        if not header.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"GIF87a", b"GIF89a", b"RIFF")):
            raise ValueError("Choose a PNG, JPEG, GIF or WebP image.")
        stream.seek(0)
        try:
            raw = stream.read(before.st_size+1)
        except (MemoryError, OverflowError):
            raise ValueError("Select an image that fits in memory.") from None
        after = os.fstat(fd)
    if before.st_mtime_ns != after.st_mtime_ns or len(raw) != before.st_size:
        raise ValueError("This file changed while it was being read. Attach it again.")
    if raw.startswith(b"\x89PNG\r\n\x1a\n") and raw[12:16] == b"IHDR" and raw[-8:-4] == b"IEND":
        mime = "image/png"
    elif raw.startswith(b"\xff\xd8\xff") and raw.endswith(b"\xff\xd9"):
        mime = "image/jpeg"
    elif raw.startswith((b"GIF87a", b"GIF89a")) and raw.endswith(b";"):
        mime = "image/gif"
    elif raw.startswith(b"RIFF") and raw[8:12] == b"WEBP" and len(raw) == int.from_bytes(raw[4:8], "little")+8:
        mime = "image/webp"
    else:
        raise ValueError("This file does not look like a complete PNG, JPEG, GIF or WebP image.")
    return mime, base64.b64encode(raw).decode("ascii")


class _Insertion(str):
    """An editable draft with a cursor position after the inserted reference."""
    cursor: int


def _insert(app, text):
    draft, cursor = getattr(app, "saved_draft", None) or ("", 0)
    app.saved_draft = None
    if cursor and not draft[cursor-1].isspace():
        text = " " + text
    tail = draft[cursor:]
    if not tail or not tail[0].isspace():
        text += " "
    result = _Insertion(draft[:cursor] + text + tail)
    result.cursor = cursor + len(text) + int(tail.startswith(" "))
    return result


class _Branch:
    """Only commit the retained prefix when the new branch gets its first reply."""
    def __init__(self, archive, before, domain):
        self.archive = archive
        self.before = list(before)
        self.domain = domain

    def __getattr__(self, name):
        return getattr(self.archive, name)

    @property
    def messages(self):
        return self.before + self.archive.messages

    @property
    def provider(self):
        return self.archive.provider

    @provider.setter
    def provider(self, saved):
        self.archive.provider = saved

    def append(self, user, answer, save=True, provider=None, *, prefix=()):
        before, self.before = self.before, []
        self.archive.append(user, answer, save=save, provider=provider, prefix=[*before, *prefix])

    def replace_messages(self, messages):
        self.archive.replace_messages(messages)
        self.before = []


class Moved(_Branch):
    """A chat that goes on with another model. A CLI agent gets the conversation as text once."""
    def __init__(self, archive, before, domain, voices):
        super().__init__(archive, before, domain)
        self.voices = voices             # (first message, model) in order
        self.unseen = list(before)
        self.carrier = None              # the last turn that took the text along

    def handoff(self, app, turn):
        last = self.carrier
        if last is not None and (last.complete or turn.thread and last.sent
                                 and (last.answer or last.reported_tool)):
            self.unseen = []             # the agent has answered with it
        if not self.unseen:
            return ""
        self.carrier = turn
        return handoff(self.unseen, speaker(self.voices, len(self.unseen)-1), voices=self.voices,
                       name=getattr(app, "chat_label", ""), folder=str(_folder(app)),
                       active=app.controls.cycles.running())


def _render_book(app):
    app.transcript = [("You" if m["role"] == "user" else "TESolo", m["content"]) for m in app.book.messages]
    app.history = [m["content"] for m in app.book.messages if m["role"] == "user"]
    app.history_index = len(app.history)
    app.saved_draft = None
    app.redraw = True


class Actions:
    """One per app. Neither queued work nor a model can file commands here."""
    def __init__(self, home, *, clipboard=None):
        self.path = Path(home) / "actions.sqlite3" if home is not None else None
        self.clipboard = clipboard or _clipboard
        self.stores = {}
        self.origins = {}
        self.current = None
        self.picks = {}
        self.images = {}
        self.indexed = None

    def close(self):
        for db in self.stores.values():
            db.close()
        self.stores.clear()
        self.origins.clear()
        self.images.clear()
        self.picks.clear()
        self.current = None

    def _scope(self, app):
        key = (_domain(app), app.book.id)
        if self.current != key:
            self.images.clear()
            self.picks.clear()
            self.current = key
        return key

    def _store(self, app, *, create=True):
        local = app.book.root is None or self.path is None
        if local not in self.stores:
            if not create and (local or not self.path.exists()):
                return None
            self.stores[local] = _database(None if local else self.path)
        db = self.stores[local]
        if create:
            with db:
                db.execute("INSERT OR IGNORE INTO chats(domain,chat) VALUES(?,?)", self._scope(app))
        return db

    def _hooks_db(self, app):
        """Read workspace hooks even for ephemeral chats when an on-disk store exists."""
        db = self._store(app, create=False)
        if db is not None:
            return db
        if self.path is not None and self.path.exists():
            if False not in self.stores:
                self.stores[False] = _database(self.path)
            return self.stores[False]
        return None

    def _hook_executor(self, app):
        ws = getattr(app, "workspace", None)
        if ws is None:
            return None
        if getattr(ws, "scoped", False) and getattr(ws, "native_files", None) is not None and hasattr(ws.native_files, "execute_hook"):
            return ws.native_files.execute_hook
        ex = getattr(ws, "execution", None)
        if ex is not None and getattr(ex, "tools", None):
            return ex.call
        if hasattr(ws, "_hook_check"):
            return ws._hook_check
        return None
    @staticmethod
    def _workspace_key(app):
        return hashlib.sha256(os.fsencode(_folder(app))).hexdigest()

    def check_resume(self, app, chat):
        """Validate the index before opening a transcript, including at startup."""
        if self.path is None:
            return
        db = self.stores.get(False)
        temporary = db is None
        try:
            if temporary:
                if not self.path.exists():
                    return  # Legacy transcripts predate the workspace index.
                db = _database(self.path)
            row = db.execute("SELECT workspace FROM saved_chats WHERE chat=?", (chat,)).fetchone()
            if (row is not None and row[0]==self._workspace_key(app)
                    and getattr(app,"local_gpu",False) and app.args.port is None):
                # A bare --resume must not silently select Desktop for a
                # conversation indexed under a different GPU endpoint.
                other=db.execute("SELECT 1 FROM chats WHERE chat=? AND domain<>? LIMIT 1",
                                 (chat,_domain(app))).fetchone()
                if other:
                    raise ValueError("This chat used another GPU. Select its GPU explicitly before resuming.")
        except (OSError, sqlite3.Error):
            raise ValueError("Cannot verify the saved chat workspace. Check your TESolo state folder.") from None
        finally:
            if temporary and db is not None:
                db.close()
        if row is not None and row[0] != self._workspace_key(app):
            raise ValueError("Chat belongs to another workspace. Use /workspace PATH or --workspace PATH.")

    def index_chat(self, app):
        """Remember where an archive was saved. Keep prompts and titles separate."""
        key = (app.book.id, self._workspace_key(app))
        if self.indexed == key or app.book.root is None:
            return True
        try:
            db = self._store(app)
            with db:
                db.execute("INSERT OR IGNORE INTO saved_chats(chat,workspace) VALUES(?,?)", key)
            self.indexed = key
            return True
        except (OSError, ValueError, sqlite3.Error):
            return False

    def title(self, app):
        if app.book.root is None:
            return ""
        try:
            db = self._store(app, create=False)
            if db is None:
                return ""
            row = db.execute("SELECT label FROM saved_chats WHERE chat=? AND workspace=?",
                             (app.book.id,self._workspace_key(app))).fetchone()
            if row and isinstance(row[0],str) and row[0].isprintable():
                return row[0]
        except (OSError, ValueError, sqlite3.Error):
            pass
        return ""

    def _rename(self, app, value):
        if not value or not value.isprintable():
            raise ValueError("Use /rename followed by a one-line name.")
        if app.book.root is not None:
            db = self._store(app)
            with db:
                changed = db.execute("""INSERT INTO saved_chats(chat,workspace,label) VALUES(?,?,?)
                    ON CONFLICT(chat) DO UPDATE SET label=excluded.label
                    WHERE saved_chats.workspace=excluded.workspace""",
                    (app.book.id,self._workspace_key(app),value))
                if changed.rowcount != 1:
                    raise ValueError("Chat belongs to another workspace. Use /workspace PATH before renaming.")
        app.chat_label=value
        app.notify("Chat named " + value)

    def carry(self, app, domain, chat):
        """Entries of this chat stay in force when it goes on with another model."""
        new_domain, new_chat = _domain(app), app.book.id
        if self.current == (domain, chat):
            self.current = (new_domain, new_chat)     # images staged for the next message stay
        db = self._store(app, create=False)
        if db is None or (domain, chat) == (new_domain, new_chat):
            return
        rows = _entries(db, domain, chat)
        if not rows:
            return
        self._store(app)
        with db:
            db.execute("BEGIN IMMEDIATE")
            known = {(r["kind"], r["body"]) for r in _entries(db, new_domain, new_chat)}
            for row in rows:
                if (row["kind"], row["body"]) in known:
                    continue
                # An entry for all chats of the old client now belongs to this chat and its branches.
                scope = "tree" if row["scope"] == "global" else row["scope"]
                code = _insert_record(db, new_domain, new_chat, row["kind"], scope, row["body"])
                if row["request_id"]:
                    db.execute("INSERT INTO goal_links VALUES(?,?,?)", (new_domain, code, row["request_id"]))

    def _resume(self, app, value):
        if app.book.root is None:
            raise ValueError("Temporary chats have no saved history. Open TESolo without --ephemeral to resume one.")
        page = re.fullmatch(r"page\s+([1-9][0-9]{0,8})",value,re.I)
        if not value or page or value.lower()=="list":
            number = int(page[1]) if page else 1
            db = self._store(app, create=False)
            workspace = self._workspace_key(app)
            labels = {} if db is None else {r["chat"]:r for r in db.execute("SELECT * FROM saved_chats")}
            # Older archives lack a workspace index. Show only ID and date.
            choices = [(chat,date) for chat,date in app.book.saved(app.book.root)
                       if chat not in labels or labels[chat]["workspace"]==workspace]
            offset=(number-1)*10
            visible=choices[offset:offset+10]
            if not visible and number>1:
                raise ValueError("No chats on that page. Use /resume for the first page.")
            self.picks["/resume"] = [chat for chat,_ in visible]
            choices_menu = self.picks["menu"] = {}
            app.notify("")
            if not visible:
                app.add("Saved chats","No completed chats here yet. TESolo saves a chat after the first reply.")
                return
            lines=["Use /resume #1 to open the first entry."]
            for i,(chat,date) in enumerate(visible,1):
                label=labels[chat]["label"] if chat in labels else ""
                label=label if isinstance(label,str) and label.isprintable() else ""
                active="  ·  current" if chat==app.book.id else ""
                lines.append(f"#{i}  {date}  {label or chat}{active}")
                choices_menu[f"/resume #{i}"]=(f"#{i}  {label or chat}",date+active)
            if offset+len(visible)<len(choices):
                lines.append(f"/resume page {number+1} for older chats")
                choices_menu[f"/resume page {number+1}"]=("Older chats →","Next page")
            if number>1:
                choices_menu[f"/resume page {number-1}"]=("← Newer chats","Previous page")
            app.add("Saved chats", "\n".join(lines))
            return
        if app.turn:
            raise ValueError("Wait for the reply or use /stop before switching chats.")
        pick = re.fullmatch(r"#?([0-9]{1,2})",value)
        if pick:
            options = self.picks.get("/resume",())
            n = int(pick[1])
            if not 1<=n<=len(options):
                raise ValueError("Run /resume to see the available chats first.")
            value=options[n-1]
        if not re.fullmatch(r"[a-f0-9]{24}",value):
            raise ValueError("Use /resume, /resume #1, /resume page 2 or /resume ID.")
        if value==app.book.id:
            app.notify("This chat is already open.")
            return
        limit=app.limit_override
        app.new(value)
        app.limit_override=limit
        app.follow()
        app.redraw=True
        app.notify("Resumed "+(app.chat_label or value)+(". Use /queue edit for held drafts." if app.held_drafts else "."))

    def record_goal(self, app, request_id, objective):
        """Record only explicitly identified goals in the current chat's local task list."""
        domain, chat = self._scope(app)
        db = self._store(app)
        with db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("""SELECT r.id FROM records AS r JOIN goal_links AS g
                ON r.domain=g.domain AND r.id=g.task WHERE r.domain=? AND r.chat=?
                AND g.request_id=? AND r.body=? AND r.active=1""",
                (domain,chat,request_id,objective)).fetchone()
            if existing:
                code = existing["id"]
            else:
                code = _insert_record(db,domain,chat,"task","thread",objective)
                db.execute("INSERT INTO goal_links VALUES(?,?,?)",(domain,code,request_id))
        app.add("Task",f"{code} linked to {request_id} in this chat. Use /tasks to review it.")
        return True

    def _files(self, app, value):
        """Browse names without opening files or sending them to a model."""
        root=_folder(app)
        current=self.picks.get("folder",root)
        page=re.fullmatch(r"page\s+([1-9][0-9]{0,8})",value,re.I)
        item=re.fullmatch(r"#([0-9]{1,3})",value)
        if page:
            target=current
        elif item:
            options=self.picks.get("/files",())
            index=int(item[1])-1
            if not 0<=index<len(options):
                raise ValueError("Use /files to see the available items.")
            target=options[index]
        elif value=="..":
            target=current.parent if current!=root else root
        else:
            if value[:1] in ("'",'"'):
                words=shlex.split(value)
                if len(words)!=1:raise ValueError("Choose one path.")
                value=words[0]
            target=root/Path(value or ".")
        if not target.is_relative_to(root) or ".." in target.parts or not str(target).isprintable():
            raise ValueError("Choose a path inside the workspace without symbolic links.")
        if any(path.is_symlink() for path in (target,*target.parents) if path!=root and path.is_relative_to(root)):
            raise ValueError("Choose a path inside the workspace without symbolic links.")
        if target.is_file():
            return _insert(app, "@"+shlex.quote(str(target.relative_to(root))))
        if not target.is_dir():
            raise ValueError("That file or folder is no longer available.")
        entries=[]
        with os.scandir(target) as files:
            for entry in files:
                if entry.name.startswith(".") or not entry.name.isprintable():continue
                folder=entry.is_dir(follow_symlinks=False)
                if folder or entry.is_file(follow_symlinks=False):
                    entries.append((not folder, entry.name.casefold(), entry.name))
        entries.sort()
        number=int(page[1]) if page else 1
        offset=(number-1)*16
        visible=entries[offset:offset+16]
        if not visible and number>1:
            raise ValueError("No items on that page. Use /files page 1.")
        self.picks["folder"]=target
        self.picks["/files"]=[target/key for _,_,key in visible]
        choices_menu=self.picks["menu"]={}
        app.notify("")
        from tesolo_lens_ui import _design
        rel_dir = str(target.relative_to(root))
        crumb = _design["format_breadcrumb"](rel_dir, "Workspace", 48)
        lines=[f"{crumb}  ·  {len(entries)} item{'s' if len(entries)!=1 else ''}  ·  /files #1 opens a folder or inserts a path."]
        if target!=root:lines.append("..  /files ..")
        if not entries:lines.append("No visible files.")
        for i,(file,_,name) in enumerate(visible,1):
            tag, _ = _design["file_type_badge"](name, is_dir=not file)
            disp = name + ("" if file else "/")
            title = f"#{i:<2}  [{tag}]" + (" " * max(2, 6 - len(tag))) + disp
            lines.append(title)
            choices_menu[f"/files #{i}"]=(f"#{i} [{tag}] {disp}","Insert path" if file else "Open folder")
        if offset+len(visible)<len(entries):
            lines.append(f"/files page {number+1} for more")
            choices_menu[f"/files page {number+1}"]=("More files →","Next page")
        if number>1:
            choices_menu[f"/files page {number-1}"]=("← Previous files","Previous page")
        if target!=root:
            choices_menu["/files .."]=("../","Go up one folder")
        app.add("Files","\n".join(lines))

    def _pick(self, app, name, rest):
        root = _folder(app)
        attach = name == "/attach"
        if attach and rest.lower() == "clear":
            self.images.clear()
            app.notify("Staged images cleared.")
            return
        if not rest:
            files = sorted(p for p in root.iterdir() if p.name.isprintable() and not p.name.startswith(".")
                           and not p.is_symlink() and p.is_file()
                           and (not attach or p.suffix.lower() in IMAGE_EXTENSIONS))
            self.picks[name] = files[:24]
            lines = [f"{name} PATH chooses a file. Use {name} #1 for the first item."] if files else [f"Use {name} PATH."]
            lines.extend(f"#{i}  {p.name}" for i,p in enumerate(self.picks[name], 1))
            app.add("Images" if attach else "Mention a file", "\n".join(lines))
            return
        if re.fullmatch(r"#\d{1,3}", rest):
            options = self.picks.get(name, [])
            index = int(rest[1:])-1
            if not 0 <= index < len(options):
                raise ValueError(f"Run {name} first to see the files in this folder.")
            path = options[index]
        else:
            if rest[0] in "\"'":
                words = shlex.split(rest)
                if len(words) != 1:
                    raise ValueError("Choose one file at a time.")
                rest = words[0]
            if not rest or not rest.isprintable() or re.match(r"^(?:[a-zA-Z][\w+.-]*:|~[^/])", rest):
                raise ValueError("Choose a local file path.")
            path = Path(rest).expanduser()
            if not path.is_absolute():
                path = root / path
                if not path.resolve().is_relative_to(root):
                    raise ValueError("Choose a workspace file or explicitly enter an absolute path.")
        if path.is_symlink() or not path.is_file():
            raise ValueError("Choose a regular local file.")
        if not attach:
            display = str(path.relative_to(root) if path.is_relative_to(root) else path)
            return _insert(app, "@" + shlex.quote(display))
        token = "[image-" + secrets.token_hex(5) + "]"
        self.images[token] = _image(path)
        app.notify(f"Staged {path.name}. Keep its marker to send it with your message.")
        return _insert(app, token)

    def _branch(self, app, rest, *, fork):
        if app.turn:
            raise ValueError("Use /interrupt before branching the chat.")
        domain, chat = self._scope(app)
        limit = getattr(app, "limit_override", None)
        if rest.lower() in ("undo", "back"):
            origin = self.origins.get((domain,chat))
            if not origin:
                raise ValueError("This chat has no branch to undo.")
            previous, label = origin
            if previous._file is None or previous._pending:
                # A temporary branch or an unsaved reply exists only in memory.
                app.new()
                app.book = previous
            else:
                def validate(latest):
                    prefix = previous.messages
                    if latest._file != previous._file or latest.messages[:len(prefix)] != prefix:
                        raise ValueError("The original chat changed. Use /resume to review the saved version.")
                app.new(previous.id, before_switch=validate)
                if app.book.messages == previous.messages and app.book.provider == previous.provider:
                    app.book = previous
            app.limit_override = limit
            app.chat_label = self.title(app) if previous.root else label
            self._scope(app)
            _render_book(app)
            app.notify("Returned to the previous chat. Completed branch replies remain in their own chat.")
            return
        messages = app.book.messages
        if fork and rest:
            raise ValueError("Use /fork to branch from the latest reply or /fork undo to return.")
        if not messages:
            raise ValueError("There are no completed messages to branch from yet.")
        if fork:
            index=len(messages)
        elif not rest:
            lines = ["Choose /rewind N to edit a message on a new branch. /rewind undo returns here."]
            for i, item in enumerate(messages[::2], 1):
                line = " ".join(item["content"].split())
                lines.append(f"{i}  " + (line if len(line) <= 80 else line[:79]+"…"))
            app.add("Rewind", "\n".join(lines))
            return
        elif not re.fullmatch(r"[1-9][0-9]{0,14}", rest) or int(rest) > len(messages)//2:
            raise ValueError("Choose a message number shown by /rewind.")
        else:
            index = (int(rest)-1)*2
        db = self._store(app)
        original = app.book
        label = getattr(app, "chat_label", "")
        def register(book):
            with db:
                db.execute("INSERT INTO chats(domain,chat,parent) VALUES(?,?,?)", (domain,book.id,chat))
        app.new(before_switch=register)
        app.limit_override = limit
        self.origins[domain,app.book.id] = original, label
        app.book = _Branch(app.book, messages[:index], domain)
        self._scope(app)
        _render_book(app)
        if fork:
            app.notify("New branch from the latest reply. /fork undo returns to the original chat.")
            return
        app.notify("New branch. Edit the draft before sending. /rewind undo returns to the original chat.")
        return messages[index]["content"]

    def command(self, app, name, rest=""):
        """Return (handled, editable_draft_or_none) to the normal composer."""
        name, rest = name.lower(), rest.strip()
        if name not in FILING and name not in LISTS and name not in (
                "/interrupt", "/move", "/copy", "/messages", "/attach", "/mention", "/rewind", "/fork", "/cloud",
                "/resume", "/rename", "/files", "/workflows", "/hooks"):
            return False, None
        draft = None
        try:
            domain, chat = self._scope(app)
            if name=="/hooks":
                app.add("Hooks",tesolo_hooks.command(self._store(app),self._workspace_key(app),rest,
                                                     execute=self._hook_executor(app)))
            elif name=="/workflows":
                draft=tesolo_workflows.command(self._store(app),self._workspace_key(app),app,rest,
                                                lambda text:_queue_text(app,text))
            elif name in FILING:
                _file(self._store(app), domain, chat, app, name, rest)
            elif name in LISTS:
                _records(self._store(app), domain, chat, app, name, rest)
            elif name == "/move":
                _move(self._store(app), domain, chat, app, rest)
            elif name == "/resume":
                self._resume(app, rest)
            elif name == "/rename":
                self._rename(app, rest)
            elif name == "/files":
                draft=self._files(app, rest)
            elif name == "/interrupt":
                if rest:
                    raise ValueError("Use /interrupt to stop the current turn.")
                if app.turn:
                    app.cancel()
                else:
                    app.notify("No active turn.")
            elif name == "/copy":
                app.notify(self.clipboard(_copy(app, rest.lower())) or "Copied to the clipboard.")
            elif name == "/messages":
                _messages(app,rest,self.clipboard)
            elif name in ("/attach", "/mention"):
                draft = self._pick(app, name, rest)
            elif name in ("/rewind","/fork"):
                draft = self._branch(app,rest,fork=name=="/fork")
            elif name == "/cloud":
                draft = _cloud(rest)
                app.notify("Review the cloud plan request. No message was sent and no workers were started.")
        except sqlite3.Error:
            raise ValueError("Cannot open the local TESolo records. Check your state folder.") from None
        return True, draft

    def prepare(self, app, turn):
        """Decorate only the outgoing user message. Never send local command state."""
        domain, chat = self._scope(app)
        if isinstance(app.book, _Branch) and app.book.domain != domain:
            raise ValueError("Return to the original workspace and client before sending this branch.")
        try:
            db = self._store(app, create=False)
            hooks_db = self._hooks_db(app)
            turn.hooks=tesolo_hooks.snapshot(hooks_db,self._workspace_key(app))
            if not app.provider and getattr(app,"workspace",None) is not None:
                app.workspace.hooks=turn.hooks
            entries = [r for r in _entries(db, domain, chat) if not r["request_id"]]
        except (sqlite3.Error, OSError, ValueError):
            raise ValueError("Cannot read your local TESolo entries. Check your state folder.") from None
        context = {}
        ok, hook_msg, hook_text = turn.hooks.prompt_check(app.active_prompt, execute=self._hook_executor(app))
        if not ok:
            raise ValueError(hook_msg)
        if hook_msg:
            app.add("Hooks", hook_msg)
        if hook_text:
            context["workspace_instructions"]=hook_text
        if entries:
            context["entries"] = [{k:r[k] for k in ("kind","id","scope","body")} for r in entries]
        earlier = ""
        if app.provider and isinstance(app.book, Moved):
            earlier = app.book.handoff(app, turn)
        elif app.provider and isinstance(app.book, _Branch) and app.book.before and not turn.thread:
            context["earlier_messages"] = app.book.before
        text = turn.prompt if app.provider else turn.messages[-1]["content"]
        tokens = dict.fromkeys(re.findall(r"\[image-[a-f0-9]{10}\]", app.active_prompt))
        if any(token not in self.images or token not in text for token in tokens):
            raise ValueError("Attach the image again or remove the expired image marker.")
        images = [self.images.pop(token) for token in tokens]
        for token in tokens:
            text = text.replace(token, "[image attached]")
        if context:
            text = ("TESolo user context. Requests are standing instructions. Tasks and asks are records.\n"
                    + json.dumps(context, ensure_ascii=False) + "\n\nCurrent message\n" + text)
        if app.provider:
            turn.prompt = earlier + "\n\n" + text if earlier else text
            turn.images = tuple(images)
        elif images:
            blocks = [{"type":"text","text":text}]
            blocks.extend({"type":"image_url","image_url":{"url":f"data:{mime};base64,{data}"}} for mime,data in images)
            turn.messages[-1]["content"] = blocks
        elif context:
            turn.messages[-1]["content"] = text

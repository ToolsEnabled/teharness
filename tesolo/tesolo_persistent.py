"""TESolo persistent mode: durable chat history, scoped tool-result receipt cache,
and cross-restart context resume.
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import threading
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS turns(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  book TEXT,
  user TEXT NOT NULL,
  answer TEXT NOT NULL,
  created REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS turns_session ON turns(session,seq);
CREATE TABLE IF NOT EXISTS tool_cache(
  session TEXT NOT NULL,
  turn_id TEXT NOT NULL DEFAULT '',
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  args TEXT NOT NULL,
  output TEXT NOT NULL,
  created REAL NOT NULL,
  PRIMARY KEY(session, turn_id, key)
);
CREATE TABLE IF NOT EXISTS sessions(
  session TEXT PRIMARY KEY,
  book TEXT,
  updated REAL NOT NULL
);
"""

DEFAULT_ROOT = Path.home() / ".local" / "state" / "tesolo" / "persistent"


def cache_key(name, args):
    """Canonical hashing rule matching CompletedTools.key (json, sorted)."""
    return hashlib.sha256(json.dumps([name, args], sort_keys=True).encode()).digest().hex()


class PersistentStore:
    """One WAL sqlite db, thread-safe via a single lock. Never raises by default."""

    def __init__(self, root=None, *, session=None, strict=False):
        self.root = Path(root) if root else DEFAULT_ROOT
        self.session = session or secrets.token_hex(12)
        self.strict = strict
        self.last_error = ""
        self._lock = threading.Lock()
        self._db = None
        self._pending_tool_rows = []

    def _migrate(self, db):
        cols = [row[1] for row in db.execute("PRAGMA table_info(tool_cache)").fetchall()]
        if cols and "turn_id" not in cols:
            db.execute("ALTER TABLE tool_cache RENAME TO tool_cache_legacy")
            db.executescript(SCHEMA)
            db.execute(
                "INSERT OR IGNORE INTO tool_cache(session,turn_id,key,name,args,output,created) "
                "SELECT session,'',key,name,args,output,created FROM tool_cache_legacy"
            )
            db.execute("DROP TABLE tool_cache_legacy")
            db.commit()

    def _connect(self):
        if self._db is not None:
            return self._db
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        db = sqlite3.connect(self.root / "persistent.db", timeout=5.0)
        db.execute("PRAGMA journal_mode=WAL")
        db.executescript(SCHEMA)
        self._migrate(db)
        db.commit()
        self._db = db
        return db

    def _run(self, fn, default=None):
        try:
            with self._lock:
                return fn(self._connect())
        except (OSError, sqlite3.Error) as exc:
            self.last_error = str(exc)
            if self.strict:
                raise
            return default

    def close(self):
        def _close(db):
            db.commit()
            db.close()
        self._run(_close)
        self._db = None

    def record_turn(self, user, answer, *, book=None):
        """Durable turn record. Returns True when written."""
        def _do(db):
            db.execute("INSERT INTO turns(session,book,user,answer,created) VALUES(?,?,?,?,?)",
                       (self.session, book, user, answer, time.time()))
            db.execute("INSERT INTO sessions(session,book,updated) VALUES(?,?,?) "
                       "ON CONFLICT(session) DO UPDATE SET book=excluded.book, updated=excluded.updated",
                       (self.session, book, time.time()))
            db.commit()
        return self._run(_do, False) is not False

    def turns(self, session=None):
        def _do(db):
            sid = session or self.session
            rows = db.execute("SELECT user,answer,book,created FROM turns WHERE session=? ORDER BY seq",
                              (sid,)).fetchall()
            return [dict(user=r[0], answer=r[1], book=r[2], created=r[3]) for r in rows]
        return self._run(_do, [])

    def last_session(self):
        def _do(db):
            row = db.execute("SELECT session,book FROM sessions ORDER BY updated DESC LIMIT 1").fetchone()
            return (row[0], row[1]) if row else None
        return self._run(_do)

    def resume_context(self, session=None):
        """Prior turns as plain user/assistant message rows for a resumed request."""
        sid = session or self.session
        rows = []
        for turn in self.turns(sid):
            rows.append(dict(role="user", content=turn["user"]))
            rows.append(dict(role="assistant", content=turn["answer"]))
        return rows

    def stage_tool(self, name, args, output, *, turn_id=""):
        """Stage a completed side-effecting tool result scoped to this session and turn."""
        try:
            key = cache_key(name, args)
        except (TypeError, ValueError, RecursionError):
            return None
        text = output if isinstance(output, str) else json.dumps(output, default=str)
        tid = str(turn_id or "")
        with self._lock:
            self._pending_tool_rows.append((tid, key, name, json.dumps(args, sort_keys=True, default=str), text))
        return key

    def flush_tools(self):
        """Commit staged tool receipts (call after a complete tool batch)."""
        def _do(db):
            if not self._pending_tool_rows:
                return 0
            now = time.time()
            db.executemany(
                "INSERT OR REPLACE INTO tool_cache(session,turn_id,key,name,args,output,created) "
                "VALUES(?,?,?,?,?,?,?)",
                [(self.session, tid, k, n, a, o, now) for tid, k, n, a, o in self._pending_tool_rows],
            )
            db.commit()
            count = len(self._pending_tool_rows)
            self._pending_tool_rows.clear()
            return count
        return self._run(_do, 0)

    def lookup_tool(self, name, args, *, turn_id=""):
        """Receipt reuse scoped strictly to this session and turn."""
        try:
            key = cache_key(name, args)
        except (TypeError, ValueError, RecursionError):
            return None
        tid = str(turn_id or "")
        def _do(db):
            row = db.execute(
                "SELECT output FROM tool_cache WHERE session=? AND turn_id=? AND key=?",
                (self.session, tid, key),
            ).fetchone()
            return row[0] if row else None
        return self._run(_do)

    def clear_turn_tools(self, turn_id):
        tid = str(turn_id or "")
        def _do(db):
            db.execute("DELETE FROM tool_cache WHERE session=? AND turn_id=?", (self.session, tid))
            db.commit()
        self._run(_do)

    def cached_tool_count(self):
        def _do(db):
            return db.execute("SELECT COUNT(*) FROM tool_cache WHERE session=?", (self.session,)).fetchone()[0]
        return self._run(_do, 0)


class PersistentTurnBridge:
    """Glue between a live Turn and the store. Read-only tools are never cached."""

    def __init__(self, store, readers=frozenset(), *, turn_id=""):
        self.store = store
        self.readers = set(readers)
        self.turn_id = str(turn_id or "")
        self.reused = 0

    def cached_output(self, name, args):
        if name in self.readers:
            return None
        out = self.store.lookup_tool(name, args, turn_id=self.turn_id)
        if out is not None:
            self.reused += 1
        return out

    def remember(self, name, args, output):
        if name in self.readers:
            return None
        return self.store.stage_tool(name, args, output, turn_id=self.turn_id)

    def commit(self):
        return self.store.flush_tools()
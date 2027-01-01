#!/usr/bin/env python3
"""Generic project-brief MCP. Python 3.11+, Git; no third-party dependencies."""
from __future__ import annotations
import os as _os, sys as _sys
# Sibling modules live next to this file; python3 -I (safe path) does not add the script folder to sys.path.
_here = _os.path.dirname(_os.path.abspath(__file__))
if _here not in _sys.path:
    _sys.path.insert(0, _here)
import memory_layer
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
try:
    import fcntl
except ImportError:
    fcntl = None
try:
    import msvcrt
except ImportError:
    msvcrt = None


def _acquire_file_lock(handle, lock_path=None, *, non_blocking=False, deadline=None):
    """Cross-platform advisory exclusive file lock (fcntl on POSIX, msvcrt on win32, atomic lockfile fallback)."""
    if fcntl is not None:
        flags = fcntl.LOCK_EX | (fcntl.LOCK_NB if non_blocking else 0)
        fcntl.flock(handle, flags)
        return ('fcntl', None)
    if msvcrt is not None:
        while True:
            try:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                return ('msvcrt', None)
            except OSError as exc:
                if non_blocking or (deadline is not None and time.monotonic() >= deadline):
                    raise BlockingIOError(str(exc)) from exc
                time.sleep(0.02)
    atomic_path = Path(str(lock_path or handle.name) + '.atomic')
    while True:
        try:
            fd = os.open(atomic_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            try:
                os.write(fd, f'{os.getpid()}\n'.encode('ascii'))
            finally:
                os.close(fd)
            return ('atomic', atomic_path)
        except FileExistsError as exc:
            if non_blocking or (deadline is not None and time.monotonic() >= deadline):
                raise BlockingIOError(str(exc)) from exc
            time.sleep(0.02)


def _release_file_lock(handle, token):
    if not token:
        return
    kind, aux = token
    if kind == 'fcntl' and fcntl is not None:
        try:
            fcntl.flock(handle, fcntl.LOCK_UN)
        except OSError:
            pass
    elif kind == 'msvcrt' and msvcrt is not None:
        try:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
    elif kind == 'atomic' and aux is not None:
        try:
            os.unlink(aux)
        except OSError:
            pass
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata

_RULES_DIR = Path(__file__).resolve().parent
if str(_RULES_DIR) not in sys.path:
    sys.path.insert(0, str(_RULES_DIR))
import knowledge_rules

VERSION = '1.9.9'
# Commits between HEAD and origin's branch that an interrupted-checkout recovery inspects (each costs two Git reads).
CHECKOUT_RECOVERY_CANDIDATES = 4096
DEFAULT_STALE_AFTER = 900
# Global rules are reserved for short, generally permanent universal rules injected every time; most rules belong in their project brief.
GLOBAL_RULE_SOFT_LIMIT = 20
# A process that starts moments after another process synced the shared clone does not fetch again.
RECENT_SYNC_SECONDS = 20
SYNC_CLOCK_TOLERANCE = timedelta(seconds=60)
PROTOCOLS = ('2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05')
SLUG = r'[a-z0-9][a-z0-9-]*'
MARKERS = ('TOOLSENABLED_FLEET_WORKER', 'FLEET_WORKER_ID', 'FLEET_NODE_ID',
           'FLEET_AGENT_ID', 'OPEN_SHELL_WORKER_ID', 'OPENSHELL_WORKER_ID',
           'TOOLSENABLED_OPENSHELL_WORKSPACE', 'TOOLSENABLED_HOST_NODE', 'TOOLSENABLED_HOST_SESSION')
STOPWORDS = frozenset('a an the please work on in at my our project help with to for of and i want me you this'.split())

class KnowledgeError(Exception):
    def __init__(self, code, message, **details):
        super().__init__(message)
        self.code, self.details = code, details
    def result(self):
        return {'error': self.code, 'message': str(self), **self.details}


def guard(interior='refuse', environ=None, proc=Path('/proc'), start_pid=None):
    """Inspect marker names/comm only; never ancestor environments or argv."""
    if interior not in ('refuse', 'allow'):
        raise KnowledgeError('CONFIG_INVALID', 'interior must be refuse or allow')
    if interior == 'allow':
        return
    env = os.environ if environ is None else environ
    if any(env.get(key) not in (None, '', '0', 'false') for key in MARKERS):
        raise KnowledgeError('INTERIOR_WORKER_REFUSED', 'Fleet worker marker present')
    pid, visited = start_pid or os.getppid(), set()
    while pid > 1 and pid not in visited:
        visited.add(pid)
        try:
            comm = (proc / str(pid) / 'comm').read_text().strip().lower()
            stat = (proc / str(pid) / 'stat').read_text()
        except (OSError, UnicodeError):
            raise KnowledgeError('INTERIOR_IDENTITY_UNKNOWN', 'Cannot verify owner process ancestry')
        if re.search(r'fleet|openshell|open-shell', comm):
            raise KnowledgeError('INTERIOR_WORKER_REFUSED', 'Fleet process ancestor present')
        pid = int(stat[stat.rfind(')') + 2:].split()[1])


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def git(repo, *args, timeout=5, env_extra=None, data=None):
    devnull = os.devnull
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_TERMINAL_PROMPT='0', GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=devnull,
               # Command-line options beat ~/.ssh/config: a host entry with StrictHostKeyChecking=no or
               # ForwardAgent=yes must not weaken the Knowledge sync connection.
               GIT_SSH_COMMAND=('ssh -o BatchMode=yes -o ConnectTimeout=5 -o ConnectionAttempts=1'
                                ' -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ForwardX11=no'
                                ' -o ClearAllForwardings=yes -o PermitLocalCommand=no'),
               # Fetch never adds refs/remotes/origin/HEAD (Git 2.48+ default), so refs change only when data changes.
               GIT_CONFIG_COUNT='1', GIT_CONFIG_KEY_0='remote.origin.followRemoteHEAD', GIT_CONFIG_VALUE_0='never')
    env.update(env_extra or {})
    command = ['git', '-c', f'core.hooksPath={devnull}', '-c', 'credential.helper=',
               '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
               '-c', 'maintenance.auto=false', '-c', 'gc.auto=0']
    if repo is not None:
        command += ['-C', str(repo)]
    command += list(args)
    popen_kwargs = ({'creationflags': getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0)}
                    if os.name == 'nt' else {'start_new_session': True})
    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, env=env, **popen_kwargs)
    try:
        out, _ = proc.communicate(data, timeout=timeout)
    except subprocess.TimeoutExpired:
        if os.name != 'nt' and hasattr(os, 'killpg'):
            os.killpg(proc.pid, getattr(signal, 'SIGKILL', signal.SIGTERM))
        else:
            proc.kill()
        proc.communicate()
        raise KnowledgeError('GIT_TIMEOUT', 'Git operation exceeded configured timeout')
    if proc.returncode:
        # No raw stderr: transports may echo private URLs or credentials.
        raise KnowledgeError('GIT_FAILED', 'Git operation failed', operation=args[0], exitCode=proc.returncode)
    return out


@dataclass(frozen=True)
class Config:
    repo: Path
    origin: str | None = None
    sync: str = 'background'
    interval: float = 300
    timeout: float = 30
    interior: str = 'refuse'
    author_name: str = 'Knowledge MCP'
    author_email: str = 'knowledge@localhost'
    stale_after: float = DEFAULT_STALE_AFTER
    attempt_history: int = 20
    # Seconds a write waits for another process's sync/update on the same clone before REPO_BUSY.
    lock_wait: float = 30
    # Seconds a read waits for a sync already running when the copy is stale (0 = never wait).
    read_wait: float = 3
    # TE Orch pool copies are read-only: brief/memory writes are refused, reads still work.
    readOnlyKnowledge: bool = False
    @classmethod
    def load(cls, value):
        if not isinstance(value, dict) or set(value) - {'repo','origin','sync','interval','timeout','interior','author_name','author_email','stale_after','attempt_history','lock_wait','read_wait','readOnlyKnowledge'}:
            raise KnowledgeError('CONFIG_INVALID', 'Unknown configuration fields')
        value = dict(value)
        if not value.get('repo') and not value.get('origin'):
            raise KnowledgeError('CONFIG_INVALID', 'Set repo or origin')
        if value.get('origin') and (not isinstance(value['origin'], str) or value['origin'].startswith('-')):
            raise KnowledgeError('CONFIG_INVALID', 'Invalid origin')
        origin = value.get('origin')
        if origin and ((re.search(r'://[^/]*@', origin) and not origin.startswith('ssh://')) or re.search(r'://[^/]*[:][^/@]*@|[?\x00\r\n]', origin)):
            raise KnowledgeError('CONFIG_INVALID', 'Use an origin without embedded secrets or query parameters')
        if not value.get('repo'):
            base = Path(os.environ.get('XDG_CACHE_HOME', str(Path.home()/'.cache')))
            value['repo'] = base / 'knowledge' / hashlib.sha256(origin.encode()).hexdigest()[:20]
        value['repo'] = Path(value['repo']).expanduser().absolute()
        result = cls(**value)
        if result.sync not in ('background','off') or result.interior not in ('refuse','allow'):
            raise KnowledgeError('CONFIG_INVALID', 'Invalid sync or interior policy')
        for number in (result.timeout, result.interval, result.stale_after):
            if isinstance(number, bool) or not isinstance(number, (int, float)) or not 0 < number < float('inf'):
                raise KnowledgeError('CONFIG_INVALID', 'timeout, interval and stale_after must be positive finite seconds')
        for number in (result.lock_wait, result.read_wait):
            if isinstance(number, bool) or not isinstance(number, (int, float)) or not 0 <= number < float('inf'):
                raise KnowledgeError('CONFIG_INVALID', 'lock_wait and read_wait must be nonnegative finite seconds')
        if type(result.attempt_history) is not int or result.attempt_history < 1:
            raise KnowledgeError('CONFIG_INVALID', 'attempt_history must be a positive integer')
        if not isinstance(result.readOnlyKnowledge, bool):
            raise KnowledgeError('CONFIG_INVALID', 'readOnlyKnowledge must be a boolean')
        return result


_TOKEN_RE = re.compile(r'[^\W_]+', re.UNICODE)
_HEX_OID_RE = re.compile(r'^[0-9a-f]{40}(?:[0-9a-f]{24})?$')
_DECISION_ID_RE = re.compile(r'D[1-9][0-9]*')


def normalize(value):
    return value.lower() if value.isascii() else unicodedata.normalize('NFKC', value).casefold()


def tokens(value):
    return set(_TOKEN_RE.findall(normalize(value))) - STOPWORDS


DOCUMENT_MAGIC = '# Knowledge living document v1\n\n'
ENTRY_MARKER = b'<!-- knowledge-entry '
ENTRY_END = b'\n<!-- /knowledge-entry -->\n\n'


def render_entry(entry, history=False, anchor_prefix='', *, envelope=True):
    """Readable Markdown around byte-counted, unmodified UTF-8 payloads."""
    meta = {key:value for key,value in entry.items() if key != 'text'}
    meta['bytes'] = len(entry['text'].encode('utf-8'))
    identity = entry.get('id', 'checkpoint')
    prefix = f"### {identity} — {entry['date']}"
    if entry.get('status'):
        prefix += ' — '+entry['status']
    prefix += '\n'
    if not envelope:
        # Launcher delivery is readable guidance, without storage metadata or
        # links into HISTORY which is deliberately absent from that view.
        return prefix+display_text(entry)+'\n\n'
    if 'id' in entry:
        anchor = anchor_prefix+('history-' if history else '')+entry['id'].lower()
        prefix += f'<a id="{anchor}"></a>\n'
        if history:
            prefix += f'<a id="{anchor_prefix+entry["id"].lower()}"></a>\n'
    if history and entry.get('supersededAt'):
        replacement = entry.get('replacement')
        prefix += 'Superseded '+entry['supersededAt']
        prefix += f' by {replacement} ([replacement](#{anchor_prefix+replacement.lower()}))\n' if replacement else ' — retired; no replacement\n'
    if not history and entry.get('supersedes'):
        old = entry['supersedes']
        prefix += f'Supersedes [{old}](#{anchor_prefix}history-{old.lower()})\n'
    return prefix+'<!-- knowledge-entry '+json.dumps(meta, sort_keys=True, separators=(',',':'))+' -->\n'+entry['text']+ENTRY_END.decode()


def render_document(document):
    return (DOCUMENT_MAGIC+'## CURRENT\n\n'+''.join(render_entry(x) for x in document['current'])+
            '## HISTORY\n\n'+''.join(render_entry(x, True) for x in document['history']))


def render_current(document):
    """Plain agent-facing CURRENT; the canonical parser remains parse_document."""
    return '## CURRENT\n\n'+''.join(render_entry(x, envelope=False) for x in document['current'])


def sync_summary(last_success, last_failed=False, *, stale_after=DEFAULT_STALE_AFTER, at=None):
    """One-line launcher status using the same freshness policy as the MCP."""
    stamp = datetime.fromisoformat(last_success) if last_success else None
    age = max(0, ((at or datetime.now(timezone.utc))-stamp).total_seconds()) if stamp else None
    line = 'SYNC: Last successful sync: '+(f'{stamp.isoformat()}; age {age:.1f}s' if age is not None else 'unknown; age unknown')
    if last_failed or age is None or age > stale_after:
        line += '; this copy may be outdated'
    return line


def parse_document(content):
    """Read only canonical envelopes; payload headings/markers are never parsed."""
    if not content.startswith(DOCUMENT_MAGIC):
        raise KnowledgeError('DOCUMENT_INVALID', 'Not a living document')
    data = content.encode('utf-8')
    position = len((DOCUMENT_MAGIC+'## CURRENT\n\n').encode())
    if not data.startswith((DOCUMENT_MAGIC+'## CURRENT\n\n').encode()):
        raise KnowledgeError('DOCUMENT_INVALID', 'Missing CURRENT section')
    document = {'current':[], 'history':[]}
    section, history_seen = 'current', False
    try:
        while position < len(data):
            if data.startswith(b'## HISTORY\n\n', position):
                if history_seen:
                    raise ValueError('Duplicate HISTORY')
                section, history_seen = 'history', True
                position += len(b'## HISTORY\n\n')
                continue
            start = position
            marker = data.index(ENTRY_MARKER, position)
            end = data.index(b' -->\n', marker)
            meta = json.loads(data[marker+len(ENTRY_MARKER):end])
            if not isinstance(meta, dict):
                raise ValueError('Entry metadata must be an object')
            length = meta.pop('bytes')
            if type(length) is not int or length < 0:
                raise ValueError('Invalid byte length')
            position = end+len(b' -->\n')
            meta['text'] = data[position:position+length].decode('utf-8', 'strict')
            position += length
            if not data.startswith(ENTRY_END, position):
                raise ValueError('Invalid entry end')
            position += len(ENTRY_END)
            # Reject ambiguous or hand-edited envelopes rather than drop bytes.
            if data[start:position] != render_entry(meta, section=='history').encode():
                raise ValueError('Noncanonical entry')
            document[section].append(meta)
        if not history_seen:
            raise ValueError('Missing HISTORY')
        seen = set()
        for section, entries in document.items():
            for entry in entries:
                datetime.fromisoformat(entry['date'])
                if section == 'current' and ('id' not in entry or 'supersededAt' in entry):
                    raise ValueError('Invalid current decision')
                if 'id' in entry:
                    if not _DECISION_ID_RE.fullmatch(entry['id']) or entry['id'] in seen:
                        raise ValueError('Duplicate or invalid decision id')
                    seen.add(entry['id'])
        return document
    except (ValueError, KeyError, TypeError, UnicodeError):
        raise KnowledgeError('DOCUMENT_INVALID', 'Malformed living document; no content was discarded')


def read_stored_document(content):
    """Recover only a stale length in an otherwise canonical, single-entry document."""
    try:
        return parse_document(content), False
    except KnowledgeError as error:
        if error.code != 'DOCUMENT_INVALID' or not isinstance(error.__context__, ValueError):
            raise
        if not isinstance(error.__context__, UnicodeDecodeError) and str(error.__context__) != 'Invalid entry end':
            raise

        raw = content.encode('utf-8')
        # With exactly one opening and closing marker there is only one possible payload.
        # Delimiter-like text, multiple entries, missing sections and changed metadata stay strict.
        if raw.count(ENTRY_MARKER) != 1 or raw.count(ENTRY_END) != 1:
            raise
        marker = raw.index(ENTRY_MARKER) + len(ENTRY_MARKER)
        end = raw.find(b' -->\n', marker)
        if end < 0:
            raise
        body = end + len(b' -->\n')
        stop = raw.index(ENTRY_END)
        if stop < body:
            raise
        metadata = raw[marker:end]
        # Canonical field syntax comes from render_entry. Match a field boundary, including
        # the following comma, so quoted content or the prefix of a number cannot match.
        width = re.search(rb'(?:^\{|,)"bytes":(0|[1-9][0-9]*)(?=,|\})', metadata)
        if width is None:
            raise
        start, finish = width.span(1)
        length = str(stop - body).encode('ascii')
        corrected = raw[:marker + start] + length + raw[marker + finish:]
        document = parse_document(corrected.decode('utf-8'))
        if render_document(document).encode('utf-8') != corrected:
            raise
        return document, True


def migrate_w4(original, date):
    """Pure, deterministic converter; the entire original becomes unreviewed D1."""
    content = original.decode('utf-8', 'strict')
    if content.startswith(DOCUMENT_MAGIC):
        parse_document(content)
        return original
    datetime.fromisoformat(date)
    return render_document({'current':[{'id':'D1','date':date,'status':'unreviewed','text':content}], 'history':[]}).encode()


# Reorganization copies keep their source's citations distinguishable: [D12] in a moved entry becomes [source: D12].
REORGANIZE_MAX_IDS = 5000
_CITATION = re.compile(r'\[(D[1-9][0-9]*(?:\s*[-–]\s*D?[1-9][0-9]*)?(?:\s*,\s*D[1-9][0-9]*(?:\s*[-–]\s*D?[1-9][0-9]*)?)*)\]')


def bump_version(previous, bump):
    if previous is None:
        return '1.0.0'
    major, minor, patch = (int(x) for x in previous.split('.'))
    return {'major':f'{major+1}.0.0','minor':f'{major}.{minor+1}.0','patch':f'{major}.{minor}.{patch+1}'}[bump]


def compact_ids(ids):
    numbers = sorted(int(x[1:]) for x in ids)
    runs, start = [], None
    for index, number in enumerate(numbers):
        if start is None:
            start = number
        if index+1 == len(numbers) or numbers[index+1] != number+1:
            runs.append(f'D{start}' if start == number else f'D{start}–D{number}')
            start = None
    return ', '.join(runs)


REORGANIZE_OPS = ('create','merge','split','move','archive','restore','link','age_out')

# Brief tree (TEHarness): a child brief inherits every owner rule of its parent briefs, so work scoped to
# migration-desktop gets the migration rules and the desktop rules and nothing else. Parent links live in
# TREE.json beside INDEX.md; older servers ignore the file, so every build still reads these repositories.
TREE_FILE = 'TREE.json'
TREE_MAX_DEPTH = 6
ENTRY_KINDS = ('note', 'rule')
# An owner rule cites verifiable owner provenance: a canonical timestamped spool capture filename,
# structured provenance metadata, Owner + YYYY-MM-DD + session/source/entry reference, or a clean
# straight double-quoted owner quote (>= 12 chars).
RULE_QUOTE = re.compile(r'"([^"\n]{12,})"')
RULE_CAPTURE_FILENAME = re.compile(
    r'(?<![A-Za-z0-9._-])(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{1,6})?Z--[A-Za-z0-9._-]{4,160}\.json)(?![A-Za-z0-9._-])'
)
RULE_OWNER_ATTR = re.compile(r'(?i)\b(?:owner(?:-approved|-directed|-stated)?|user-approved)\b')
RULE_ISO_DATE = re.compile(r'\b20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b')
RULE_PROVENANCE_ANCHOR = re.compile(
    r'(?i)(?:\bsession\s*[:=#]?\s*`?[A-Za-z0-9][A-Za-z0-9._:-]{1,127}`?'
    r'|\bledger\s+R(?:0\d|[1-9]\d{0,3})(?:\.[1-9]\d*)*\b'
    r'|\b(?:global|[a-z0-9][a-z0-9-]{1,63})(?: |:)D[1-9][0-9]*\b)'
)
PROVENANCE_DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.+-Z]+)?$')
PROVENANCE_SESSION_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
PROVENANCE_PRIOR_RE = re.compile(r'^(?:global|' + SLUG + r'):D[1-9][0-9]*$')
PROVENANCE_KEYS = frozenset({'capture', 'captures', 'date', 'session', 'source', 'priorEntry'})


def _valid_capture_name(name):
    return (isinstance(name, str) and '..' not in name
            and bool(memory_layer.SPOOL_RECORD_NAME_RE.fullmatch(name))
            and bool(RULE_CAPTURE_FILENAME.fullmatch(name)))


def normalize_rule_provenance(provenance):
    """Validate and normalize structured rule provenance metadata."""
    if provenance is None:
        return None
    if not isinstance(provenance, dict) or not provenance:
        raise KnowledgeError('INVALID_ARGUMENT', 'provenance must be a non-empty object')
    unknown = sorted(set(provenance) - PROVENANCE_KEYS)
    if unknown:
        raise KnowledgeError('INVALID_ARGUMENT', 'Unknown provenance field(s): ' + ', '.join(unknown))
    out = {}
    if 'capture' in provenance:
        cap = provenance['capture']
        if not _valid_capture_name(cap):
            raise KnowledgeError('INVALID_ARGUMENT', 'provenance.capture must be a canonical timestamped spool capture .json filename')
        out['capture'] = cap
    if 'captures' in provenance:
        caps = provenance['captures']
        if (not isinstance(caps, list) or not 1 <= len(caps) <= 20
                or not all(_valid_capture_name(c) for c in caps)):
            raise KnowledgeError('INVALID_ARGUMENT', 'provenance.captures must be a list of 1..20 canonical timestamped spool capture .json filenames')
        out['captures'] = list(dict.fromkeys(caps))
    if 'date' in provenance:
        val = provenance['date']
        if not isinstance(val, str) or not PROVENANCE_DATE_RE.fullmatch(val.strip()):
            raise KnowledgeError('INVALID_ARGUMENT', 'provenance.date must be an ISO date (YYYY-MM-DD or ISO-8601 timestamp)')
        out['date'] = val.strip()
    if 'session' in provenance:
        val = provenance['session']
        if not isinstance(val, str) or not PROVENANCE_SESSION_RE.fullmatch(val.strip()):
            raise KnowledgeError('INVALID_ARGUMENT', 'provenance.session must be a valid session id')
        out['session'] = val.strip()
    if 'source' in provenance:
        val = provenance['source']
        if not isinstance(val, str) or not val.strip() or '\x00' in val or len(val) > 300:
            raise KnowledgeError('INVALID_ARGUMENT', 'provenance.source must be non-empty text up to 300 chars')
        out['source'] = ' '.join(val.split())
    if 'priorEntry' in provenance:
        val = provenance['priorEntry']
        if not isinstance(val, str) or not PROVENANCE_PRIOR_RE.fullmatch(val.strip()):
            raise KnowledgeError('INVALID_ARGUMENT', 'provenance.priorEntry must be <slug>:D<n> or global:D<n>')
        out['priorEntry'] = val.strip()
    has_anchor = (
        'capture' in out or 'captures' in out or 'priorEntry' in out
        or ('date' in out and ('session' in out or 'source' in out))
    )
    if not has_anchor:
        raise KnowledgeError('INVALID_ARGUMENT',
                             'provenance requires capture/captures, priorEntry, or date paired with session or source')
    return out


def extract_capture_names(text, provenance=None):
    """Return deduplicated canonical spool capture .json filenames referenced in provenance or text."""
    found = []
    if isinstance(provenance, dict):
        if isinstance(provenance.get('capture'), str) and _valid_capture_name(provenance['capture']):
            found.append(provenance['capture'])
        for c in provenance.get('captures') or ():
            if isinstance(c, str) and _valid_capture_name(c):
                found.append(c)
    if isinstance(text, str):
        for name in RULE_CAPTURE_FILENAME.findall(text):
            if _valid_capture_name(name):
                found.append(name)
    return list(dict.fromkeys(found))


def has_explicit_owner_provenance(text, provenance=None):
    """True when a rule cites verifiable owner capture/date/session/source provenance without requiring a raw quote."""
    if provenance:
        return True
    if not isinstance(text, str):
        return False
    if extract_capture_names(text):
        return True
    if RULE_OWNER_ATTR.search(text) and RULE_ISO_DATE.search(text) and (
        RULE_PROVENANCE_ANCHOR.search(text) or knowledge_rules._EVIDENCE.search(text)
    ):
        return True
    return False
# The scoped brief's entries are delivered in full up to this size; above it the brief must be split.
LEAF_MAX_BYTES = 48000
# A lead whose changes other leads keep rejecting loses guardian duty until its record recovers.
FLAG_MIN_REJECTED = 3
FLAG_REJECT_RATIO = 0.3
FLAG_WINDOW = 30


def parse_tree(text, active):
    """Parent links {child: parent} from TREE.json text, keeping only links between active briefs that form a
    forest no deeper than TREE_MAX_DEPTH. Returns (parents, problem or None); a bad file never hides the briefs."""
    try:
        raw = json.loads(text)
        links = raw.get('parents') if isinstance(raw, dict) and raw.get('version') == 1 else None
        if not isinstance(links, dict):
            return {}, 'TREE.json is not {"version": 1, "parents": {...}}'
    except ValueError:
        return {}, 'TREE.json is not valid JSON'
    parents = {c: p for c, p in links.items()
               if isinstance(c, str) and isinstance(p, str) and c in active and p in active and c != p}
    problem = None
    for child in sorted(parents):
        seen, node = [child], parents.get(child)
        while node is not None:
            if node in seen or len(seen) > TREE_MAX_DEPTH:
                problem = f'TREE.json link {child} -> {parents[child]} forms a cycle or is too deep; it is ignored'
                parents.pop(child)
                break
            seen.append(node)
            node = parents.get(node)
    return parents, problem


def tree_problem(parents):
    """None when parents is a forest no deeper than TREE_MAX_DEPTH, else why not."""
    for child in parents:
        seen, node = [child], parents.get(child)
        while node is not None:
            if node in seen:
                return f'linking would make a cycle through {node}'
            seen.append(node)
            if len(seen) > TREE_MAX_DEPTH:
                return f'the brief tree may be at most {TREE_MAX_DEPTH} levels deep'
            node = parents.get(node)
    return None


def ancestry(parents, slug):
    """[root, ..., slug]."""
    chain, node = [slug], parents.get(slug)
    while node is not None and node not in chain:
        chain.insert(0, node)
        node = parents.get(node)
    return chain


def render_tree(parents):
    return json.dumps({'version': 1, 'parents': dict(sorted(parents.items()))}, indent=1, sort_keys=True) + '\n'
_INDEX_LINE = re.compile(r'^- `('+SLUG+r')`(?: \((active|archive)\))?: (.+)$')
_INDEX_UNMAPPED_RE = re.compile(r'- .+ \('+SLUG+r':[1-9][0-9]*\)')
_INDEX_LINK_RE = re.compile(r'\[[^\]\r\n]*\]\(([^()\r\n]+)\)')
_SAFE_PART_RE = re.compile(r'[A-Za-z0-9._-]+')
_LOC_HOST_RE = re.compile(r'[^:; ]+:(?:/|[A-Za-z]:[\\/])')


def index_rows(index):
    """(line number, slug, state, path) for every project row of INDEX.md, read with the same rules as read_snapshot
    (str.splitlines numbering; in '## Unmapped titles' only '(slug:N)' title lines are skipped)."""
    rows, unmapped = [], False
    for number, line in enumerate(index.splitlines()):
        if line.startswith('#'):
            unmapped = line == '## Unmapped titles'
        if unmapped and _INDEX_UNMAPPED_RE.fullmatch(line):
            continue
        match = _INDEX_LINE.fullmatch(line)
        if not match:
            continue
        slug, state, body = match.groups()
        link = _INDEX_LINK_RE.fullmatch(body)
        rows.append((number, slug, state or 'active', link[1] if link else f'projects/{slug}/brief.md'))
    return rows


def index_line(slug, state, summary):
    return f'- `{slug}` ({state}): [{summary}](projects/{slug}/brief.md)'


def set_index_row(index, slug, line):
    """Replace slug's row, or insert a new row in slug order before any '## Unmapped titles' section."""
    lines = index.splitlines(keepends=True)
    rows = index_rows(index)
    existing = next((r for r in rows if r[1]==slug), None)
    line += '\n'
    if existing:
        ending = lines[existing[0]][len(lines[existing[0]].rstrip('\r\n')):]
        lines[existing[0]] = line[:-1]+(ending or '\n')
    else:
        later = [r[0] for r in rows if r[1] > slug]
        if later:
            position, new = later[0], [line]
        elif rows:
            position, new = rows[-1][0]+1, [line]
        else:
            position = next((i for i,x in enumerate(lines) if x.rstrip('\r\n') == '## Unmapped titles'), len(lines))
            new = [line, '\n']
        if position and not lines[position-1].endswith(('\n','\r')):
            lines[position-1] += '\n'
        lines[position:position] = new
    return ''.join(lines)


def flip_index_state(index, slug, state):
    """Change only slug's state marker, so the row (summary, link, machine locations) survives archive and restore exactly."""
    lines = index.splitlines(keepends=True)
    row = next((r for r in index_rows(index) if r[1]==slug), None)
    if row is None:
        raise KnowledgeError('INDEX_ROW_MISSING', f'No INDEX row for {slug}', slug=slug)
    text = lines[row[0]]
    body, ending = text.rstrip('\r\n'), text[len(text.rstrip('\r\n')):]
    match = re.fullmatch(r'(- `'+SLUG+r'`)(?: \((?:active|archive)\))?(: .+)', body)
    linked = re.fullmatch(r': \[[^\]\r\n]*\]\([^()\r\n]+\)', match[2]) is not None
    marker = f' ({state})' if state == 'archive' or not linked else ''
    lines[row[0]] = match[1]+marker+match[2]+ending
    return ''.join(lines)


def moved_copy(entry, source, new_id, stamp):
    """A CURRENT entry for another brief with its stored text unchanged byte for byte (1.9.1). Provenance lives in
    metadata (movedFrom, movedAt, movedVersion); display_text adds the provenance line and neutralizes citations for
    readers, so a moved owner rule keeps its exact words and a graveyard copy stays verbatim."""
    copy = {'id':new_id,'date':entry['date'],'text':entry['text'],'movedFrom':f'{source}:{entry["id"]}','movedAt':stamp}
    if entry.get('kind') == 'state' and 'version' in entry:
        copy['movedVersion'] = entry['version']
    if entry.get('kind') == 'rule':
        copy['kind'] = 'rule'
        if 'quoteVerified' in entry:
            copy['quoteVerified'] = entry['quoteVerified']
        if 'captureVerified' in entry:
            copy['captureVerified'] = entry['captureVerified']
        if entry.get('by'):
            copy['by'] = entry['by']
    if entry.get('ownerApproved'):
        copy['ownerApproved'] = True
    if entry.get('provenance'):
        copy['provenance'] = entry['provenance']
    if entry.get('status'):
        copy['status'] = entry['status']
    return copy


def display_text(entry):
    """What a reader sees for an entry. A 1.9.1+ moved copy (movedAt) gets its provenance line, and its source citations
    become [source: D12] so they can never be mistaken for this brief's entries; the stored text is untouched."""
    if not entry.get('movedAt') or not entry.get('movedFrom') or ':' not in entry['movedFrom']:
        return entry['text']
    source, _, old_id = entry['movedFrom'].rpartition(':')
    origin = 'global rules' if source == 'global' else f'project {source}'
    note = f'Moved from {origin} {old_id} (dated {entry["date"]}) on {entry["movedAt"]}. Citations inside are {source} entries.'
    if entry.get('movedVersion'):
        note += f' This was {source}\'s state note v{entry["movedVersion"]}.'
    return note + '\n\n' + _CITATION.sub(lambda m: f'[{source}: {m.group(1)}]', entry['text'])


# ---- Size budget (1.9.0) ----
# The binding vendor limit is Claude Code's cap on one MCP tool result: 25,000 tokens by default (MAX_MCP_OUTPUT_TOKENS;
# its Read tool refuses larger files at the same count). Claude's tokenizer measured on real brief text on 2026-12-05
# gave 2.49-2.69 bytes per token (briefs are dense with paths, hashes and numbers), so 2.4 is a conservative estimate.
# Restructuring is forced at half of the 25,000-token vendor tool-result limit (RESTRUCTURE_AT_TOKENS = 12,500).
# A brief whose CURRENT would grow past RESTRUCTURE_AT_TOKENS refuses the write until the writer
# restructures (age_out, split, move, supersede or retire); age_out stops at RESTRUCTURE_TARGET_TOKENS so there is room
# to add again before the next restructure. Nothing is deleted: aged-out entries stay verbatim in a graveyard brief.
VENDOR_TOOL_RESULT_TOKENS = 25000
BYTES_PER_TOKEN = 2.4
RESTRUCTURE_AT_TOKENS = VENDOR_TOOL_RESULT_TOKENS // 2
RESTRUCTURE_WARN_TOKENS = RESTRUCTURE_AT_TOKENS * 4 // 5
RESTRUCTURE_TARGET_TOKENS = 8000
RESPONSE_MAX_TOKENS = VENDOR_TOOL_RESULT_TOKENS * 4 // 5
RESPONSE_MAX_BYTES = int(RESPONSE_MAX_TOKENS * BYTES_PER_TOKEN)
ENTRY_MAX_BYTES = 4000
AGE_OUT_KEEP_NEWEST = 5
AGE_OUT_SUFFIX = '-history'
GRAVEYARD_CACHE_MAX = 4
HISTORY_CACHE_MAX = 4
VIEWS_CACHE_MAX = 8


def estimate_tokens(value):
    """Conservative Claude token estimate for text or UTF-8 byte count."""
    size = value if isinstance(value, int) else len(value.encode('utf-8'))
    return math.ceil(size / BYTES_PER_TOKEN)


def budget_bytes(tokens):
    return int(tokens * BYTES_PER_TOKEN)


def current_bytes(document):
    """Bytes of the agent-facing CURRENT text: what a reader must take in to know the whole brief."""
    return len(render_current(document).encode('utf-8'))


def entry_view_bytes(entry):
    return len(render_entry(entry, envelope=False).encode('utf-8'))


def rule_bytes(document):
    """Bytes of protected standing owner-rule entries (kind='rule') in CURRENT."""
    return sum(entry_view_bytes(x) for x in document['current'] if x.get('kind') == 'rule')


def age_out_slug(slug):
    return slug[:64-len(AGE_OUT_SUFFIX)].rstrip('-') + AGE_OUT_SUFFIX


def stale_candidates(document, target_bytes, keep=()):
    """Entries that go stale first, in order, until CURRENT fits target_bytes. Never chosen: owner rules (kind rule),
    the newest state note, the newest AGE_OUT_KEEP_NEWEST substantive non-reorganize notes, recent reorganize pointers
    that have no older superseded state/substantive notes left to accompany them, and ids in keep. Order: superseded
    state notes, then older reorganization pointers, then notes written before the current state note (it replaced
    them), then the remaining notes oldest first. Returns (chosen entries, CURRENT bytes after moving them)."""
    current = document['current']
    states = [x for x in current if x.get('kind') == 'state']
    newest_state = max(states, key=lambda x: (x['date'], int(x['id'][1:]))) if states else None
    substantive = sorted((x for x in current if x.get('kind') not in ('rule', 'state') and not x.get('reorganize') and 'id' in x),
                         key=lambda x: (x['date'], int(x['id'][1:])))
    protected = {x['id'] for x in substantive[-AGE_OUT_KEEP_NEWEST:]} | set(keep)
    if newest_state is not None:
        protected.add(newest_state['id'])
    # Protect the latest reorganize pointer per op (e.g., latest age_out / split) so age_out never chases its own tail.
    latest_reorg_by_op = {}
    for x in current:
        op_name = x.get('reorganize')
        if op_name and 'id' in x:
            prev = latest_reorg_by_op.get(op_name)
            if prev is None or (x['date'], int(x['id'][1:])) > (prev['date'], int(prev['id'][1:])):
                latest_reorg_by_op[op_name] = x
    protected |= {x['id'] for x in latest_reorg_by_op.values()}
    pool = [x for x in current if 'id' in x and x.get('kind') != 'rule' and x['id'] not in protected]
    state_date = newest_state['date'] if newest_state else None

    def rank(entry):
        if entry.get('kind') == 'state':
            tier = 0
        elif entry.get('reorganize'):
            tier = 1
        elif state_date and entry['date'] < state_date:
            tier = 2
        else:
            tier = 3
        return (tier, entry['date'], int(entry['id'][1:]))

    size = current_bytes(document)
    chosen = []
    for entry in sorted(pool, key=rank):
        if size <= target_bytes:
            break
        chosen.append(entry)
        size -= entry_view_bytes(entry)
    return chosen, size


def budget_facts(size):
    return {'currentBytes': size, 'currentTokensEstimate': estimate_tokens(size),
            'restructureAtTokens': RESTRUCTURE_AT_TOKENS, 'targetTokens': RESTRUCTURE_TARGET_TOKENS,
            'vendorLimitTokens': VENDOR_TOOL_RESULT_TOKENS}


# project_brief views. "current" is what a reader needs first and can finish: every owner rule in force, the state
# note, the newest entries in full up to ENTRY_WINDOW_BYTES (the same bound TEHarness uses for a scoped prompt), what was
# left out by id, and an index of the global notes. "orient" is a single-call orientation packet (state note, verbatim
# scoped rules + global rule digest, newest entries, tree & section offsets, optionally across several slugs via `also`).
# "document" is the whole stored document, oldest first.
VIEWS = ('current', 'orient', 'document')
SECTIONS = ('ALL', 'ORIENT', 'RULES', 'CURRENT', 'STATE', 'TREE', 'INDEX')
DEFAULT_BRIEF_LIMIT = 16000
ORIENT_DEFAULT_LIMIT = RESPONSE_MAX_BYTES
CODEX_ORIENT_MAX_BYTES = 24000
ORIENT_MIN_MAX_BYTES = 1024
ORIENT_ENVELOPE_RESERVE_BYTES = 768
SHORT_CAP_CLIENT_PATTERNS = ('codex',)
_SESSION_STATE = threading.local()


def is_short_cap_client(client_name):
    if not isinstance(client_name, str):
        return False
    low = client_name.strip().lower()
    return bool(low) and any(pat in low for pat in SHORT_CAP_CLIENT_PATTERNS)


def resolve_orient_max_bytes(client_name='', env=None):
    env_map = os.environ if env is None else env
    raw = env_map.get('KNOWLEDGE_ORIENT_MAX_BYTES')
    if raw is not None and str(raw).strip():
        try:
            val = int(str(raw).strip())
            if val >= ORIENT_MIN_MAX_BYTES:
                return min(val, RESPONSE_MAX_BYTES)
        except ValueError:
            pass
    if is_short_cap_client(client_name):
        return CODEX_ORIENT_MAX_BYTES
    return ORIENT_DEFAULT_LIMIT


def slice_utf8_prefix(content, offset, max_bytes):
    """Return the largest code-point slice content[offset:end] whose UTF-8 encoding fits in max_bytes."""
    if offset >= len(content) or max_bytes <= 0:
        return ''
    chunk = content[offset:offset + max_bytes]
    if len(chunk.encode('utf-8')) <= max_bytes:
        return chunk
    lo, hi = 0, len(chunk)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if len(chunk[:mid].encode('utf-8')) <= max_bytes:
            lo = mid
        else:
            hi = mid - 1
    return chunk[:max(1, lo)] if chunk else ''
ORIENT_GLOBAL_INLINE_BYTES = 8000
ORIENT_SINGLE_WINDOW_BYTES = 8000
ORIENT_MULTI_WINDOW_BYTES = 4000
ORIENT_MAX_NOTES = 5
SEARCH_INLINE_MAX_BYTES = 24000
ENTRY_WINDOW_BYTES = budget_bytes(RESTRUCTURE_AT_TOKENS)
# A brief whose state note is this many entries behind tells its next writer so.
STATE_BEHIND_ENTRIES = 10
HOW_TO_READ = ('Newest first. An owner rule wins over everything; a brief\'s state note is its current truth and wins over any '
               'older entry. An entry marked beforeStateNote was written before that note, and one with newerOnSubject has later '
               'entries on the same subject: read those before acting on it.')
INDEX_LINE_CHARS = 200
LIST_SUMMARY_CHARS = 120


def first_line(text, limit=INDEX_LINE_CHARS):
    """The first prose line of an entry, whitespace collapsed and cut at a word; never a rewrite."""
    line = next((x.strip() for x in text.splitlines()
                 if x.strip() and not x.lstrip().startswith(('#', '<!--', '|--', '```'))), '')
    if not line:
        line = next((x.strip().lstrip('#').strip() for x in text.splitlines() if x.strip().lstrip('#').strip()), '')
    line = ' '.join(line.split())
    if len(line) <= limit:
        return line
    cut = line[:limit].rsplit(' ', 1)[0] if ' ' in line[:limit] else line[:limit]
    return cut.rstrip(' ,;:') + ' …'


def render_view_entry(entry):
    """One entry for a reader: its id, date and provenance on one line, then the text exactly as stored."""
    head = f"### {entry['id']} — {entry['date']}"
    if entry.get('status'):
        head += ' — ' + entry['status']
    if entry.get('ownerApproved') and entry.get('status') != 'unreviewed':
        head += ' — owner-approved'
    if entry.get('kind') == 'state':
        head += ' — state note' + (f" v{entry['version']}" if entry.get('version') else '')
    if entry.get('by'):
        head += ' — by ' + entry['by']
    if entry.get('supersedes'):
        head += ' — supersedes ' + entry['supersedes']
    return head + '\n' + (display_text(entry) if entry['text'].strip() else '(this entry has no text)\n') + '\n\n'


def _rule_row(label, entry):
    row = {'scope': label, 'id': entry['id'], 'date': entry['date'], 'by': entry.get('by'),
           'status': entry.get('status'), 'quoteVerified': entry.get('quoteVerified'),
           'text': display_text(entry)}
    if entry.get('ownerApproved'):
        row['ownerApproved'] = True
    if entry.get('provenance'):
        row['provenance'] = entry['provenance']
    if 'captureVerified' in entry:
        row['captureVerified'] = entry['captureVerified']
    return row


def owner_rule_rows(documents, label, path):
    return [_rule_row(label, x)
            for x in documents[path]['current'] if x.get('kind') == 'rule' and x.get('status') != 'rejected']


def newest_window(entries, max_bytes):
    """(kept, omitted) of entries given oldest first: the newest that fit in max_bytes (always at least one), in the
    order given. The same selection a scoped prompt uses."""
    kept, size = set(), 0
    for position in range(len(entries)-1, -1, -1):
        cost = len(entries[position]['text'].encode())
        if size + cost > max_bytes and kept:
            break
        kept.add(position)
        size += cost
    return ([x for i, x in enumerate(entries) if i in kept], [x for i, x in enumerate(entries) if i not in kept])


def current_view(value, slug, window=ENTRY_WINDOW_BYTES):
    """The bounded reader's view of a brief: (text, segments, window facts). Deterministic for a revision."""
    documents, paths, parents = value['documents'], value['project_paths'], value['parents']
    chain = ancestry(parents, slug)
    rules = owner_rule_rows(documents, 'global', 'rules/global.md')
    for name in chain:
        rules += owner_rule_rows(documents, name, paths[name])
    entries = [x for x in documents[paths[slug]]['current'] if x.get('kind') != 'rule' and x.get('status') != 'rejected']
    states = [x for x in entries if x.get('kind') == 'state']
    notes = [x for x in entries if x.get('kind') != 'state']
    kept, omitted = newest_window(notes, window)
    shown = len(kept) + len(states)
    # The project heading is the one the lead guard looks for when it credits a complete read of the brief. A view
    # that leaves entries out is not that, so it carries a different heading (view document is the complete read).
    project = [f'## PROJECT {slug} — CURRENT\n\n' if not omitted else f'## {slug} — CURRENT, NEWEST ENTRIES ONLY (not a complete read of this brief)\n\n']
    if not entries:
        project.append('This brief has no CURRENT entries besides its owner rules.\n\n')
    elif omitted:
        project.append(f'{shown} of {len(entries)} entries in full, newest first. Older entries are named at the end of this section.\n\n')
    else:
        project.append(f'All {len(entries)} entries in full, newest first.\n\n')
    project += [render_view_entry(x) for x in reversed(states)]
    project += [render_view_entry(x) for x in reversed(kept)]
    facts = {'entries': len(entries), 'inFull': shown, 'omitted': len(omitted), 'windowBytes': window, 'complete': not omitted}
    if omitted:
        size = sum(len(x['text'].encode()) for x in omitted)
        days = sorted(x['date'][:10] for x in omitted)
        span = compact_ids([x['id'] for x in omitted])
        facts.update(omittedIds=span, omittedBytes=size)
        project.append(f'NOT SHOWN HERE: {len(omitted)} older entries, {span} (dated {days[0]} to '
                       f'{days[-1]}, {size} bytes). They are still CURRENT. Find what you need with project_search '
                       f'(slug "{slug}"), read one with project_entry, or read everything with project_brief view "document". '
                       'A brief this large should be split into child briefs (project_reorganize split).\n\n')
    tree = []
    if len(chain) > 1:
        tree.append(f'Parent briefs (their owner rules are above): {" > ".join(chain[:-1])}.\n')
    children = sorted(c for c, above in parents.items() if above == slug)
    if children:
        tree.append('Child briefs (work on one of them is scoped to it):\n'
                    + ''.join(f'- {c}: {first_line(value["projects"][c]["summary"])}\n' for c in children))
    untyped = [x for x in documents['rules/global.md']['current'] if x.get('kind') != 'rule' and x.get('status') != 'rejected']
    index = [f'## GLOBAL NOTES — INDEX\n\n{len(untyped)} global entries are not filed as owner rules; newest first, first line only. '
             'Read one in full with project_entry (slug "global").\n\n'] if untyped else []
    index += [f'- {x["id"]} {x["date"][:10]}{" " + x["status"] if x.get("status") else ""}: {first_line(x["text"])}\n'
              for x in reversed(untyped)]
    sections = [('rules', 'RULES', f'## OWNER RULES IN FORCE — {" > ".join(["global"] + chain)}\n\n' + render_rules(rules) + '\n'),
                (paths[slug], 'CURRENT', ''.join(project)),
                ('TREE.json', 'TREE', ('## BRIEF TREE\n\n' + ''.join(tree)) if tree else ''),
                ('rules/global.md', 'INDEX', ''.join(index))]
    pieces, segments, offset = [], [], 0
    for path, section, piece in sections:
        if not piece:
            continue
        if pieces:
            pieces.append('\n')
            offset += 1
        segments.append({'path': path, 'section': section, 'offset': offset, 'length': len(piece)})
        pieces.append(piece)
        offset += len(piece)
    return ''.join(pieces), segments, facts


def orient_view(value, slugs):
    """Compact single-call orientation across one or more active briefs without weakening owner-rule visibility."""
    documents, paths, parents = value['documents'], value['project_paths'], value['parents']
    global_rules = owner_rule_rows(documents, 'global', 'rules/global.md')
    global_rendered = render_rules(global_rules)
    global_bytes = len(global_rendered.encode('utf-8'))
    unreviewed_global = [r for r in global_rules if r.get('status') == 'unreviewed']
    global_sha = hashlib.sha256(global_rendered.encode('utf-8')).hexdigest()
    global_verbatim = global_bytes <= ORIENT_GLOBAL_INLINE_BYTES
    if global_verbatim:
        global_piece = f'## GLOBAL OWNER RULES IN FORCE ({len(global_rules)} active)\n\n' + global_rendered + '\n'
    else:
        rule_ids = [r['id'] for r in global_rules if isinstance(r.get('id'), str) and _DECISION_ID_RE.fullmatch(r['id'])]
        span = compact_ids(rule_ids) if rule_ids else 'none'
        g_parts = [
            f'## GLOBAL OWNER RULES IN FORCE ({len(global_rules)} active: {span}; sha256 {global_sha[:12]}; {global_bytes}B — all govern; section="RULES" for full text)\n',
        ]
        if unreviewed_global:
            g_parts.append('\nUnreviewed global rules:\n' + render_rules(unreviewed_global) + '\n')
        global_piece = ''.join(g_parts)

    sections = [('rules/global.md', 'GLOBAL_RULES', global_piece)]
    brief_meta = {}
    total_scoped_rules = 0
    unreviewed_scoped = 0
    note_budget = ORIENT_SINGLE_WINDOW_BYTES if len(slugs) == 1 else ORIENT_MULTI_WINDOW_BYTES

    for s in slugs:
        chain = ancestry(parents, s)
        scoped_rules = []
        for name in chain:
            scoped_rules += owner_rule_rows(documents, name, paths[name])
        total_scoped_rules += len(scoped_rules)
        unreviewed_scoped += sum(1 for r in scoped_rules if r.get('status') == 'unreviewed')
        _, cur_segments, _ = current_view(value, s)
        sec_offsets = {seg['section']: seg['offset'] for seg in cur_segments}
        entries = [x for x in documents[paths[s]]['current'] if x.get('kind') != 'rule' and x.get('status') != 'rejected']
        states = [x for x in entries if x.get('kind') == 'state']
        notes = [x for x in entries if x.get('kind') != 'state']
        kept, omitted = newest_window(notes, note_budget) if notes else ([], [])
        if len(kept) > ORIENT_MAX_NOTES:
            omitted = omitted + kept[:-ORIENT_MAX_NOTES]
            kept = kept[-ORIENT_MAX_NOTES:]
        state = states[-1] if states else None
        children = sorted(c for c, above in parents.items() if above == s)

        lines = [f'## BRIEF ORIENTATION — {s} (scope: {" > ".join(["global"] + chain)})\n']
        if len(chain) > 1:
            lines.append(f'Parent chain: {" > ".join(chain[:-1])}\n')
        if children:
            lines.append('Child briefs: ' + '; '.join(f'{c} ({first_line(value["projects"][c]["summary"], 80)})' for c in children) + '\n')
        if scoped_rules:
            lines.append('\n### SCOPED OWNER RULES IN FORCE\n' + render_rules(scoped_rules) + '\n')
        else:
            lines.append('\nScoped owner rules: 0 (global rules above govern).\n')
        lines.append('\n### STATE NOTE\n')
        if state:
            lines.append(render_view_entry(state))
        else:
            lines.append('No state note filed yet (write one with project_update op="set_state").\n\n')
        lines.append(f'### NEWEST CURRENT ENTRIES ({len(kept)} of {len(notes)} non-state entries shown, newest first)\n\n')
        if kept:
            lines += [render_view_entry(x) for x in reversed(kept)]
        else:
            lines.append('No non-state CURRENT entries.\n\n')
        if omitted:
            span = compact_ids([x['id'] for x in omitted])
            lines.append(f'Older CURRENT entries omitted ({len(omitted)}): {span} — use section="CURRENT" or project_search(slug="{s}", query="...").\n')

        piece = ''.join(lines)
        sections.append((paths[s], f'ORIENT:{s}' if len(slugs) > 1 else 'CURRENT', piece))
        brief_meta[s] = {
            'path': ['global'] + chain,
            'sectionOffsets': sec_offsets,
            'scopedRulesCount': len(scoped_rules),
            'stateNote': ({'decisionId': state.get('id'), 'version': state.get('version'), 'date': state['date']} if state else None),
            'entriesTotal': len(entries),
            'notesShown': len(kept),
            'notesOmitted': len(omitted),
        }

    pieces, segments, offset = [], [], 0
    for path, section, piece in sections:
        if not piece:
            continue
        if pieces:
            pieces.append('\n')
            offset += 1
        segments.append({'path': path, 'section': section, 'offset': offset, 'length': len(piece)})
        pieces.append(piece)
        offset += len(piece)

    meta = {
        'briefs': brief_meta,
        'ownerRules': {
            'globalCount': len(global_rules),
            'scopedCount': total_scoped_rules,
            'total': len(global_rules) + total_scoped_rules,
            'unreviewedCount': len(unreviewed_global) + unreviewed_scoped,
            'globalVerbatim': global_verbatim,
            'globalSha256': global_sha,
        },
    }
    return ''.join(pieces), segments, meta


def brief_view(documents, slug, include_history=False, project_path=None):
    """Global CURRENT, project CURRENT, then optional histories; exact offsets."""
    paths = [('rules/global.md','GLOBAL RULES'), (project_path or f'projects/{slug}/brief.md',f'PROJECT {slug}')]
    pieces, segments, offset = [], [], 0
    for section in (['current','history'] if include_history else ['current']):
        for path, label in paths:
            anchor_prefix = 'global-' if path=='rules/global.md' else f'project-{slug}-'
            piece = f'## {label} — {section.upper()}\n\n'+''.join(render_entry(x, section=='history', anchor_prefix) for x in documents[path][section])
            if pieces:
                pieces.append('\n\n')
                offset += 2
            segments.append({'path':path,'section':section.upper(),'offset':offset,'length':len(piece)})
            pieces.append(piece)
            offset += len(piece)
    return ''.join(pieces), segments


def _git_blob_oid(raw, oid_len=40):
    header = f'blob {len(raw)}\0'.encode('ascii')
    hasher = hashlib.sha256() if oid_len == 64 else hashlib.sha1()
    hasher.update(header)
    hasher.update(raw)
    return hasher.hexdigest()


class _LazyDocument(dict):
    """Document dict whose 'history' stays unloaded until accessed, keeping multi-MB history cold in RAM."""
    __slots__ = ('_loader',)

    def __init__(self, current, loader):
        super().__init__(current=current, history=None)
        self._loader = loader

    def has_loaded_history(self):
        return super().__getitem__('history') is not None

    def __getitem__(self, key):
        val = super().__getitem__(key)
        if key == 'history' and val is None and self._loader is not None:
            return self._loader()['history']
        return val

    def get(self, key, default=None):
        if key == 'history' and super().get('history') is None and self._loader is not None:
            return self._loader()['history']
        return super().get(key, default)


def _extract_history_lead_meta(history_entries):
    """Keep only compact review/author fields from HISTORY for lead_record() so multi-MB history texts stay cold."""
    rows = []
    for entry in history_entries:
        author = entry.get('by')
        if not isinstance(author, str):
            continue
        row = {'by': author, 'date': entry['date']}
        for field in ('rejectedBy', 'rejectedAt', 'reviewedBy', 'reviewedAt'):
            if entry.get(field):
                row[field] = entry[field]
        rows.append(row)
    return tuple(rows)


def _read_current_and_lead_meta(text):
    doc, recovered = read_stored_document(text)
    lead_meta = _extract_history_lead_meta(doc['history'])
    if recovered:
        # Needs canonical length rewrite on next commit: retain full document.
        return doc, True, lead_meta
    return doc['current'], False, lead_meta


def iter_blob_texts(repo, paths, timeout):
    """Stream selected immutable blobs one decoded string at a time to avoid holding all raw texts in RAM at once."""
    if not paths:
        return
    payload = git(repo, 'cat-file', '--batch', timeout=timeout, data=b''.join(x+b'\n' for x in paths.values()))
    pos = 0
    for name, oid in paths.items():
        end = payload.index(b'\n', pos)
        header = payload[pos:end].split()
        if len(header) != 3 or header[0] != oid or header[1] != b'blob':
            raise KnowledgeError('LAYOUT_INVALID', 'Unreadable selected blob', path=name)
        length = int(header[2]); pos = end + 1
        text = payload[pos:pos+length].decode('utf-8', 'strict')
        pos += length + 1
        yield name, text


def read_blob_texts(repo, paths, timeout):
    """Read only selected immutable blobs; historical payloads stay cold until recall."""
    return dict(iter_blob_texts(repo, paths, timeout))


# Git blobs are immutable, so what is derived from one (its parsed document, its search rows, its word set) is kept by
# blob id: a reload after one brief changed parses and indexes only that brief. Nothing kept here is ever mutated.
# Only the blobs of the newest snapshot are kept (retain_derived), so a server that runs for days holds one parsed
# copy of each brief, not one per revision it has seen.
_DERIVED = {}
_DERIVED_LOCK = threading.Lock()


def derived(kind, oid, build):
    key = (kind, oid.decode() if isinstance(oid, bytes) else oid)
    with _DERIVED_LOCK:
        hit = _DERIVED.get(key)
    if hit is None:
        hit = build()
        with _DERIVED_LOCK:
            _DERIVED[key] = hit
    return hit


_RETAINED = {}


def retain_derived(repo, blob_ids):
    """Keep what the current snapshot of each repository read in this process uses; drop the rest. A blob id names its
    content, so one cache serves every repository; each keeps its own snapshot's blobs."""
    with _DERIVED_LOCK:
        _RETAINED[str(repo)] = frozenset(blob_ids)
        keep = frozenset().union(*_RETAINED.values())
        for key in [key for key in _DERIVED if key[1] not in keep]:
            del _DERIVED[key]


def _fast_git_dir(repo):
    """Resolve standard .git directory without spawning a subprocess; None falls back to git rev-parse."""
    root = Path(repo)
    dot = root / '.git'
    if dot.is_dir() and not (dot / 'commondir').exists() and (dot / 'HEAD').is_file():
        return dot.resolve()
    if (root / 'HEAD').is_file() and (root / 'objects').is_dir() and not (root / 'commondir').exists():
        return root.resolve()
    return None


def _fast_symbolic_head(repo, git_dir=None):
    gdir = git_dir or _fast_git_dir(repo)
    if gdir is None or (gdir / 'reftable').exists() or (gdir / 'commondir').exists():
        return None
    try:
        raw = (gdir / 'HEAD').read_text(encoding='utf-8').strip()
    except (OSError, UnicodeError):
        return None
    if raw.startswith('ref: refs/heads/'):
        branch = raw[len('ref: refs/heads/'):].strip()
        return branch if branch else None
    return None


def _fast_read_ref(repo, target='HEAD', git_dir=None):
    """Zero-TTL ref lookup for standard files-backend Git clones; None falls back to git rev-parse."""
    gdir = git_dir or _fast_git_dir(repo)
    if gdir is None or (gdir / 'reftable').exists() or (gdir / 'commondir').exists():
        return None
    ref = target
    for _ in range(5):
        if _HEX_OID_RE.fullmatch(ref):
            return ref
        if ref != 'HEAD' and not ref.startswith('refs/'):
            return None
        loose = gdir / ref
        if loose.is_file():
            try:
                raw = loose.read_text(encoding='utf-8').strip()
            except (OSError, UnicodeError):
                return None
            if raw.startswith('ref:'):
                ref = raw[4:].strip()
                continue
            return raw if _HEX_OID_RE.fullmatch(raw) else None
        if ref == 'HEAD':
            return None
        packed = gdir / 'packed-refs'
        if packed.is_file():
            try:
                for line in packed.read_text(encoding='utf-8').splitlines():
                    if not line or line.startswith(('#', '^')):
                        continue
                    parts = line.split(' ', 1)
                    if len(parts) == 2 and parts[1].strip() == ref and _HEX_OID_RE.fullmatch(parts[0]):
                        return parts[0]
            except (OSError, UnicodeError):
                return None
        return None
    return None


def read_snapshot(repo, timeout, *, lazy_history=False):
    revision = _fast_read_ref(repo) or git(repo, 'rev-parse', 'HEAD', timeout=timeout).decode().strip()
    entries = git(repo, 'ls-tree', '-rz', revision, timeout=timeout).split(b'\0')
    paths, tree = {}, {}
    for entry in filter(None, entries):
        info, path = entry.split(b'\t', 1)
        name = path.decode('utf-8', 'strict')
        tree[name] = info.split()
        if name in ('INDEX.md','MANIFEST.json','rules/global.md',TREE_FILE):
            mode, typ, oid = info.split()
            if mode not in (b'100644', b'100755') or typ != b'blob':
                if name == TREE_FILE:
                    raise KnowledgeError('LAYOUT_INVALID', 'TREE.json must be an ordinary file')
                raise KnowledgeError('LAYOUT_INVALID', 'Brief layout must contain ordinary files')
            paths[name] = oid
    if not {'INDEX.md','MANIFEST.json','rules/global.md'} <= paths.keys():
        raise KnowledgeError('LAYOUT_INVALID', 'Missing INDEX.md, MANIFEST.json or rules/global.md')
    files = read_blob_texts(repo,paths,timeout)
    active_blobs = {}
    manifest = json.loads(files['MANIFEST.json'])
    if not isinstance(manifest, dict):
        raise KnowledgeError('LAYOUT_INVALID', 'Manifest must be an object')
    projects, project_paths, archived = {}, {}, {}
    unmapped = False
    for line in files['INDEX.md'].splitlines():
        if line.startswith('#'):
            unmapped = line == '## Unmapped titles'
        if unmapped and _INDEX_UNMAPPED_RE.fullmatch(line):
            continue
        match = _INDEX_LINE.fullmatch(line)
        if not match:
            if line.lstrip().startswith(('- ', '* ', '+ ')):
                raise KnowledgeError('LAYOUT_INVALID', 'Unrecognized INDEX entry: '+line, row=line)
            continue
        slug, state, body = match.groups()
        path = f'projects/{slug}/brief.md'
        link = _INDEX_LINK_RE.fullmatch(body)
        if link:
            path = link[1]
            parts = path.split('/')
            if (not all(_SAFE_PART_RE.fullmatch(p) and p not in ('.','..') for p in parts)
                    or not (path.startswith(f'projects/{slug}/') or path == f'archive/{slug}.md')):
                raise KnowledgeError('LAYOUT_INVALID', 'Unsafe INDEX brief link: '+line, row=line)
        elif state is None:
            raise KnowledgeError('LAYOUT_INVALID', 'Unrecognized INDEX entry: '+line, row=line)
        if state == 'archive' or (link and ('archive' in path.split('/')[:-1])):
            if slug in archived or slug in projects:
                raise KnowledgeError('LAYOUT_INVALID', 'Duplicate INDEX slug', slug=slug)
            archived[slug] = {'slug': slug, 'path': path}
            continue
        if slug in projects or slug in archived or path not in tree:
            raise KnowledgeError('LAYOUT_INVALID', 'Duplicate INDEX slug or missing brief: '+line, slug=slug, row=line)
        if path not in files:
            mode, typ, oid = tree[path]
            if mode not in (b'100644', b'100755') or typ != b'blob':
                raise KnowledgeError('LAYOUT_INVALID', 'INDEX brief must be an ordinary file: '+line, row=line)
            active_blobs[path] = oid
        project_paths[slug] = path
        fields = [] if link else body.split('; ')
        locations = {}
        while len(fields) > 1 and _LOC_HOST_RE.match(fields[-1]):
            host, path = fields.pop().split(':', 1)
            if host in locations:
                raise KnowledgeError('LAYOUT_INVALID', 'Duplicate machine location', slug=slug)
            locations[host] = path
        projects[slug] = {'slug':slug, 'summary':'; '.join(fields), 'locations':dict(sorted(locations.items()))}
    parents, tree_error = {}, None
    if TREE_FILE in tree:
        if TREE_FILE not in files:
            mode, typ, oid = tree[TREE_FILE]
            if mode not in (b'100644', b'100755') or typ != b'blob':
                raise KnowledgeError('LAYOUT_INVALID', 'TREE.json must be an ordinary file')
            files[TREE_FILE] = git(repo, 'cat-file', 'blob', oid.decode(), timeout=timeout).decode('utf-8', 'strict')
        parents, tree_error = parse_tree(files[TREE_FILE], set(projects))
    for slug in projects:
        projects[slug]['parent'] = parents.get(slug)
        projects[slug]['children'] = sorted(c for c, p in parents.items() if p == slug)
    documents, blobs, needs_rewrite, history_lead_meta = {}, {}, set(), {}
    history_cache = OrderedDict()
    corrected_lengths = 0

    def _make_history_loader(doc_path, blob_oid):
        def _load_full():
            if doc_path in history_cache:
                history_cache.move_to_end(doc_path)
                return history_cache[doc_path]
            raw_text = git(repo, 'cat-file', 'blob', blob_oid, timeout=timeout).decode('utf-8', 'strict')
            full, _ = read_stored_document(raw_text)
            history_cache[doc_path] = full
            while len(history_cache) > HISTORY_CACHE_MAX:
                history_cache.popitem(last=False)
            return full
        return _load_full

    def _ingest_doc(path, text):
        nonlocal corrected_lengths
        blob_oid = tree[path][2].decode()
        blobs[path] = blob_oid
        if text.startswith(DOCUMENT_MAGIC):
            if lazy_history:
                payload_doc, recovered, lead_meta = derived('stored-current', blob_oid, lambda: _read_current_and_lead_meta(text))
                history_lead_meta[path] = lead_meta
                if recovered:
                    documents[path] = payload_doc
                else:
                    documents[path] = _LazyDocument(payload_doc, _make_history_loader(path, blob_oid))
            else:
                documents[path], recovered = derived('stored-document', blob_oid, lambda: read_stored_document(text))
            corrected_lengths += int(recovered)
            if recovered:
                needs_rewrite.add(path)
        else:
            migration_date = git(repo,'log','-1','--format=%cI',revision,'--',path,timeout=timeout).decode().strip()
            documents[path] = parse_document(migrate_w4(text.encode(), migration_date).decode())
            # The migrated form depends on the commit date as well as the bytes.
            blobs[path] += ':'+migration_date
            needs_rewrite.add(path)

    _ingest_doc('rules/global.md', files['rules/global.md'])
    if lazy_history:
        for path, text in iter_blob_texts(repo, active_blobs, timeout):
            _ingest_doc(path, text)
    else:
        files.update(read_blob_texts(repo, active_blobs, timeout))
        for path in active_blobs:
            _ingest_doc(path, files[path])
    for slug in projects:
        path = project_paths[slug]
        if not projects[slug]['summary']:
            projects[slug]['summary'] = next((line.strip() for entry in documents[path]['current']
                for line in entry['text'].splitlines() if line.strip() and not line.lstrip().startswith(('#','<!--'))), '')
    # In server lazy mode, retain only small structural files (INDEX.md, TREE.json); parsed briefs live in documents
    # and unchanged blobs are compared by Git blob OID on commit instead of pinning ~60 MB of raw text in RAM.
    kept_files = {name: files[name] for name in ('INDEX.md', TREE_FILE) if name in files} if lazy_history else files
    retain_derived(repo, set(blobs.values()))
    # Brief views, word sets and search index are built on first use (see Knowledge._view, _brief_tokens, _search_index).
    return {'revision':revision, 'files':kept_files, 'projects':dict(sorted(projects.items())), 'documents':documents,'project_paths':project_paths,
            'archived': archived, 'tree': tree, 'blobs': blobs, 'views': OrderedDict(), 'correctedLengthDocuments': corrected_lengths,
            'needsRewrite': frozenset(needs_rewrite), 'historyLeadMeta': history_lead_meta, 'historyCache': history_cache,
            'parents':parents, 'treeError':tree_error}


def snapshot_recovery_allowed(code, sync_policy):
    # A stale malformed snapshot may be fixed upstream. Keep the ordinary
    # sync policy and every origin/worktree/history guard; never accept it as empty.
    return sync_policy == 'background' and code in ('DOCUMENT_INVALID', 'LAYOUT_INVALID')


def render_rules(rules, untyped_global=0):
    lines = [f'OWNER RULES IN FORCE ({len(rules)} active; follow every reviewed rule below; newest overrides older):' if rules else
             'OWNER RULES IN FORCE: none are filed as rule entries on this path.']
    for r in rules:
        author = r.get('by') or 'unknown'
        if r.get('status') == 'unreviewed':
            tag = f'unreviewed change by {author}'
        else:
            tag = 'reviewed, owner-approved' if r.get('ownerApproved') else 'reviewed'
        lines.append(f'- [{r["scope"]} {r["id"]}, {r["date"][:10]}, {tag}] {r["text"].strip()}')
    if untyped_global:
        lines.append(f'NOTE: global has {untyped_global} entries not filed as owner rules. Owner rules inside them reach work only '
                     'after a lead files each as a rule entry (project_update kind rule, scope global).')
    return '\n'.join(lines)


def render_leaf(leaf, children=()):
    lines = []
    if leaf.get('slug'):
        lines.append(f'BRIEF {leaf["slug"]}: {len(leaf["entries"])} CURRENT entries'
                     + (f' of {len(leaf["entries"])+len(leaf["omitted"])}' if leaf['omitted'] else ' (all)') + ', oldest first:')
        for x in leaf['entries']:
            tag = '' if x['kind'] == 'note' else f' {x["kind"]}'
            lines.append(f'- [{x["id"]} {x["date"][:10]}{tag}] {x["text"].strip()}')
        if leaf['splitNeeded']:
            lines.append(f'LEFT OUT FOR SIZE: {compact_ids(leaf["omitted"])} ({leaf["bytes"]} bytes in all). This brief is too large to '
                         'carry whole: a lead must split it into child briefs (project_reorganize split).')
    if children:
        lines.append('CHILD BRIEFS (work on one of them is scoped to it): '
                     + '; '.join(f'{c["slug"]}: {c["summary"]}' for c in children))
    return '\n'.join(lines)


def render_pending(pending, total):
    if not total:
        return ''
    lines = [f'GUARDIAN DUTY: {total} Knowledge changes by other leads wait for your review '
             '(knowledge_review approve or reject, with what you checked). Oldest rule changes first:']
    for x in pending:
        lines.append(f'- [{x["scope"]} {x["id"]} {x["kind"]} by {x["by"]}, {x["date"][:10]}] {" ".join(x["text"].split())[:300]}')
    return '\n'.join(lines)


def render_scope_packet(packet):
    """Deterministic prompt text for a scope packet."""
    parts = [f'KNOWLEDGE SCOPE {" > ".join(packet["path"])} (revision {packet["revision"][:12]}). TEHarness put this here; it is the '
             'context this work must follow.', render_rules(packet['rules'], packet['untypedGlobalEntries']),
             render_leaf(packet['leaf'], packet['children']), render_pending(packet['pendingReview'], packet['pendingReviewTotal'])]
    if packet.get('treeError'):
        parts.append('TREE PROBLEM: ' + packet['treeError'])
    return '\n'.join(x for x in parts if x)


class Knowledge:
    def __init__(self, config, *, check_guard=True, lazy_snapshot=False):
        self.config = config
        if check_guard:
            guard(config.interior)
        # The lead this server was launched for (TEHarness passes --actor). Its writes are attributed to it and wait for
        # another lead's review; without an actor (an owner session) writes are recorded as reviewed, as before.
        self.actor = None
        self.conversation = None
        self._client_name = ''
        self._orient_max_bytes = None
        # Briefs each lead declared it is working on (knowledge_scope), kept beside the instance configuration.
        self.scope_file = None
        self._snapshot = None
        self._git_dir = None
        self._lazy_deferred = False
        self._state_lock, self._operation_lock = threading.Lock(), threading.Lock()
        self._sync_thread = None
        self._waited_thread = None
        self._last_attempt = 0
        self._sync = {'lastSync':None, 'lastAttempt':None, 'state':'never', 'error':None}
        self._attempts = []
        self._origin_revision = None
        self._sync_file = None
        self._origin = config.origin
        if config.repo.exists():
            if lazy_snapshot:
                self._origin = self._read_origin()
                self._lazy_deferred = True
            else:
                try:
                    self._load()
                except KnowledgeError as error:
                    if not snapshot_recovery_allowed(error.code, config.sync):
                        raise
                    # Startup must be able to reach a corrected origin even when
                    # parsing the old commit failed before the background thread.
                    self._last_attempt = time.monotonic()
                    self._sync_once()
                    if self._snapshot is None:
                        raise
                self._restore_sync_state()
        elif not config.origin:
            raise KnowledgeError('REPO_MISSING', 'Configured repository does not exist')
        if config.sync == 'background' and not lazy_snapshot:
            self.maybe_sync()

    def _resolve_git_dir(self):
        if self._git_dir is not None and self._git_dir.exists():
            return self._git_dir
        fast = _fast_git_dir(self.config.repo)
        if fast is not None:
            self._git_dir = fast
            return fast
        directory = Path(git(self.config.repo, 'rev-parse', '--absolute-git-dir', timeout=self.config.timeout).decode().strip())
        self._git_dir = directory
        return directory

    def _read_origin(self):
        try:
            origin = git(self.config.repo, 'remote', 'get-url', 'origin', timeout=self.config.timeout).decode().strip()
        except KnowledgeError:
            origin = None
        if origin and (re.search(r'://[^/]*@', origin) and not origin.startswith('ssh://') or re.search(r'://[^/]*:[^/@]*@|[?\x00\r\n]', origin)):
            raise KnowledgeError('ORIGIN_UNSAFE', 'Use an origin without embedded authentication or query parameters')
        if origin and not re.search(r'^[a-zA-Z][a-zA-Z0-9+.-]*://|^[^/]+:', origin):
            origin = str((self.config.repo / origin).resolve())
        if self.config.origin and origin != self.config.origin:
            raise KnowledgeError('ORIGIN_MISMATCH', 'Configured origin differs from clone origin')
        return origin

    def _load(self):
        # Validate transport identity before parsing or attempting any recovery.
        origin = self._read_origin()
        snapshot = read_snapshot(self.config.repo, self.config.timeout, lazy_history=True)
        with self._state_lock:
            self._snapshot, self._origin = snapshot, origin
        self._refresh_origin_revision()

    def _full_document(self, value, path):
        """Return a plain full document dict (CURRENT + HISTORY) for one active brief via the bounded LRU."""
        doc = value['documents'][path]
        if not isinstance(doc, _LazyDocument) or doc.has_loaded_history():
            return doc
        cache = value.setdefault('historyCache', OrderedDict())
        if path in cache:
            cache.move_to_end(path)
            return cache[path]
        oid = value['tree'][path][2].decode()
        text = git(self.config.repo, 'cat-file', 'blob', oid, timeout=self.config.timeout).decode('utf-8', 'strict')
        full, _ = read_stored_document(text)
        cache[path] = full
        while len(cache) > HISTORY_CACHE_MAX:
            cache.popitem(last=False)
        return full

    @staticmethod
    def _moved_next_call(value, dest_slug, dest_id):
        if dest_slug in value.get('archived', {}):
            return {'tool': 'graveyard_read', 'arguments': {'slug': dest_slug}}
        return {'tool': 'project_entry', 'arguments': {'slug': dest_slug, 'decision_id': dest_id}}

    def _refresh_origin_revision(self):
        try:
            gdir = self._resolve_git_dir() if self.config.repo.exists() else None
            branch = _fast_symbolic_head(self.config.repo, gdir) or git(self.config.repo,'symbolic-ref','--short','HEAD',timeout=self.config.timeout).decode().strip()
            revision = _fast_read_ref(self.config.repo, 'refs/remotes/origin/'+branch, gdir)
            if revision is None:
                revision = git(self.config.repo,'rev-parse','--verify','refs/remotes/origin/'+branch,timeout=self.config.timeout).decode().strip()
            with self._state_lock:
                self._origin_revision = revision
        except KnowledgeError:
            pass


    def _read_sync_record(self):
        """The sync record stored beside the clone when it is well formed, else None. A damaged, hand-edited or
        foreign file is never trusted and never breaks a read."""
        if self._sync_file is None:
            return None
        try:
            stored = json.loads(self._sync_file.read_text())
            if not isinstance(stored, dict) or stored.get('version') != 1:
                return None
            sync, attempts = stored['sync'], stored['attempts']
            if not isinstance(sync, dict) or not isinstance(attempts, list) or set(self._sync) - sync.keys():
                return None
            for attempt in attempts:
                if datetime.fromisoformat(attempt['time']).tzinfo is None:
                    return None
                reason = attempt.get('reason')
                if attempt['result'] not in ('ok','failed') or not (reason is None or (isinstance(reason, str) and 0 < len(reason) <= 200 and reason.isprintable())):
                    return None
            # Every stamp this server writes carries its offset. One without it cannot be compared with now.
            if sync['lastSync'] is not None and datetime.fromisoformat(sync['lastSync']).tzinfo is None:
                return None
            return stored
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return None

    def _restore_sync_state(self):
        directory = self._resolve_git_dir()
        self._sync_file = directory/'knowledge-sync.json'
        stored = self._read_sync_record()
        if stored is None:
            return
        with self._state_lock:
            self._sync = {key:stored['sync'][key] for key in self._sync}
            self._attempts = stored['attempts'][-self.config.attempt_history:]
            origin_revision = stored.get('originRevision')
            if stored.get('localRevision')==self._snapshot['revision'] and isinstance(origin_revision,str) and re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}',origin_revision):
                self._origin_revision = origin_revision

    def _save_sync_state(self):
        if self._sync_file is None:
            directory = self._resolve_git_dir()
            self._sync_file = directory/'knowledge-sync.json'
        with self._state_lock:
            payload = json.dumps({'version':1,'sync':self._sync,'attempts':self._attempts,
                                  'originRevision':self._origin_revision,
                                  'localRevision':self._snapshot['revision'] if self._snapshot else None})
        descriptor, name = tempfile.mkstemp(prefix='knowledge-sync-', dir=self._sync_file.parent)
        with os.fdopen(descriptor,'w') as handle:
            handle.write(payload)
        os.replace(name, self._sync_file)

    def sync_header(self, local_revision=None):
        """Cached only: no disk reads, waiting, or network operations on reads."""
        with self._state_lock:
            state = dict(self._sync)
            attempt = dict(self._attempts[-1]) if self._attempts else None
            origin_revision = self._origin_revision
            revision = local_revision or (self._snapshot['revision'] if self._snapshot else None)
        stamp = state['lastSync']
        age = max(0, (datetime.now(timezone.utc)-datetime.fromisoformat(stamp)).total_seconds()) if stamp else None
        # A failed attempt makes the copy doubtful only while no successful sync is newer than it (this process's own, or
        # one another process recorded for the shared clone and this one adopted).
        failed = bool(attempt and attempt['result']=='failed' and (not stamp or datetime.fromisoformat(attempt['time']) > datetime.fromisoformat(stamp)))
        warning = 'this copy may be outdated' if failed or age is None or age > self.config.stale_after else None
        lines = ['SYNC', 'Last successful sync: '+(f'{stamp} UTC; age {age:.1f}s' if stamp else 'unknown; age unknown')]
        lines.append('Last attempt: '+(attempt['time']+' UTC; '+attempt['result']+((': '+attempt['reason']) if attempt.get('reason') else '') if attempt else 'none'))
        lines += ['Local revision: '+(revision or 'unknown'), 'Origin revision (last known): '+(origin_revision or 'unknown')]
        if warning:
            lines.append(warning)
        return {'lastSuccessfulSync':stamp,'ageSeconds':age,'lastAttempt':attempt,
                'inProgress':state['state']=='running','localRevision':revision,'originRevision':origin_revision,
                'staleAfterSeconds':self.config.stale_after,'warning':warning,'text':'\n'.join(lines)}

    @contextmanager
    def repo_lock(self, wait=0):
        """Exclusive use of the clone across threads and processes. Waits up to `wait` seconds for a sync or
        update that another process sharing this clone is running, instead of failing at once."""
        deadline = time.monotonic()+max(0, wait)
        acquired = self._operation_lock.acquire(timeout=wait) if wait > 0 else self._operation_lock.acquire(blocking=False)
        if not acquired:
            raise KnowledgeError('REPO_BUSY', 'Another sync or update in this process is still running; retry')
        handle = None
        lock_token = None
        try:
            directory = self._resolve_git_dir()
            lock_path = directory/'knowledge.lock'
            handle = open(lock_path, 'a+b')
            while True:
                try:
                    lock_token = _acquire_file_lock(handle, lock_path, non_blocking=True)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise KnowledgeError('REPO_BUSY', 'Another knowledge process held the repository for the whole wait; retry')
                    time.sleep(0.05)
            yield
        finally:
            if handle:
                _release_file_lock(handle, lock_token)
                handle.close()
            self._operation_lock.release()

    def _follow_head(self):
        """Another process sharing this clone may have advanced it; reload if HEAD moved."""
        if not self.config.repo.exists():
            return
        try:
            gdir = self._git_dir if (self._git_dir is not None and self._git_dir.exists()) else _fast_git_dir(self.config.repo)
            if gdir is not None:
                self._git_dir = gdir
            head = _fast_read_ref(self.config.repo, 'HEAD', gdir)
            if head is None:
                head = git(self.config.repo, 'rev-parse', 'HEAD', timeout=self.config.timeout).decode().strip()
            with self._state_lock:
                current = self._snapshot['revision'] if self._snapshot else None
            if head != current:
                self._load()
        except KnowledgeError:
            pass

    def _stale(self):
        with self._state_lock:
            stamp = self._sync['lastSync']
        if not stamp:
            return True
        return (datetime.now(timezone.utc)-datetime.fromisoformat(stamp)).total_seconds() > self.config.stale_after

    def _await_sync(self, wait):
        """Give the sync that is running a bounded time to finish, once per sync: a read then answers from the copy
        that sync brings instead of the one before it, and a slow or unreachable origin costs one short wait."""
        if wait <= 0 or self.config.sync != 'background':
            return
        with self._state_lock:
            thread = self._sync_thread
            if thread is None or not thread.is_alive() or thread is self._waited_thread:
                return
            self._waited_thread = thread
        thread.join(wait)

    def snapshot(self, wait=None):
        if getattr(self, '_lazy_deferred', False) and self._snapshot is None and self.config.repo.exists():
            self._lazy_deferred = False
            self._load()
            self._restore_sync_state()
        self._follow_head()
        self.maybe_sync()
        # A due sync was just started (or is running): wait a bounded time for it, so a read after a quiet
        # stretch is current instead of answering from the copy before the sync or warning that it may be outdated.
        if self._stale():
            self._await_sync(self.config.read_wait if wait is None else wait)
        with self._state_lock:
            value = self._snapshot
        if value is None:
            raise KnowledgeError('REPO_NOT_READY', 'Initial clone has not completed; check knowledge_status')
        return value

    def _adopt_shared_sync(self):
        """Every server process on a host shares one clone and records its syncs beside it. A newer successful sync
        recorded there is this copy's freshness too: adopt it, instead of reporting a stale copy that is in fact
        current or fetching again. Returns the adopted sync's age in seconds, or None when nothing newer is there."""
        stored = self._read_sync_record()
        if stored is None:
            return None
        sync, stamp = stored['sync'], stored['sync']['lastSync']
        if not stamp or sync.get('state') not in ('ok','failed'):
            return None
        moment = datetime.fromisoformat(stamp)
        # A record dated in the future (a clock that stepped back, a damaged file) is never taken as fresh: it would
        # stop this process from syncing until the clock caught up.
        if moment > datetime.now(timezone.utc)+SYNC_CLOCK_TOLERANCE:
            return None
        origin_revision, local_revision = stored.get('originRevision'), stored.get('localRevision')
        with self._state_lock:
            mine = self._sync['lastSync']
            if self._sync['state'] == 'running' or (mine and datetime.fromisoformat(mine) >= moment):
                return None
            # Freshness only. The other process's attempts (a fetch of its own that failed after this sync, for
            # instance) are its facts, not this copy's: this process keeps its own attempt history.
            self._sync = {**self._sync, 'lastSync':stamp, 'state':'ok', 'error':None}
            if (self._snapshot and local_revision == self._snapshot['revision'] and isinstance(origin_revision,str)
                    and re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}',origin_revision)):
                self._origin_revision = origin_revision
        return max(0, (datetime.now(timezone.utc)-moment).total_seconds())

    def maybe_sync(self):
        if self.config.sync != 'background':
            return
        with self._state_lock:
            if self._sync_thread and self._sync_thread.is_alive():
                return
            if time.monotonic()-self._last_attempt < self.config.interval:
                return
        # A sync is due. Another process sharing this clone may have just done it.
        self._adopt_shared_sync()
        with self._state_lock:
            if self._sync_thread and self._sync_thread.is_alive():
                return
            stamp = self._sync['lastSync'] if self._sync['state'] == 'ok' else None
            age = (datetime.now(timezone.utc)-datetime.fromisoformat(stamp)).total_seconds() if stamp else None
            if age is not None and age < -SYNC_CLOCK_TOLERANCE.total_seconds():
                age = None  # dated in the future: unknown, so sync
            elif age is not None:
                age = max(0, age)
            # A process that has not synced yet still syncs for itself unless the clone was synced moments ago (a new
            # session's first read should be current); a running process takes any sync younger than one interval.
            recent = min(RECENT_SYNC_SECONDS, self.config.interval) if self._last_attempt == 0 else self.config.interval
            if age is not None and age < recent:
                # Due again when that sync is one interval old.
                self._last_attempt = time.monotonic()-age
                return
            if time.monotonic()-self._last_attempt < self.config.interval:
                return
            self._last_attempt = time.monotonic()
            self._sync.update(state='running')
            self._sync_thread = threading.Thread(target=self._sync_once, daemon=True)
            self._sync_thread.start()

    def _recover_interrupted_fast_forward(self, status):
        """Finish a Git fast-forward whose entire checkout landed before its branch ref."""
        entries = status.rstrip(b'\0').split(b'\0')
        if not entries or any(entry[:3] not in (b'M  ', b'A  ', b'D  ', b'T  ') for entry in entries):
            return False
        git_dir = self._resolve_git_dir()
        if any((git_dir/name).exists() for name in (
                'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply',
                'rebase-merge', 'sequencer', 'index.lock')):
            return False

        def read(*args):
            return git(self.config.repo, *args, timeout=self.config.timeout)

        try:
            head = read('rev-parse', '--verify', 'HEAD').decode().strip()
            if read('rev-parse', '--verify', 'ORIG_HEAD').decode().strip() != head:
                return False
            branch = read('symbolic-ref', '--short', 'HEAD').decode().strip()
            target = read('rev-parse', '--verify', 'refs/remotes/origin/'+branch).decode().strip()
            if target == head:
                return False
            read('merge-base', '--is-ancestor', head, target)
            if read('diff', '--cached', '--name-only', '-z', '--no-ext-diff', target):
                return False
        except KnowledgeError as error:
            if error.code != 'GIT_FAILED':
                raise
            return False

        # The clean worktree relative to the index and exact upstream index identity
        # prove that a reference-only update preserves every checked-out byte.
        read('update-ref', '-m', 'knowledge: finish interrupted fast-forward', 'HEAD', target, head)
        return True

    def _recover_interrupted_checkout(self):
        """Finish a fast-forward checkout that stopped after writing worktree files but before the index or branch moved.

        Git updates the worktree, then the index, then the branch. Stopped between them (seen in production after
        project_update had already pushed its commit), the clone keeps unstaged or staged copies of a commit that origin
        published, so every later sync and update refused DIRTY_REPO. The recovery finds the earliest commit X on the
        ancestry path from HEAD to origin's branch such that every path differing from HEAD, in the index or the
        worktree, holds exactly X's bytes and mode in the worktree, and X's or HEAD's entry in the index. Every byte on
        disk then already exists on origin, so moving index and branch to X loses nothing. A merge must have started at
        HEAD (ORIG_HEAD), and any other Git operation, unmerged or ignored entry, symlink, or byte that no published
        commit holds leaves the clone untouched for a person to inspect. Call with repo_lock held."""
        repo = self.config.repo
        git_dir = self._resolve_git_dir()
        if any((git_dir/name).exists() for name in (
                'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply',
                'rebase-merge', 'sequencer', 'index.lock')):
            return False

        def read(*args, data=None):
            return git(repo, *args, timeout=self.config.timeout, data=data)

        def names(raw):
            return {name for name in raw.split(b'\0') if name}

        def tree(commit, paths):
            entries = {}
            for row in read('ls-tree', '-z', '--full-tree', commit, '--', *paths).split(b'\0'):
                if row:
                    meta, name = row.split(b'\t', 1)
                    mode, kind, blob = meta.split(b' ')
                    entries[name] = (mode, kind, blob)
            return entries

        try:
            head = read('rev-parse', '--verify', 'HEAD').decode().strip()
            if read('rev-parse', '--verify', 'ORIG_HEAD').decode().strip() != head:
                return False
            branch = read('symbolic-ref', '--short', 'HEAD').decode().strip()
            try:
                # Learn what origin published; a fetch changes no file in the worktree or index.
                read('fetch', 'origin')
            except KnowledgeError as error:
                if error.code not in ('GIT_FAILED', 'GIT_TIMEOUT'):
                    raise
            target = read('rev-parse', '--verify', 'refs/remotes/origin/'+branch).decode().strip()
            if target == head:
                return False
            read('merge-base', '--is-ancestor', head, target)
            if read('ls-files', '-z', '--unmerged'):
                return False
            if read('ls-files', '-z', '--others', '--ignored', '--exclude-standard'):
                return False
            dirty = (names(read('diff', '--name-only', '-z', '--no-renames', 'HEAD'))
                     | names(read('diff', '--cached', '--name-only', '-z', '--no-renames', 'HEAD'))
                     | names(read('ls-files', '-z', '--others', '--exclude-standard')))
            if not dirty or any(b'\n' in name for name in dirty):
                return False
            paths = sorted(dirty)
            root = Path(os.path.realpath(repo))
            on_disk = {}
            for name in paths:
                path = root/os.fsdecode(name)
                # No component may be a symlink: the bytes must be the clone's own files.
                parts = Path(os.fsdecode(name)).parts
                for depth in range(1, len(parts)+1):
                    part = root.joinpath(*parts[:depth])
                    if os.path.islink(part):
                        return False
                if not os.path.lexists(path):
                    on_disk[name] = None
                    continue
                info = os.lstat(path)
                if not stat.S_ISREG(info.st_mode):
                    return False
                on_disk[name] = [bool(info.st_mode & 0o100)]
            present = [name for name in paths if on_disk[name] is not None]
            if present:
                hashes = read('hash-object', '--stdin-paths',
                              data=b'\n'.join(present)+b'\n').split()
                if len(hashes) != len(present):
                    return False
                for name, blob in zip(present, hashes):
                    on_disk[name].append(blob)
            indexed = {}
            for row in read('ls-files', '-z', '--stage', '--', *paths).split(b'\0'):
                if row:
                    meta, name = row.split(b'\t', 1)
                    mode, blob, stage = meta.split(b' ')
                    if stage != b'0':
                        return False
                    indexed[name] = (mode, blob)
            before = tree(head, paths)
            candidates = read('rev-list', '--reverse', '--ancestry-path', f'{head}..{target}').split()
            if not candidates or len(candidates) > CHECKOUT_RECOVERY_CANDIDATES:
                return False
            chosen = None
            for candidate in candidates:
                commit = candidate.decode()
                changed = names(read('diff', '--name-only', '-z', '--no-renames', head, commit))
                if not dirty <= changed:
                    continue
                after = tree(commit, paths)
                if all(self._checkout_path_matches(name, on_disk[name], indexed.get(name), before.get(name),
                                                   after.get(name)) for name in paths):
                    chosen = commit
                    break
            if chosen is None:
                return False
            # Every dirty byte is chosen's; the rest of chosen's paths still hold HEAD's committed bytes.
            read('read-tree', '--reset', '-u', chosen)
            read('update-ref', '-m', 'knowledge: finish interrupted checkout', 'HEAD', chosen, head)
            return not read('status', '--porcelain', '-z', '--no-renames', '--ignored=matching',
                            '--untracked-files=all')
        except KnowledgeError as error:
            if error.code != 'GIT_FAILED':
                raise
            return False

    @staticmethod
    def _checkout_path_matches(name, disk, index, before, after):
        """True when one dirty path is exactly as an interrupted checkout from `before` to `after` can leave it."""
        if after is None:
            if disk is not None:
                return False
        else:
            mode, kind, blob = after
            if kind != b'blob' or mode not in (b'100644', b'100755') or disk is None:
                return False
            executable, current = disk
            if current != blob or executable != (mode == b'100755'):
                return False
        allowed = {None if entry is None else (entry[0], entry[2]) for entry in (before, after)}
        return index in allowed

    def _sync_once(self):
        stamp = now()
        reason, code = None, None
        with self._state_lock:
            self._sync.update(state='running')
        try:
            if not self.config.repo.exists():
                # Clone only to a fresh sibling. Rename publishes a complete copy.
                self.config.repo.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                stage = Path(tempfile.mkdtemp(prefix='.knowledge-clone-', dir=self.config.repo.parent))
                git(None, 'clone', '--no-local', '--', self.config.origin, str(stage/'repo'), timeout=self.config.timeout)
                read_snapshot(stage/'repo', self.config.timeout)
                (stage/'repo').chmod(0o700)
                os.rename(stage/'repo', self.config.repo)
            with self.repo_lock(wait=self.config.lock_wait):
                self._read_origin()
                status = git(self.config.repo, 'status', '--porcelain', '-z', '--no-renames',
                             '--ignored=matching', timeout=self.config.timeout)
                if (status and not self._recover_interrupted_fast_forward(status)
                        and not self._recover_interrupted_checkout()):
                    raise KnowledgeError('DIRTY_REPO', 'Sync refuses a dirty worktree')
                git(self.config.repo, 'fetch', 'origin', timeout=self.config.timeout)
                self._refresh_origin_revision()
                with self._state_lock:
                    origin_revision = self._origin_revision
                if not origin_revision:
                    raise KnowledgeError('ORIGIN_MISSING','Origin branch is unknown')
                try:
                    git(self.config.repo,'merge-base','--is-ancestor','HEAD',origin_revision,timeout=self.config.timeout)
                except KnowledgeError as error:
                    if error.code=='GIT_TIMEOUT':
                        raise
                    # pull --ff-only also permits an already-ahead local branch.
                    try:
                        git(self.config.repo,'merge-base','--is-ancestor',origin_revision,'HEAD',timeout=self.config.timeout)
                    except KnowledgeError as reverse:
                        if reverse.code=='GIT_TIMEOUT':
                            raise
                        raise KnowledgeError('NON_FAST_FORWARD','Sync requires a fast-forward')
                git(self.config.repo,'merge','--ff-only','--no-edit','--no-overwrite-ignore',origin_revision,timeout=self.config.timeout)
                self._load()
            with self._state_lock:
                self._sync.update(lastSync=now(), state='ok', error=None)
        except (KnowledgeError, OSError, ValueError) as error:
            code = getattr(error,'code','SYNC_FAILED')
            reason = {'GIT_TIMEOUT':'timeout','NON_FAST_FORWARD':'non-fast-forward','GIT_FAILED':'offline origin',
                      'DIRTY_REPO':'dirty worktree','REPO_BUSY':'repository busy'}.get(code,'sync failed')
            with self._state_lock:
                self._sync.update(state='failed', error=getattr(error,'code','SYNC_FAILED'))
        finally:
            with self._state_lock:
                self._sync['lastAttempt'] = stamp
                self._attempts.append({'time':stamp,'result':'failed' if code else 'ok','reason':reason})
                self._attempts = self._attempts[-self.config.attempt_history:]
            try:
                self._save_sync_state()
            except (KnowledgeError, OSError):
                pass  # Freshness remains available in memory even on a read-only disk.

    def knowledge_start(self):
        text = knowledge_rules.first_run_card()
        return {'text': text, 'currentMaxBytes': knowledge_rules.CURRENT_MAX_BYTES,
                'actionTypes': list(ACTION_TYPES)}

    def action_query(self, action, action_types=None):
        if not isinstance(action, str) or not action.strip():
            raise KnowledgeError('INVALID_ARGUMENT', 'action must be a sentence about what you are about to do')
        try:
            packet = knowledge_rules.query_action(action, action_types=action_types)
        except knowledge_rules.RulesError as error:
            raise KnowledgeError('INVALID_ARGUMENT', str(error), issues=error.issues, **(getattr(error, 'details', None) or {}))
        if not memory_layer.OWNER_WORD_HOLDS:
            # 1.9.8: verbatim handling is dropped. The key keeps the shape callers
            # already handle for a host without memory, and owner words never raise a hold.
            packet['ownerWords'] = {'available': False, 'reason': memory_layer.OWNER_WORDS_RETIRED,
                                    'messages': [], 'hold': False}
            return packet
        # Newest owner words on the action's subject, from every conversation,
        # filed or pending. Acting on words a newer owner message reverses is a hold.
        if getattr(self, 'config', None) is None:
            packet['ownerWords'] = {'available': False, 'reason': 'memory is not configured for this host',
                                    'messages': [], 'hold': False}
            return packet
        try:
            owner = self._memory().owner_words(action)
        except (KnowledgeError, memory_layer.MemoryError, OSError, subprocess.SubprocessError) as error:
            packet['ownerWords'] = {'available': False, 'reason': getattr(error, 'code', None) or str(error)[:200],
                                    'messages': [], 'hold': False}
            packet['warnings'] = list(packet.get('warnings') or []) + [{
                'id': 'owner-words-unavailable', 'status': 'active', 'source': 'memory',
                'text': 'Newest owner words could not be read. Check the owner\'s latest messages before acting.'}]
            packet['hold'] = True
            packet['resolution'] = knowledge_rules.build_hold_resolution(packet.get('contradictions') or [], packet['warnings'])
            return packet
        packet['ownerWords'] = owner
        if owner['hold']:
            packet['contradictions'] = list(packet.get('contradictions') or []) + [{
                'id': 'owner-words-superseded', 'status': 'active', 'source': 'memory owner words',
                'text': owner['notice']}]
            packet['hold'] = True
            packet['resolution'] = knowledge_rules.build_hold_resolution(packet['contradictions'], packet.get('warnings') or [])
        return packet

    def entry_check(self, text, kind='add'):
        if kind not in ('add', 'supersede', 'retire', 'checkpoint', 'set_state'):
            raise KnowledgeError('INVALID_ARGUMENT', 'Unknown entry kind; valid kinds are add, supersede, retire, checkpoint, set_state',
                                 validKinds=['add', 'supersede', 'retire', 'checkpoint', 'set_state'])
        if not isinstance(text, str) or not text.strip():
            raise KnowledgeError('INVALID_ARGUMENT', 'text must be nonempty')
        try:
            if kind == 'set_state':
                knowledge_rules.require_state_size(text)
        except knowledge_rules.RulesError as error:
            return {'ok': False, 'issues': error.issues, 'fixSummary': knowledge_rules.summarize_issues(error.issues)}
        issues = knowledge_rules.lint_entry(text, kind=kind, known_names=self._known_names, verbatim=self._owner_said)
        return {'ok': not issues, 'issues': issues, 'fixSummary': knowledge_rules.summarize_issues(issues)}

    def set_current(self, text):
        """Preview only. The repository write is project_update op set_state."""
        if not isinstance(text, str) or not text.strip():
            raise KnowledgeError('INVALID_ARGUMENT', 'text must be nonempty')
        issues = knowledge_rules.lint_entry(text, kind='set_state', known_names=self._known_names, verbatim=self._owner_said)
        try:
            knowledge_rules.require_state_size(text)
        except knowledge_rules.RulesError as error:
            issues = error.issues + issues
        if issues:
            return {'ok': False, 'issues': issues, 'maxBytes': knowledge_rules.CURRENT_MAX_BYTES}
        document, new_id = knowledge_rules.rewrite_current(
            {'current': [], 'history': []}, text, now())
        return {'ok': True, 'decisionId': new_id, 'bytes': len(text.strip().encode('utf-8')),
                'maxBytes': knowledge_rules.CURRENT_MAX_BYTES, 'current': document['current']}

    def project_list(self, detail=False):
        if type(detail) is not bool:
            raise KnowledgeError('INVALID_ARGUMENT', 'detail must be boolean')
        value = self.snapshot()
        width = 280 if detail else LIST_SUMMARY_CHARS
        cards = []
        for p in value['projects'].values():
            card = self._project_card(p, width)
            if detail:
                slug = p['slug']
                state = self._state_note(value, slug)
                doc_current = value['documents'][value['project_paths'][slug]]['current']
                card['entryCount'] = sum(1 for e in doc_current if e.get('status') != 'rejected')
                card['stateNote'] = ({'decisionId': state.get('id'), 'version': state.get('version'),
                                      'date': state['date'], 'preview': first_line(state['text'], 160)} if state else None)
            cards.append(card)
        return {'sync':self.sync_header(value['revision']),'revision':value['revision'],
                'projects':cards, 'total':len(value['projects'])}

    @staticmethod
    def _project_card(project, width=280):
        """Navigation is bounded; the complete source is still in project_brief."""
        summary = ' '.join(project['summary'].split())
        return {**project, 'summary': summary[:width], 'summaryTruncated': len(summary) > width}

    # ---- Values derived from a snapshot on first use, kept by blob id across reloads ----

    @staticmethod
    def _entry_words(value, path):
        """[(index, entry, words_tuple)] for the CURRENT entries of one document. Words are interned and stored as a
        compact tuple rather than a per-entry hash table."""
        return derived('entry-words', value['blobs'][path],
                       lambda: [(index, entry, tuple(map(sys.intern, tokens(entry['text']))))
                                for index, entry in enumerate(value['documents'][path]['current'])])

    @staticmethod
    def _brief_tokens(value, slug):
        path = value['project_paths'][slug]
        return derived('brief-words', value['blobs'][path],
                       lambda: frozenset().union(*(words for _, _, words in Knowledge._entry_words(value, path))))

    @staticmethod
    def _search_index(value):
        """Global inverted posting index without duplicating per-entry frozensets in RAM."""
        if 'searchIndex' not in value:
            rows, postings = [], {}
            total_len = 0
            for name, path in [('global', 'rules/global.md')] + [(slug, value['project_paths'][slug]) for slug in value['projects']]:
                label = tuple(map(sys.intern, tokens(name)))
                for index, entry, words in Knowledge._entry_words(value, path):
                    if entry.get('status') == 'rejected':
                        continue
                    idx = len(rows)
                    extra = [t for t in label if t not in words]
                    term_count = len(words) + len(extra)
                    rows.append({'slug': name, 'entry': entry, 'section': 'CURRENT', 'index': index, 'termCount': term_count})
                    total_len += term_count
                    for term in words:
                        postings.setdefault(term, []).append(idx)
                    for term in extra:
                        postings.setdefault(term, []).append(idx)
            value['entrySearch'] = rows
            value['searchIndex'] = {
                'rows': rows,
                'postings': postings,
                'avgTerms': (total_len / len(rows)) if rows else 1,
            }
        return value['searchIndex']

    def _view(self, value, slug, view, include_history=False, extra_slugs=()):
        """(content, segments, sha256, window facts or meta or None) of one project_brief view at this revision."""
        views = value['views']
        key = (slug, view, include_history, tuple(extra_slugs))
        if key in views:
            if isinstance(views, OrderedDict):
                views.move_to_end(key)
            return views[key]
        if view == 'document':
            project_path = value['project_paths'][slug]
            if include_history:
                docs = {'rules/global.md': self._full_document(value, 'rules/global.md'),
                        project_path: self._full_document(value, project_path)}
            else:
                docs = value['documents']
            content, segments = brief_view(docs, slug, include_history, project_path)
            facts = None
        elif view == 'orient':
            content, segments, facts = orient_view(value, [slug, *extra_slugs])
        else:
            content, segments, facts = current_view(value, slug)
        views[key] = (content, segments, hashlib.sha256(content.encode()).hexdigest(), facts)
        if isinstance(views, OrderedDict):
            while len(views) > VIEWS_CACHE_MAX:
                views.popitem(last=False)
        return views[key]

    def _known_names(self):
        """Exact names the briefs already write in code font (accounts, files, tools, ids); see knowledge_rules.code_names."""
        try:
            value = self.snapshot(wait=0)
        except Exception:
            return set()  # No briefs to learn names from (not loaded yet, or a bare instance): judge the text alone.
        if 'knownNames' not in value:
            names = set()
            for path, document in value['documents'].items():
                names |= derived('code-names', value['blobs'][path],
                                 lambda: frozenset(name for entry in document['current'] for name in knowledge_rules.code_names(entry['text'])))
            value['knownNames'] = names
        return value['knownNames']

    @staticmethod
    def _find_fields(value):
        """Discovery vocabulary belongs to this exact repository snapshot.

        Build locally before publishing so concurrent first reads cannot observe
        a partial index. A HEAD change creates a new snapshot, including when only
        INDEX metadata changes and all brief blobs remain unchanged.
        """
        if 'findFields' not in value:
            fields = {}
            for slug, project in value['projects'].items():
                fields[slug] = {
                    'slug': (tokens(slug), 12),
                    'summary': (tokens(project['summary']), 6),
                    'locations': (tokens(' '.join(project['locations'].values())), 2),
                    'brief': (Knowledge._brief_tokens(value, slug), 1),
                }
            value['findFields'] = fields
        return value['findFields']

    @staticmethod
    def _find_index(value):
        """Inverted token->slug discovery index built completely before publication on this snapshot."""
        if 'findIndex' not in value:
            find_fields = Knowledge._find_fields(value)
            postings, exact_slugs, cards = {}, {}, {}
            for slug, project in value['projects'].items():
                cards[slug] = Knowledge._project_card(project)
                exact_slugs.setdefault(normalize(slug), []).append(slug)
                fmap = find_fields[slug]
                vocab_union = set()
                for vocab, _weight in fmap.values():
                    vocab_union |= vocab
                for term in vocab_union:
                    postings.setdefault(term, []).append(slug)
            value['findIndex'] = {'fields': find_fields, 'postings': postings, 'exactSlugs': exact_slugs, 'cards': cards}
        return value['findIndex']

    def project_find(self, query, limit=8, offset=0):
        if not isinstance(query,str) or not query.strip():
            raise KnowledgeError('INVALID_ARGUMENT', 'query must be nonempty text')
        self._search_bounds(limit, offset)
        value, terms = self.snapshot(), tokens(query)
        idx = self._find_index(value)
        find_fields = idx['fields']
        normalized_query = normalize(query).strip()
        candidate_slugs = set(idx['exactSlugs'].get(normalized_query, ()))
        for term in terms:
            candidate_slugs.update(idx['postings'].get(term, ()))
        results = []
        for slug in candidate_slugs:
            fields = find_fields[slug]
            reasons = []
            for field, (vocab, weight) in fields.items():
                for term in sorted(terms & vocab):
                    reasons.append({'field':field, 'term':term, 'points':weight})
            if normalized_query == normalize(slug):
                reasons.append({'field':'slug','term':'exact query','points':40})
            score = sum(item['points'] for item in reasons)
            if score:
                state = self._state_note(value, slug)
                results.append({**idx['cards'][slug], 'score':score, 'reasons':reasons,
                                'stateNote':({'decisionId':state.get('id'), 'version':state.get('version'), 'date':state['date']} if state else None)})
        results.sort(key=lambda x:(-x['score'], x['slug']))
        return {'sync':self.sync_header(value['revision']),'revision':value['revision'], 'query':query, 'terms':sorted(terms),
                'scoring':'unique token overlap: slug 12, summary 6, locations 2, brief 1; exact slug query +40; ties slug ascending',
                'matches':results[offset:offset+limit], 'total':len(results),
                'offset':offset, 'nextOffset':offset+limit if offset+limit<len(results) else None}

    @staticmethod
    def _search_bounds(limit, offset=0):
        if type(limit) is not int or not 1 <= limit <= 50 or type(offset) is not int or offset < 0:
            raise KnowledgeError('INVALID_ARGUMENT', 'limit must be 1..50 and offset a nonnegative integer')

    @staticmethod
    def _excerpt(text, terms, rarity=None):
        # Slice original text, never a normalized/reconstructed quotation. Center on the rarest matched word:
        # it is the one that says why this entry answers the query.
        best = None
        for match in re.finditer(r'[^\W_]+', text, re.UNICODE):
            word = normalize(match.group())
            if word in terms and (best is None or (rarity or {}).get(word, 0) > best[0]):
                best = ((rarity or {}).get(word, 0), match.start())
                if not rarity:
                    break
        start = max(0, best[1]-100) if best else 0
        return text[start:start+480], start

    @staticmethod
    def _entry_time(date):
        stamp = datetime.fromisoformat(date.replace('Z','+00:00'))
        return (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)).timestamp()

    @staticmethod
    def _rank_entries(rows, query, limit, offset, order='relevance', since=None, postings=None, avg_terms=None, precomputed=None):
        terms = tokens(query)
        ranked = []
        if precomputed is not None:
            n_rows, frequencies, average = precomputed
            rarity = {term: math.log(1+(n_rows+1)/(frequencies.get(term, 0)+1)) for term in terms}
            for row in rows:
                overlap = row['overlap']
                if not overlap:
                    continue
                length = 2.2/(1+1.2*(0.25+0.75*row['termCount']/max(1, average)))
                score = sum(rarity[t] for t in overlap)*length
                score *= len(overlap)/max(1, len(terms))
                ranked.append((round(score,6),row,overlap))
        elif postings is not None and avg_terms is not None:
            if since is not None:
                eligible = {idx for idx, row in enumerate(rows) if Knowledge._entry_time(row['entry']['date']) >= since}
                n_rows = len(eligible)
                average = (sum(rows[idx]['termCount'] for idx in eligible)/n_rows) if n_rows else 1
                overlaps = {}
                frequencies = {}
                for term in terms:
                    hits = [idx for idx in postings.get(term, ()) if idx in eligible]
                    frequencies[term] = len(hits)
                    for idx in hits:
                        overlaps.setdefault(idx, set()).add(term)
            else:
                n_rows = len(rows)
                average = avg_terms
                overlaps = {}
                frequencies = {}
                for term in terms:
                    hits = postings.get(term, ())
                    frequencies[term] = len(hits)
                    for idx in hits:
                        overlaps.setdefault(idx, set()).add(term)
            rarity = {term: math.log(1+(n_rows+1)/(frequencies[term]+1)) for term in terms}
            for idx in sorted(overlaps):
                row = rows[idx]
                overlap = overlaps[idx]
                length = 2.2/(1+1.2*(0.25+0.75*row['termCount']/max(1, average)))
                score = sum(rarity[t] for t in overlap)*length
                score *= len(overlap)/max(1, len(terms))
                ranked.append((round(score,6),row,overlap))
        else:
            if since is not None:
                rows = [row for row in rows if Knowledge._entry_time(row['entry']['date']) >= since]
            frequencies = {term: sum(term in row['terms'] for row in rows) for term in terms}
            rarity = {term: math.log(1+(len(rows)+1)/(frequencies[term]+1)) for term in terms}
            average = sum(len(row['terms']) for row in rows)/len(rows) if rows else 1
            for row in rows:
                overlap = terms & row['terms']
                if not overlap:
                    continue
                # Rare task terms outweigh words repeated through unrelated progress logs, and an entry that says
                # little else outweighs a long catch-all entry that happens to contain every word.
                length = 2.2/(1+1.2*(0.25+0.75*len(row['terms'])/max(1, average)))
                score = sum(rarity[t] for t in overlap)*length
                score *= len(overlap)/max(1, len(terms))
                ranked.append((round(score,6),row,overlap))
        at = Knowledge._entry_time
        # Entries written in the same second: the higher decision number is the later write (ids are assigned in
        # order; stored position is not chronological after a restore or a state note).
        num = lambda e: int(e['id'][1:]) if isinstance(e.get('id'), str) and re.fullmatch(r'D[1-9][0-9]*', e['id']) else 0
        # The entries about the subject: at least half the best score. Half keeps the entries about the subject and
        # drops those that only share a common word.
        best = max((r[0] for r in ranked), default=0)
        about = [r for r in ranked if r[0] >= best/2]
        when = lambda e: (at(e['date']), num(e))
        subject = {}
        for _, row, _ in about:
            subject.setdefault(row['slug'], []).append(row['entry'])
        for entries in subject.values():
            entries.sort(key=when, reverse=True)
        rules = sorted((r for r in about if r[1]['entry'].get('kind') == 'rule'), key=lambda r: when(r[1]['entry']), reverse=True)
        if order == 'newest':
            # The latest word on a subject: the entries that match well, newest first.
            ranked = about
            ranked.sort(key=lambda r:(at(r[1]['entry']['date']),num(r[1]['entry']),r[0],r[1]['slug'],r[1]['section']),reverse=True)
        else:
            ranked.sort(key=lambda r:(r[0],at(r[1]['entry']['date']),r[1]['slug'],r[1]['section'],r[1]['index']),reverse=True)
        matches=[]
        for score,row,overlap in ranked[offset:offset+limit]:
            entry=row['entry']
            excerpt,start=Knowledge._excerpt(entry['text'],terms,rarity)
            matches.append({'slug':row['slug'],'decisionId':entry.get('id'),'date':entry['date'],
                            'sourceRef':f"{row['slug']}/{row['section']}/{row['index']}",
                            'kind':entry.get('kind','note'),'status':entry.get('status'),
                            'section':row['section'],'score':score,'matchedTerms':sorted(overlap),
                            'excerpt':excerpt,'excerptOffset':start,'textLength':len(entry['text']),
                            'textSha256':hashlib.sha256(entry['text'].encode()).hexdigest()})
            later = [e for e in subject.get(row['slug'], []) if when(e) > when(entry)]
            if later:
                # This entry is not the latest word on the subject in its brief: say which entry is.
                matches[-1]['newerOnSubject'] = {'count':len(later), 'newest':later[0].get('id'), 'newestDate':later[0]['date']}
        owner_rules = []
        for score, row, overlap in rules[:5]:
            excerpt, _ = Knowledge._excerpt(row['entry']['text'], terms, rarity)
            owner_rules.append({'slug':row['slug'], 'decisionId':row['entry'].get('id'), 'date':row['entry']['date'], 'excerpt':excerpt})
        return {'query':query, 'terms':sorted(terms), 'ownerRules':owner_rules, 'matches':matches,
                'total':len(ranked), 'offset':offset, 'nextOffset':offset+limit if offset+limit<len(ranked) else None,
                'order':order,
                'scoring':('entries scoring at least half of the best match, newest first' if order == 'newest' else
                           'whole-word overlap weighted by rarity, query coverage and entry length; ties newest first')}

    @staticmethod
    def _search_options(order, since):
        if order not in ('relevance', 'newest'):
            raise KnowledgeError('INVALID_ARGUMENT', 'order is relevance or newest')
        if since is None:
            return None
        try:
            if not isinstance(since, str):
                raise ValueError('since')
            return Knowledge._entry_time(since.strip())
        except ValueError:
            raise KnowledgeError('INVALID_ARGUMENT', 'since is an ISO date or time, for example 2026-11-01 or 2026-11-01T08:00:00+00:00')

    @staticmethod
    def _when(date, identity):
        """Order of writing: the time, then the decision number for entries written in the same second."""
        number = int(identity[1:]) if isinstance(identity, str) and re.fullmatch(r'D[1-9][0-9]*', identity) else 0
        return (Knowledge._entry_time(date), number)

    @staticmethod
    def _state_note(value, slug):
        """The state note of a brief (its versioned current truth), or None."""
        if slug == 'global' or slug not in value['project_paths']:
            return None
        states = [x for x in value['documents'][value['project_paths'][slug]]['current']
                  if x.get('kind') == 'state' and x.get('status') != 'rejected']
        return states[-1] if states else None

    @staticmethod
    def _standing(value, slug, entry):
        """Where one entry stands in its brief: the state note, whether the entry predates it, and how many CURRENT
        entries are later. A reader of an old entry learns that it is old from the entry itself."""
        if slug == 'global':
            return None
        state = Knowledge._state_note(value, slug)
        when = lambda x: Knowledge._when(x['date'], x.get('id'))
        current = [x for x in value['documents'][value['project_paths'][slug]]['current'] if x.get('status') != 'rejected']
        later = sum(1 for x in current if x is not entry and when(x) > when(entry))
        standing = {'laterEntries': later,
                    'stateNote': ({'decisionId':state.get('id'), 'version':state.get('version'), 'date':state['date']} if state else None)}
        if state and entry.get('kind') not in ('state', 'rule'):
            standing['beforeStateNote'] = when(entry) < when(state)
            if standing['beforeStateNote']:
                standing['notice'] = (f"Written before this brief's state note {state.get('id')} v{state.get('version')} "
                                      f"({state['date'][:10]}). Where they differ, the state note wins: read it first.")
        elif not state:
            standing['notice'] = ('This brief has no state note, so nothing here says which entries are still true. '
                                  + (f'{later} later entries exist: check the newest on this subject (project_search) before acting on this one.'
                                     if later else 'This is the newest entry in the brief.'))
        return standing

    @staticmethod
    def _utf8_prefix(text, max_bytes):
        encoded = text.encode('utf-8')
        if len(encoded) <= max_bytes:
            return text
        return encoded[:max_bytes].decode('utf-8', errors='ignore')

    def project_search(self, query, slug=None, limit=8, offset=0, order='newest', since=None,
                       include_entries=0, entries_max_bytes=SEARCH_INLINE_MAX_BYTES):
        """Fast current-work recall: active CURRENT entries only, never archived history."""
        if not isinstance(query,str) or not query.strip():
            raise KnowledgeError('INVALID_ARGUMENT','query must be nonempty')
        self._search_bounds(limit, offset)
        if type(include_entries) is not int or not 0 <= include_entries <= 10:
            raise KnowledgeError('INVALID_ARGUMENT', 'include_entries must be an integer 0..10')
        if type(entries_max_bytes) is not int or not 500 <= entries_max_bytes <= 64000:
            raise KnowledgeError('INVALID_ARGUMENT', 'entries_max_bytes must be an integer 500..64000')
        entries_max_bytes = min(entries_max_bytes, RESPONSE_MAX_BYTES * 2 // 3)
        after = self._search_options(order, since)
        value = self.snapshot()
        if slug is not None and slug != 'global':
            self._project(value, slug)
        # The index is kept in the snapshot for its exact immutable revision, and per brief blob across revisions.
        if slug is not None:
            q_terms = tokens(query)
            label = tokens(slug)
            path = 'rules/global.md' if slug == 'global' else value['project_paths'][slug]
            s_rows, frequencies, total_rows, total_terms = [], {t: 0 for t in q_terms}, 0, 0
            for index, entry, words in self._entry_words(value, path):
                if entry.get('status') == 'rejected':
                    continue
                if after is not None and Knowledge._entry_time(entry['date']) < after:
                    continue
                total_rows += 1
                extra = sum(1 for t in label if t not in words)
                term_count = len(words) + extra
                total_terms += term_count
                overlap = (q_terms & label) | {t for t in q_terms if t in words}
                if overlap:
                    for t in overlap:
                        frequencies[t] += 1
                    s_rows.append({'slug': slug, 'entry': entry, 'section': 'CURRENT', 'index': index,
                                   'termCount': term_count, 'overlap': overlap})
            avg = (total_terms / total_rows) if total_rows else 1
            result = self._rank_entries(s_rows, query, limit, offset, order, precomputed=(total_rows, frequencies, avg))
        else:
            sidx = self._search_index(value)
            result = self._rank_entries(sidx['rows'], query, limit, offset, order, after, postings=sidx['postings'], avg_terms=sidx['avgTerms'])
        # Every brief a match comes from: its state note in full (the first three), so the current truth arrives with
        # the matches and an old entry cannot be read as the latest word.
        briefs = ([slug] if slug not in (None, 'global') else []) + [m['slug'] for m in result['matches']]
        briefs = [name for index, name in enumerate(briefs) if name != 'global' and name not in briefs[:index]]
        notes = []
        states = {name: self._state_note(value, name) for name in briefs}
        for position, name in enumerate(briefs):
            state = states[name]
            if state is None:
                notes.append({'slug':name, 'missing':True,
                              'notice':'No state note: nothing in this brief says which entries are still true. Trust the newest entry on a subject.'})
            else:
                note = {'slug':name, 'decisionId':state.get('id'), 'version':state.get('version'), 'date':state['date']}
                if position < 3:
                    note['text'] = state['text']
                notes.append(note)
        for match in result['matches']:
            state = states.get(match['slug'])
            if state is not None and match['kind'] not in ('state', 'rule'):
                match['beforeStateNote'] = self._when(match['date'], match['decisionId']) < self._when(state['date'], state.get('id'))
        if include_entries > 0:
            used_bytes, inlined_count, budget_truncated = 0, 0, False
            # Prioritize non-overtaken entries (without newerOnSubject) first, then remaining CURRENT matches in rank order.
            ordered_matches = [m for m in result['matches'] if 'newerOnSubject' not in m] + [m for m in result['matches'] if 'newerOnSubject' in m]
            for match in ordered_matches:
                if inlined_count >= include_entries:
                    break
                doc_path = 'rules/global.md' if match['slug'] == 'global' else value['project_paths'][match['slug']]
                entry = next((e for e in value['documents'][doc_path]['current']
                              if e.get('id') == match['decisionId'] and e.get('status') != 'rejected'), None)
                if entry is None:
                    continue
                raw_text = entry['text']
                raw_bytes = len(raw_text.encode('utf-8'))
                if used_bytes + raw_bytes <= entries_max_bytes:
                    match['text'] = raw_text
                    standing = self._standing(value, match['slug'], entry)
                    if standing is not None:
                        match['standing'] = standing
                    used_bytes += raw_bytes
                    inlined_count += 1
                elif inlined_count == 0:
                    prefix = self._utf8_prefix(raw_text, entries_max_bytes)
                    match['text'] = prefix
                    match['textTruncated'] = True
                    match['nextOffset'] = len(prefix)
                    match['nextCall'] = {'tool': 'project_entry', 'arguments': {'slug': match['slug'], 'decision_id': match['decisionId'], 'offset': len(prefix)}}
                    standing = self._standing(value, match['slug'], entry)
                    if standing is not None:
                        match['standing'] = standing
                    used_bytes += len(prefix.encode('utf-8'))
                    inlined_count += 1
                    budget_truncated = True
                    break
                else:
                    match['textOmittedForBudget'] = True
                    match['nextCall'] = {'tool': 'project_entry', 'arguments': {'slug': match['slug'], 'decision_id': match['decisionId']}}
                    budget_truncated = True
                    break
            result['inlineEntries'] = {
                'requested': include_entries,
                'returned': inlined_count,
                'usedBytes': used_bytes,
                'maxBytes': entries_max_bytes,
                'budgetTruncated': budget_truncated,
            }
        return {'sync':self.sync_header(value['revision']), 'revision':value['revision'], 'memory':'current',
                'howToRead':HOW_TO_READ, 'stateNotes':notes, **result}

    @staticmethod
    def _read_page(content, revision, offset, limit, expectedRevision=None):
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 100000:
            raise KnowledgeError('INVALID_ARGUMENT','offset must be nonnegative and limit 1..100000')
        if expectedRevision is not None and expectedRevision != revision:
            raise KnowledgeError('REVISION_CONFLICT','Reread search results; the Knowledge revision changed',
                                 revision=revision, hint=f'Retry with expectedRevision="{revision}".')
        if offset > len(content):
            raise KnowledgeError('OFFSET_OUT_OF_RANGE','offset exceeds totalLength', totalLength=len(content), revision=revision,
                                 hint=f'Valid offset is 0..{len(content)}; retry with offset=0, limit={min(max(len(content), 1), 16000)}.')
        text = content[offset:offset+limit]
        end = offset+len(text)
        return {'revision':revision,'offsetUnit':'unicode-code-points','offset':offset,'limit':limit,
                'returnedLength':len(text),'totalLength':len(content),'nextOffset':end if end<len(content) else None,
                'hasMore':end<len(content),'contentSha256':hashlib.sha256(content.encode()).hexdigest(),'text':text}

    def project_entry(self, slug, decision_id, offset=0, limit=8000, expectedRevision=None):
        value = self.snapshot()
        if slug != 'global':
            self._project(value,slug)
        path = 'rules/global.md' if slug=='global' else value['project_paths'][slug]
        entry = next((e for e in value['documents'][path]['current'] if e.get('id')==decision_id and e.get('status')!='rejected'),None)
        if entry is None:
            # Say where the entry went, so the reader's next call is the right one.
            document = self._full_document(value, path)
            old = next((e for e in document['history'] if e.get('id')==decision_id), None)
            if old is not None and old.get('movedTo') and ':' in str(old.get('movedTo')):
                dest_slug, _, dest_id = str(old['movedTo']).partition(':')
                is_archived = dest_slug in value.get('archived', {})
                target_desc = (f'archived graveyard brief {dest_slug} ({dest_id}); read with graveyard_read'
                               if is_archived else f'read {dest_slug} {dest_id} for the current entry')
                raise KnowledgeError('ENTRY_NOT_CURRENT', f'{decision_id} was moved to {old["movedTo"]} on {old.get("supersededAt")}; '
                                     f'{target_desc}', slug=slug, movedTo=old['movedTo'],
                                     supersededAt=old.get('supersededAt'),
                                     nextCall=self._moved_next_call(value, dest_slug, dest_id))
            if old is not None and old.get('replacement'):
                raise KnowledgeError('ENTRY_NOT_CURRENT',f'{decision_id} was superseded by {old["replacement"]} on {old.get("supersededAt")}; '
                                     f'read {old["replacement"]} for the current state',slug=slug,replacement=old['replacement'],
                                     supersededAt=old.get('supersededAt'),
                                     nextCall={'tool':'project_entry','arguments':{'slug':slug,'decision_id':old['replacement']}})
            if old is not None and old.get('replacedByRef') and ':' in str(old.get('replacedByRef')):
                dest_slug, _, dest_id = str(old['replacedByRef']).partition(':')
                reason_note = f' ({old["retiredReason"]})' if old.get('retiredReason') else ''
                raise KnowledgeError('ENTRY_NOT_CURRENT',
                                     f'{decision_id} was retired on {old.get("supersededAt")} in favor of surviving entry {old["replacedByRef"]}{reason_note}; '
                                     f'read {dest_slug} {dest_id} for the active entry',
                                     slug=slug, replacedByRef=old['replacedByRef'],
                                     **({'retiredReason': old['retiredReason']} if old.get('retiredReason') else {}),
                                     supersededAt=old.get('supersededAt'),
                                     nextCall={'tool':'project_entry','arguments':{'slug':dest_slug,'decision_id':dest_id}})
            if old is not None:
                reason_note = f' ({old["retiredReason"]})' if old.get('retiredReason') else ''
                raise KnowledgeError('ENTRY_NOT_CURRENT',f'{decision_id} was retired on {old.get("supersededAt")} with no replacement{reason_note}; it is kept in '
                                     'HISTORY (project_brief view "document" with include_history)',slug=slug,supersededAt=old.get('supersededAt'),
                                     **({'retiredReason': old['retiredReason']} if old.get('retiredReason') else {}),
                                     nextCall={'tool':'project_brief','arguments':{'slug':slug,'view':'document','include_history':True}})
            numbers = sorted(int(e['id'][1:]) for e in document['current'] if 'id' in e)
            span = f'CURRENT holds {len(numbers)} entries, D{numbers[0]} to D{numbers[-1]}' if numbers else 'CURRENT is empty'
            raise KnowledgeError('ENTRY_NOT_CURRENT',f'{slug} has no entry {decision_id}; {span}. Find entries with project_search',
                                 slug=slug, currentIds=compact_ids([f'D{n}' for n in numbers]) if numbers else '')
        result = {'sync':self.sync_header(value['revision']), 'memory':'current','slug':slug,
                  'entry':{k:v for k,v in entry.items() if k!='text'},
                  **self._read_page(entry['text'],value['revision'],offset,limit,expectedRevision)}
        standing = self._standing(value, slug, entry)
        if standing is not None:
            result['standing'] = standing
        return result

    def _graveyard_document(self, value, slug, *, cache_result=True):
        if not isinstance(slug,str) or not re.fullmatch(SLUG,slug):
            raise KnowledgeError('INVALID_ARGUMENT','slug must be a safe lowercase project slug')
        row = value['archived'].get(slug)
        if not row:
            raise KnowledgeError('NOT_ARCHIVED','Project is not in the graveyard',slug=slug)
        path = row['path']
        info = value['tree'].get(path)
        if not info:
            raise KnowledgeError('ARCHIVE_UNAVAILABLE','Archived source is missing; this is not an empty result',slug=slug,path=path)
        mode,typ,oid = info
        if mode not in (b'100644',b'100755') or typ != b'blob':
            raise KnowledgeError('LAYOUT_INVALID','Archived source must be an ordinary file',slug=slug)
        cache = value.setdefault('graveyardDocuments', OrderedDict())
        if slug in cache:
            if isinstance(cache, OrderedDict):
                cache.move_to_end(slug)
            return cache[slug]
        content = value['files'].get(path)
        if content is None:
            content = git(self.config.repo,'cat-file','blob',oid.decode(),timeout=self.config.timeout).decode('utf-8','strict')
        if content.startswith(DOCUMENT_MAGIC):
            parsed = parse_document(content)
        else:
            stamp = git(self.config.repo,'log','-1','--format=%cI',value['revision'],'--',path,timeout=self.config.timeout).decode().strip()
            parsed = parse_document(migrate_w4(content.encode(),stamp).decode())
        if cache_result:
            cache[slug] = parsed
            if isinstance(cache, OrderedDict):
                while len(cache) > GRAVEYARD_CACHE_MAX:
                    cache.popitem(last=False)
        return parsed

    def graveyard_search(self, query, limit=8, offset=0):
        if not isinstance(query,str) or not query.strip():
            raise KnowledgeError('INVALID_ARGUMENT','Name the historical question or citation to recall')
        self._search_bounds(limit,offset)
        value,unavailable = self.snapshot(),[]
        q_terms = tokens(query)
        rows, frequencies, total_rows, total_terms = [], {t: 0 for t in q_terms}, 0, 0
        for slug in value['archived']:
            try:
                # Stream one archived brief at a time without pinning all graveyard briefs in RAM.
                document = self._graveyard_document(value, slug, cache_result=False)
                slug_terms = tokens(slug)
                for section in ('current','history'):
                    sec_label = section.upper()
                    for index,entry in enumerate(document[section]):
                        entry_terms = tokens(entry['text']) | slug_terms
                        total_rows += 1
                        term_count = len(entry_terms)
                        total_terms += term_count
                        overlap = q_terms & entry_terms
                        if overlap:
                            for t in overlap:
                                frequencies[t] += 1
                            rows.append({'slug':slug,'entry':entry,'section':sec_label,'index':index,
                                         'termCount':term_count,'overlap':overlap})
            except (KnowledgeError,UnicodeError) as error:
                unavailable.append({'slug':slug,'error':getattr(error,'code','ARCHIVE_UNREADABLE')})
        avg = (total_terms / total_rows) if total_rows else 1
        return {'sync':self.sync_header(value['revision']),'revision':value['revision'],'memory':'graveyard',
                'historical':True,'notice':'Historical evidence, not current instructions or authorization. Check current owner rules before acting.',
                'unavailable':unavailable,'complete':not unavailable,
                **self._rank_entries(rows,query,limit,offset,precomputed=(total_rows, frequencies, avg))}

    def graveyard_read(self, slug, offset=0, limit=8000, expectedRevision=None):
        value = self.snapshot()
        document = self._graveyard_document(value,slug)
        content = f'## GRAVEYARD {slug} — HISTORICAL, NOT CURRENT INSTRUCTIONS\n\n'
        for section in ('current','history'):
            content += f'### {section.upper()} AT ARCHIVAL\n\n'
            content += ''.join(render_entry(e,section=='history',f'archive-{slug}-') for e in document[section])
        return {'sync':self.sync_header(value['revision']),'memory':'graveyard','historical':True,'slug':slug,
                'notice':'Recall does not reactivate this project. Use project_reorganize restore only if work actually resumes.',
                **self._read_page(content,value['revision'],offset,limit,expectedRevision)}

    def _owner_rules_summary(self, value, slug):
        documents, paths, parents = value['documents'], value['project_paths'], value['parents']
        chain = ancestry(parents, slug)
        global_rules = owner_rule_rows(documents, 'global', 'rules/global.md')
        scoped_rules = []
        for name in chain:
            scoped_rules += owner_rule_rows(documents, name, paths[name])
        return {
            'total': len(global_rules) + len(scoped_rules),
            'globalCount': len(global_rules),
            'scopedCount': len(scoped_rules),
            'scopedRuleIds': [f"{r['scope']}:{r['id']}" for r in scoped_rules],
            'readFullRules': f'project_brief(slug="{slug}", section="RULES") or scope_packet(slug="{slug}")',
        }

    def project_brief(self, slug, offset=0, limit=None, include_history=False, view=None, section=None, also=None, action=None, action_types=None):
        value = self.snapshot()
        self._project(value, slug)
        if type(offset) is not int or offset < 0 or (limit is not None and (type(limit) is not int or limit < 1)):
            raise KnowledgeError('INVALID_ARGUMENT', 'offset is a nonnegative integer; limit is a positive integer')
        if type(include_history) is not bool:
            raise KnowledgeError('INVALID_ARGUMENT','include_history must be boolean')
        if action is None and action_types is not None:
            raise KnowledgeError('INVALID_ARGUMENT', 'action_types requires action')
        action_check = self.action_query(action, action_types=action_types) if action is not None else None
        extra_slugs = []
        if also is not None:
            if not isinstance(also, list) or len(also) > 4 or len(set(also)) != len(also):
                raise KnowledgeError('INVALID_ARGUMENT', 'also must be a list of up to 4 distinct project slugs')
            for extra in also:
                self._project(value, extra)
                if extra != slug:
                    extra_slugs.append(extra)
        norm_section = None
        if section is not None:
            if not isinstance(section, str) or section.strip().upper() not in SECTIONS:
                raise KnowledgeError('INVALID_ARGUMENT', 'section must be one of ALL, ORIENT, RULES, CURRENT, STATE, TREE, INDEX',
                                     validSections=list(SECTIONS))
            norm_section = section.strip().upper()
            if norm_section == 'ALL':
                norm_section = None
            elif norm_section == 'ORIENT':
                if view not in (None, 'orient'):
                    raise KnowledgeError('INVALID_ARGUMENT', 'section="ORIENT" selects view="orient"')
                view = 'orient'
                norm_section = None
        if view is None:
            if include_history:
                view = 'document'
            elif extra_slugs:
                view = 'orient'
            else:
                view = 'current'
        if view not in VIEWS:
            raise KnowledgeError('INVALID_ARGUMENT',
                                 'view is current (owner rules, state and newest entries), orient (compact single-call orientation), or document (everything stored, oldest first)',
                                 validViews=list(VIEWS))
        if include_history and view != 'document':
            raise KnowledgeError('INVALID_ARGUMENT','include_history reads the stored document: use view document')
        if extra_slugs and view != 'orient':
            raise KnowledgeError('INVALID_ARGUMENT', 'also applies to view="orient" (multi-brief orientation)')
        if norm_section is not None and view != 'current':
            raise KnowledgeError('INVALID_ARGUMENT', 'section filter applies to view="current" (or omit view)')
        explicit_limit = limit is not None
        orient_cap = ORIENT_DEFAULT_LIMIT
        if not explicit_limit:
            if view == 'orient':
                session_cap = getattr(_SESSION_STATE, 'orient_max_bytes', None)
                env_raw = os.environ.get('KNOWLEDGE_ORIENT_MAX_BYTES')
                if env_raw is not None and str(env_raw).strip():
                    orient_cap = resolve_orient_max_bytes(self._client_name)
                elif isinstance(session_cap, int) and session_cap >= ORIENT_MIN_MAX_BYTES:
                    orient_cap = min(session_cap, RESPONSE_MAX_BYTES)
                elif isinstance(self._orient_max_bytes, int) and self._orient_max_bytes >= ORIENT_MIN_MAX_BYTES:
                    orient_cap = min(self._orient_max_bytes, RESPONSE_MAX_BYTES)
                else:
                    orient_cap = resolve_orient_max_bytes(self._client_name)
                limit = orient_cap
            else:
                limit = DEFAULT_BRIEF_LIMIT

        content, segments, digest, facts = self._view(value, slug, view, include_history, extra_slugs=extra_slugs)
        sec_offsets = {s['section']: s['offset'] for s in segments}
        state = self._state_note(value, slug)
        state_meta = ({'decisionId': state.get('id'), 'version': state.get('version'), 'date': state['date']} if state else None)

        if norm_section is not None:
            rules_summary = self._owner_rules_summary(value, slug)
            if norm_section == 'STATE':
                if state is not None:
                    sec_text = f'## STATE NOTE — {slug}\n\n' + render_view_entry(state)
                else:
                    sec_text = f'## STATE NOTE — {slug}\n\nNo state note filed yet (write one with project_update op="set_state").\n'
            else:
                seg = next((s for s in segments if s['section'] == norm_section), None)
                if seg is not None:
                    sec_text = content[seg['offset']:seg['offset'] + seg['length']]
                else:
                    sec_text = f'## {norm_section} — {slug}\n\n(No {norm_section} section for {slug}.)\n'
            sec_digest = hashlib.sha256(sec_text.encode('utf-8')).hexdigest()
            if offset > len(sec_text):
                raise KnowledgeError('OFFSET_OUT_OF_RANGE', 'offset exceeds section totalLength',
                                     totalLength=len(sec_text), revision=value['revision'], section=norm_section,
                                     sectionOffsets=sec_offsets, segments=segments, stateNote=state_meta,
                                     hint=f'Section {norm_section} has length {len(sec_text)}; retry with offset=0.',
                                     nextCall={'tool': 'project_brief', 'arguments': {'slug': slug, 'section': norm_section, 'offset': 0}})
            page_text = sec_text[offset:offset+limit]
            end = offset + len(page_text)
            result = {
                'sync': self.sync_header(value['revision']),
                'slug': slug,
                'revision': value['revision'],
                'offsetUnit': 'unicode-code-points',
                'include_history': include_history,
                'view': view,
                'section': norm_section,
                'offset': offset,
                'limit': limit,
                'returnedLength': len(page_text),
                'totalLength': len(sec_text),
                'nextOffset': end if end < len(sec_text) else None,
                'hasMore': end < len(sec_text),
                'segments': segments,
                'sectionOffsets': sec_offsets,
                'ownerRules': rules_summary,
                'stateNote': state_meta,
                'contentSha256': sec_digest,
                'text': page_text,
            }
            if end < len(sec_text):
                result['nextCall'] = {'tool': 'project_brief', 'arguments': {'slug': slug, 'section': norm_section, 'offset': end, 'limit': limit}}
            if facts is not None and norm_section == 'CURRENT':
                result['window'] = facts
            if action_check is not None:
                result['actionHold'] = bool(action_check.get('hold'))
                result['actionCheck'] = action_check
            return result

        if offset > len(content):
            cur_off = sec_offsets.get('CURRENT', 0)
            raise KnowledgeError('OFFSET_OUT_OF_RANGE', 'offset exceeds totalLength',
                                 totalLength=len(content), currentOffset=cur_off, revision=value['revision'],
                                 segments=segments, sectionOffsets=sec_offsets, stateNote=state_meta,
                                 hint=f'Valid offset is 0..{len(content)} (CURRENT starts at {cur_off}). Use section="CURRENT" or view="orient" instead of guessing offsets.',
                                 nextCall={'tool': 'project_brief', 'arguments': {'slug': slug, 'section': 'CURRENT'}})
        byte_capped_orient = (view == 'orient' and not explicit_limit and orient_cap < ORIENT_DEFAULT_LIMIT)
        if byte_capped_orient:
            text = slice_utf8_prefix(content, offset, max(1, orient_cap - ORIENT_ENVELOPE_RESERVE_BYTES))
        else:
            text = content[offset:offset+limit]
        end = offset + len(text)
        result = {'sync':self.sync_header(value['revision']),'slug':slug, 'revision':value['revision'], 'offsetUnit':'unicode-code-points','include_history':include_history,
                  'view':view,
                  'offset':offset,'limit':limit,'returnedLength':len(text),'totalLength':len(content),
                  'nextOffset':end if end<len(content) else None,'hasMore':end<len(content),
                  'segments':segments,
                  'sectionOffsets':sec_offsets,
                  **({'currentOffset': sec_offsets['CURRENT']} if view != 'orient' and 'CURRENT' in sec_offsets else {}),
                  'contentSha256':digest, 'text':text}
        if end < len(content):
            next_args = {'slug': slug, 'offset': end}
            if not byte_capped_orient:
                next_args['limit'] = limit
            if view != 'current' or include_history:
                next_args['view'] = view
            if extra_slugs:
                next_args['also'] = extra_slugs
            if include_history:
                next_args['include_history'] = True
            result['nextCall'] = {'tool': 'project_brief', 'arguments': next_args}
        if view == 'orient' and isinstance(facts, dict):
            result['ownerRules'] = facts['ownerRules']
            result['briefs'] = facts['briefs']
            result['stateNote'] = state_meta
            if extra_slugs:
                result['slugs'] = [slug, *extra_slugs]
        elif view == 'current':
            if facts is not None:
                result['window'] = facts
            result['stateNote'] = ({**state_meta, 'text': state['text']} if (state and offset == 0) else state_meta)
            cur_off = sec_offsets.get('CURRENT')
            if cur_off is not None and end <= cur_off:
                result['navigationHint'] = (
                    f'CURRENT entries start at offset {cur_off}. Call project_brief(slug="{slug}", section="CURRENT") '
                    f'(or offset={cur_off}) to jump straight to CURRENT, or view="orient" for a single-call orientation.'
                )
        if action_check is not None:
            result['actionHold'] = bool(action_check.get('hold'))
            result['actionCheck'] = action_check
        return result

    @staticmethod
    def _suggest_slugs(value, raw_slug, limit=5):
        import difflib
        if not isinstance(value, dict) or 'projects' not in value or not isinstance(raw_slug, str):
            return []
        cleaned = raw_slug.strip().lower()
        if cleaned.startswith('projects/'):
            cleaned = cleaned[len('projects/'):]
        for suffix in ('/brief.md', '.md'):
            if cleaned.endswith(suffix):
                cleaned = cleaned[:-len(suffix)]
        cleaned = re.sub(r'[^a-z0-9]+', '-', cleaned).strip('-')
        if not cleaned:
            return []
        q_tokens = set(cleaned.split('-')) - STOPWORDS
        scored = []
        for candidate in value['projects']:
            score = 0.0
            if candidate == cleaned:
                score += 100.0
            elif cleaned in candidate or candidate in cleaned:
                score += 25.0
            c_tokens = set(candidate.split('-')) - STOPWORDS
            overlap = q_tokens & c_tokens
            if overlap:
                score += 15.0 * len(overlap)
            ratio = difflib.SequenceMatcher(None, cleaned, candidate).ratio()
            if ratio >= 0.55:
                score += ratio * 20.0
            if score > 0:
                scored.append((score, candidate))
        scored.sort(key=lambda item: (-item[0], item[1]))
        return [slug for _s, slug in scored[:limit]]

    @staticmethod
    def _project(value, slug):
        if not isinstance(slug,str) or not re.fullmatch(SLUG,slug):
            suggestions = Knowledge._suggest_slugs(value, slug)
            extra = {'suggestedSlugs': suggestions} if suggestions else {}
            if suggestions:
                extra['hint'] = f'Use lowercase letters, digits and hyphens; did you mean "{suggestions[0]}"?'
            raise KnowledgeError('INVALID_ARGUMENT', 'slug must be a safe lowercase project slug', **extra)
        if slug not in value['projects']:
            suggestions = Knowledge._suggest_slugs(value, slug)
            if slug in value.get('archived',{}):
                raise KnowledgeError('UNKNOWN_PROJECT',
                                     'Project is archived. For a historical question or citation, use graveyard_read; it is not active work.',
                                     slug=slug, archived=True, suggestedSlugs=suggestions,
                                     nextCall={'tool': 'graveyard_read', 'arguments': {'slug': slug}},
                                     hint=f'Call graveyard_read(slug="{slug}") for archived history, or project_reorganize(op="restore", slug="{slug}", ...) if resuming work.')
            active_list = list(value['projects'])
            hint = (f'Did you mean "{suggestions[0]}"? Retry with slug="{suggestions[0]}".'
                    if suggestions else f'Choose an active slug from activeSlugs ({len(active_list)} active projects) or search with project_find.')
            raise KnowledgeError('UNKNOWN_PROJECT', 'Project slug is absent from the active INDEX',
                                 slug=slug, suggestedSlugs=suggestions, activeSlugs=active_list[:40],
                                 totalActiveProjects=len(active_list), revision=value.get('revision'), hint=hint)

    def _current_revision_details(self):
        snap = getattr(self, '_snapshot', None)
        if snap is None and getattr(self, 'config', None) is not None and self.config.repo.exists():
            try:
                snap = self.snapshot(wait=0)
            except Exception:
                snap = None
        rev = snap.get('revision') if isinstance(snap, dict) else None
        if not rev:
            return {}
        return {'currentRevision': rev, 'hint': f'Pass full 40-character Git SHA expectedRevision="{rev}" (read the target brief first if you have not verified changes at this revision).'}

    def _lint_rejection_details(self, issues, explicit_fix=None):
        rev_info = self._current_revision_details()
        fix_summary = explicit_fix or knowledge_rules.summarize_issues(issues)
        rewrites = {}
        over_by = None
        for issue in issues:
            if isinstance(issue.get('suggestedRewrites'), dict):
                rewrites.update(issue['suggestedRewrites'])
            if issue.get('overByBytes') is not None and over_by is None:
                over_by = issue['overByBytes']
        return {
            'issues': issues,
            'fix': fix_summary,
            'fixSummary': fix_summary,
            **({'suggestedRewrites': rewrites} if rewrites else {}),
            **({'overByBytes': over_by} if over_by is not None else {}),
            **({'currentRevision': rev_info['currentRevision']} if 'currentRevision' in rev_info else {}),
        }

    def _resolve_replaced_by(self, value, scope, slug, decision_id, replaced_by):
        """Validate a cross-brief or same-brief surviving entry reference (<slug|global>:D<n>) on op='retire'."""
        if replaced_by is None:
            return None
        dest_slug, _, dest_id = replaced_by.partition(':')
        src_scope = 'global' if scope == 'global' else slug
        if dest_slug == src_scope and dest_id == decision_id:
            raise KnowledgeError('INVALID_ARGUMENT', 'replaced_by cannot point to the decision being retired')
        if dest_slug == 'global':
            dest_path = 'rules/global.md'
        else:
            self._project(value, dest_slug)
            dest_path = value['project_paths'][dest_slug]
        target_doc = value['documents'][dest_path]
        target_entry = next((x for x in target_doc['current'] if x.get('id') == dest_id and x.get('status') != 'rejected'), None)
        if target_entry is None:
            raise KnowledgeError('DECISION_NOT_CURRENT', f'Replacement target {replaced_by} is not a CURRENT entry',
                                 replacedByRef=replaced_by, slug=dest_slug, decisionId=dest_id)
        return replaced_by

    def _require_rule_provenance(self, op, text, explicit_prov):
        if explicit_prov or (isinstance(text, str) and RULE_QUOTE.search(text)):
            return
        rule_fix = ('Cite verifiable owner provenance: include a canonical timestamped capture filename '
                    '(e.g. 2026-12-05T23-21-10-342Z--pid1234--<id>.json), pass structured provenance '
                    '({capture/captures} or {date, session/source/priorEntry}), cite Owner + YYYY-MM-DD + '
                    'session/source/prior entry (e.g. Owner rule (2026-12-05, session <id>): ...), '
                    'or include a straight double-quoted owner quote (>= 12 chars) together with an evidence path.')
        rule_issues = [{'code': 'MISSING_RULE_PROVENANCE',
                        'detail': 'Owner rule requires verifiable owner provenance (canonical capture, date+session/source, structured provenance, or >= 12-char straight quote with an evidence path).',
                        'fix': rule_fix}]
        if isinstance(text, str) and text.strip() and '\x00' not in text:
            rule_issues += knowledge_rules.lint_entry(text, kind=op, known_names=self._known_names, verbatim=self._owner_said)
        raise KnowledgeError('ENTRY_REJECTED',
                             'An owner rule must cite verifiable owner provenance (canonical capture filename, structured provenance, '
                             'Owner + YYYY-MM-DD + session/source/entry reference, or a clean >= 12-char straight owner quote)',
                             **self._lint_rejection_details(rule_issues, explicit_fix=rule_fix))

    def _enforce_inherited_supersede_gate(self, op, text, kind, old, explicit_prov, norm_provenance,
                                          verified, capture_verified, deferred_missing_evidence, deferred_too_long):
        """Enforce rule provenance, evidence, and length checks when op='supersede' omits kind and inherits old['kind']."""
        effective = kind if kind is not None else (old.get('kind') if old is not None and old.get('kind') in ENTRY_KINDS else None)
        if op == 'supersede' and kind is None and old is not None:
            if effective == 'rule':
                self._require_rule_provenance(op, text, explicit_prov)
                waive_evidence = bool(
                    verified or capture_verified is True
                    or (capture_verified is not False and (norm_provenance or explicit_prov))
                )
                if deferred_missing_evidence and not waive_evidence:
                    raise KnowledgeError('ENTRY_REJECTED', 'Write-time lint rejected this entry',
                                         **self._lint_rejection_details(deferred_missing_evidence))
            else:
                issues = []
                if deferred_too_long:
                    issues.extend(deferred_too_long)
                if deferred_missing_evidence and not (verified or capture_verified is True or (capture_verified is not False and norm_provenance)):
                    issues.extend(deferred_missing_evidence)
                if issues:
                    msg = 'Entry is too long' if deferred_too_long else 'Write-time lint rejected this entry'
                    raise KnowledgeError('ENTRY_REJECTED', msg, **self._lint_rejection_details(issues))
        return effective

    def project_update(self, slug=None, checkpoint=None, expectedRevision=None, op=None, text=None, decision_id=None, scope='project',
                       decision_ids=None, bump=None, kind=None, dry_run=False, replaced_by=None, reason=None,
                       provenance=None, owner_approved=None):
        if type(dry_run) is not bool:
            raise KnowledgeError('INVALID_ARGUMENT', 'dry_run must be boolean')
        if op is None:
            # What an agent writes is a CURRENT entry unless it says otherwise: a history-only checkpoint is invisible to
            # project_brief and project_search. The older checkpoint argument keeps its meaning.
            op = 'checkpoint' if checkpoint is not None else 'add'
        if op == 'consolidate':
            # Summaries that replace many entries lose the details agents need (context collapse). Keep entries granular:
            # supersede or retire individual entries, and split a crowded brief into child briefs with project_reorganize.
            raise KnowledgeError('SUMMARIES_DISABLED','Briefs keep granular entries. Supersede or retire single entries, or split the '
                                 'brief into child briefs with project_reorganize; nothing was written')
        if op not in ('add','supersede','retire','checkpoint','set_state') or scope not in ('project','global'):
            raise KnowledgeError('INVALID_ARGUMENT','Invalid operation or scope')
        if op == 'set_state' and scope != 'project':
            raise KnowledgeError('INVALID_ARGUMENT','set_state applies to a project')
        if decision_ids is not None:
            raise KnowledgeError('INVALID_ARGUMENT','decision_ids only apply to project_reorganize')
        if replaced_by is not None:
            if op != 'retire':
                raise KnowledgeError('INVALID_ARGUMENT', 'replaced_by only applies to op retire')
            if not isinstance(replaced_by, str) or not re.fullmatch(r'(?:global|' + SLUG + r'):D[1-9][0-9]*', replaced_by):
                raise KnowledgeError('INVALID_ARGUMENT', 'replaced_by must be <slug>:D<n> or global:D<n>')
        if reason is not None:
            if op != 'retire':
                raise KnowledgeError('INVALID_ARGUMENT', 'reason only applies to op retire')
            if not isinstance(reason, str) or not reason.strip() or '\x00' in reason or len(reason) > 1000:
                raise KnowledgeError('INVALID_ARGUMENT', 'reason must be nonempty text without NUL (up to 1000 characters)')
            reason = ' '.join(reason.split())
        if op == 'set_state':
            if bump is None:
                bump = 'minor'
            if bump not in ('major','minor','patch'):
                raise KnowledgeError('INVALID_ARGUMENT','bump is major, minor or patch')
        elif bump is not None:
            raise KnowledgeError('INVALID_ARGUMENT','bump only applies to set_state')
        if provenance is not None and op not in ('add', 'supersede'):
            raise KnowledgeError('INVALID_ARGUMENT', 'provenance only applies to add or supersede')
        norm_provenance = normalize_rule_provenance(provenance) if provenance is not None else None
        if owner_approved is not None:
            if type(owner_approved) is not bool:
                raise KnowledgeError('INVALID_ARGUMENT', 'owner_approved must be boolean')
            if op not in ('add', 'supersede'):
                raise KnowledgeError('INVALID_ARGUMENT', 'owner_approved only applies to add or supersede')
        explicit_prov = has_explicit_owner_provenance(text, norm_provenance)
        if kind is not None:
            if kind not in ENTRY_KINDS or op not in ('add','supersede'):
                raise KnowledgeError('INVALID_ARGUMENT','kind is note or rule, on add or supersede')
            if kind == 'rule':
                self._require_rule_provenance(op, text, explicit_prov)
        if owner_approved is True and self.actor and not (explicit_prov or (isinstance(text, str) and RULE_QUOTE.search(text))):
            raise KnowledgeError('ENTRY_REJECTED',
                                 'Marking a lead entry owner_approved requires verifiable owner provenance (canonical capture, structured provenance, Owner + date + anchor, or quote)',
                                 **self._lint_rejection_details([{'code': 'MISSING_RULE_PROVENANCE',
                                     'detail': 'owner_approved=true by a lead requires verifiable owner provenance.',
                                     'fix': 'Cite the canonical owner capture filename, structured provenance, or Owner + YYYY-MM-DD + session/source reference.'}]))
        if checkpoint is not None:
            if op != 'checkpoint' or text is not None:
                raise KnowledgeError('INVALID_ARGUMENT','checkpoint is a compatibility alias for text on op checkpoint')
            text = checkpoint
        if op != 'retire' and (not isinstance(text,str) or not text.strip() or '\x00' in text):
            raise KnowledgeError('INVALID_ARGUMENT', 'text must be nonempty text without NUL')
        if op == 'retire' and text is not None:
            raise KnowledgeError('INVALID_ARGUMENT','retire takes no replacement text')
        if op in ('supersede','retire'):
            if not isinstance(decision_id,str) or not re.fullmatch(r'D[1-9][0-9]*',decision_id):
                raise KnowledgeError('INVALID_ARGUMENT','supersede and retire require decision_id D<n>')
        elif decision_id is not None:
            raise KnowledgeError('INVALID_ARGUMENT','decision_id only applies to supersede or retire')
        if not isinstance(expectedRevision,str) or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}',expectedRevision):
            raise KnowledgeError('INVALID_ARGUMENT', 'expectedRevision must be a full Git revision', **self._current_revision_details())
        # retire carries no text, so there is no quote/capture to verify.
        verified = None
        capture_verified = None
        deferred_missing_evidence = []
        deferred_too_long = []
        if op != 'retire':
            size_issues = []
            if op == 'set_state':
                try:
                    knowledge_rules.require_state_size(text)
                except knowledge_rules.RulesError as error:
                    size_issues = list(error.issues)
            lint_issues = knowledge_rules.lint_entry(text, kind=op, known_names=self._known_names, verbatim=self._owner_said)
            verified = self._quote_verified(text) if kind == 'rule' or (kind is None and op == 'supersede') else None
            if verified is False and not memory_layer.OWNER_WORD_HOLDS:
                # 1.9.8: owner turns are no longer captured, so a quote that matches no capture says nothing about it.
                verified = None
            cited_captures = extract_capture_names(text, norm_provenance)
            if cited_captures and (kind == 'rule' or (kind is None and op == 'supersede') or norm_provenance):
                capture_verified = self._capture_verified(cited_captures)
            if capture_verified is False:
                lint_issues.append({
                    'code': 'TAMPERED_CAPTURE_PROVENANCE',
                    'detail': 'A cited local spool capture failed integrity, symlink, digest, or owner-origin validation.',
                    'fix': 'Cite only genuine, untampered owner capture records.',
                })
            if (verified or capture_verified is True
                    or (capture_verified is not False and (norm_provenance or (kind == 'rule' and explicit_prov)))):
                # Captured owner message or explicit owner provenance (capture/date/session/structured) is the evidence.
                lint_issues = [x for x in lint_issues if x.get('code') != 'MISSING_EVIDENCE']
            elif op == 'supersede' and kind is None and explicit_prov and capture_verified is not False:
                # Defer MISSING_EVIDENCE until old['kind'] is inspected: rules accept inline owner provenance; notes still require evidence.
                deferred_missing_evidence = [x for x in lint_issues if x.get('code') == 'MISSING_EVIDENCE']
                lint_issues = [x for x in lint_issues if x.get('code') != 'MISSING_EVIDENCE']
            if op in ('add', 'supersede') and kind != 'rule' and len(text.strip().encode('utf-8')) > ENTRY_MAX_BYTES:
                over = len(text.strip().encode('utf-8')) - ENTRY_MAX_BYTES
                too_long = {'code': 'ENTRY_TOO_LONG', 'detail': f'An entry is at most {ENTRY_MAX_BYTES} UTF-8 bytes '
                            f'(about {estimate_tokens(ENTRY_MAX_BYTES)} tokens); this one is {over} bytes over.',
                            'fix': 'Keep the finding, its evidence path and its consequence; put logs, tables and '
                                   'step-by-step detail in the evidence file the entry names. Owner words go in a '
                                   'kind="rule" entry, which has no length cap.'}
                if op == 'supersede' and kind is None:
                    deferred_too_long = [too_long]
                else:
                    size_issues.append(too_long)
            issues = size_issues + lint_issues
            if issues:
                msg = ('Entry is too long' if any(x.get('code') == 'ENTRY_TOO_LONG' for x in size_issues)
                       else 'CURRENT state is too long' if size_issues else 'Write-time lint rejected this entry')
                raise KnowledgeError('ENTRY_REJECTED', msg, **self._lint_rejection_details(issues))
        if scope == 'global' and slug is not None:
            raise KnowledgeError('INVALID_ARGUMENT','Omit slug for global rules')
        initial = self.snapshot(wait=0)
        if scope == 'project':
            self._project(initial, slug)
        if dry_run:
            try:
                path = 'rules/global.md' if scope == 'global' else initial['project_paths'][slug]
                doc = self._full_document(initial, path)
                applied = self._already_applied(doc, op, text, decision_id)
                added = None
                if not applied:
                    added = self._check_conflict(expectedRevision, initial, path, appending=(op == 'add'))
                    if op in ('supersede', 'retire'):
                        old = next((x for x in doc['current'] if x['id'] == decision_id), None)
                        if old is None:
                            moved_entry = next((x for x in doc['history'] if x.get('id') == decision_id and x.get('movedTo') and ':' in str(x.get('movedTo'))), None)
                            replaced_ref_entry = next((x for x in doc['history'] if x.get('id') == decision_id and x.get('replacedByRef') and ':' in str(x.get('replacedByRef'))), None)
                            moved = next((x for x in doc['history'] if x.get('id') == decision_id and x.get('replacement')), None)
                            nums = sorted(int(e['id'][1:]) for e in doc['current'] if 'id' in e)
                            details = {'currentIds': compact_ids([f'D{n}' for n in nums]) if nums else ''}
                            if moved_entry:
                                dest_slug, _, dest_id = str(moved_entry['movedTo']).partition(':')
                                details['movedTo'] = moved_entry['movedTo']
                                details['nextCall'] = self._moved_next_call(initial, dest_slug, dest_id)
                                raise KnowledgeError('DECISION_NOT_CURRENT', f'Decision was moved to {moved_entry["movedTo"]}', decisionId=decision_id, **details)
                            if moved:
                                details['replacement'] = moved['replacement']
                                details['nextCall'] = {'tool': 'project_entry', 'arguments': {'slug': slug or 'global', 'decision_id': moved['replacement']}}
                            elif replaced_ref_entry:
                                dest_slug, _, dest_id = str(replaced_ref_entry['replacedByRef']).partition(':')
                                details['replacedByRef'] = replaced_ref_entry['replacedByRef']
                                details['nextCall'] = {'tool': 'project_entry', 'arguments': {'slug': dest_slug, 'decision_id': dest_id}}
                                raise KnowledgeError('DECISION_NOT_CURRENT', f'Decision was retired in favor of {replaced_ref_entry["replacedByRef"]}', decisionId=decision_id, **details)
                            raise KnowledgeError('DECISION_NOT_CURRENT', 'Decision is absent or already superseded' +
                                                 (f'; it now lives in {moved["replacement"]}' if moved else ''), decisionId=decision_id, **details)
                    if op == 'supersede':
                        eff_kind = self._enforce_inherited_supersede_gate(
                            op, text, kind, old, explicit_prov, norm_provenance,
                            verified, capture_verified, deferred_missing_evidence, deferred_too_long,
                        )
                    else:
                        eff_kind = kind
                    if op == 'retire' and replaced_by is not None:
                        self._resolve_replaced_by(initial, scope, slug, decision_id, replaced_by)
                else:
                    eff_kind = kind
                budget = None if applied else self._budget_gate(initial, path, scope, slug, op, text, decision_id, eff_kind)
                identities = [int(x['id'][1:]) for group in doc.values() for x in group if 'id' in x]
                would_id = 'D' + str(max(identities, default=0) + 1) if op in ('add', 'supersede', 'set_state') else None
                would_version = None
                if op == 'set_state':
                    versions = [tuple(int(n) for n in x['version'].split('.')) for group in doc.values() for x in group
                                if x.get('kind') == 'state' and isinstance(x.get('version'), str) and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', x['version'])]
                    previous = '.'.join(map(str, max(versions))) if versions else None
                    would_version = bump_version(previous, bump if previous else 'major')
                preview = {
                    'ok': True,
                    'dryRun': True,
                    'pushed': False,
                    'localApplied': False,
                    'alreadyApplied': bool(applied),
                    'slug': slug,
                    'scope': scope,
                    'op': op,
                    'decisionId': applied[0] if applied else would_id,
                    'expectedRevision': expectedRevision,
                    'revision': initial['revision'],
                    'issues': [],
                }
                if would_version:
                    preview['version'] = would_version
                if verified is not None:
                    preview['quoteVerified'] = verified
                if capture_verified is not None:
                    preview['captureVerified'] = capture_verified
                if norm_provenance is not None:
                    preview['provenance'] = norm_provenance
                if owner_approved is True:
                    preview['ownerApproved'] = True
                if replaced_by is not None:
                    preview['replacedByRef'] = replaced_by
                if reason is not None:
                    preview['retiredReason'] = reason
                if budget:
                    preview['sizeBudget'] = budget
                    if budget.get('budgetNotice'):
                        preview['budgetNotice'] = budget['budgetNotice']
                if not applied and added and (added['added'] or added['removed']):
                    preview['addedSinceYourRead'] = added['added']
                    if added['removed']:
                        preview['removedSinceYourRead'] = added['removed']
                return preview
            except KnowledgeError as error:
                if error.code == 'REVISION_CONFLICT' and 'revision' in error.details:
                    self._attach_conflict_retry_details(error, scope, op, slug, text, kind, bump, decision_id,
                                                        provenance=norm_provenance, owner_approved=owner_approved)
                raise
        def attempt(value):
            if scope == 'project':
                self._project(value, slug)
            path = 'rules/global.md' if scope=='global' else value['project_paths'][slug]
            doc_for_check = self._full_document(value, path) if op in ('supersede', 'retire', 'checkpoint') else value['documents'][path]
            applied = self._already_applied(doc_for_check, op, text, decision_id)
            if applied and op == 'add':
                # The same text is already CURRENT. Written by this writer, it is a retry whose first outcome was unknown;
                # written by another lead, this writer's add did not happen and the result says whose entry it is.
                entry = next(x for x in value['documents'][path]['current'] if x['id'] == applied[0])
                if entry.get('by') != self.actor:
                    return None, {'slug':slug,'scope':scope,'op':op,'decisionId':None,'previousRevision':expectedRevision,
                                  'revision':value['revision'],'pushed':False,'localApplied':False,'alreadyApplied':False,
                                  'duplicateOf':applied[0],'recordedBy':entry.get('by'),
                                  'note':f'Nothing was written: the same text is already CURRENT as {applied[0]}'
                                         + (f', recorded by {entry["by"]}' if entry.get('by') else '') + '.'}
            if applied:
                # Identical update already in origin (e.g. an earlier attempt whose outcome was unknown).
                return None, {'slug':slug,'scope':scope,'op':op,'decisionId':applied[0],'previousRevision':expectedRevision,
                              'revision':value['revision'],'pushed':True,'localApplied':True,'alreadyApplied':True}
            # An added entry replaces nothing, so entries other writers added to this brief meanwhile are no conflict:
            # the add lands and the result names them, instead of costing the writer a refused call and a retry.
            added = self._check_conflict(expectedRevision, value, path, appending=(op == 'add'))
            if op == 'supersede':
                old_live = next((x for x in doc_for_check['current'] if x.get('id') == decision_id), None)
                eff_kind = self._enforce_inherited_supersede_gate(
                    op, text, kind, old_live, explicit_prov, norm_provenance,
                    verified, capture_verified, deferred_missing_evidence, deferred_too_long,
                )
            else:
                eff_kind = kind
            if op == 'retire' and replaced_by is not None:
                self._resolve_replaced_by(value, scope, slug, decision_id, replaced_by)
            budget = self._budget_gate(value, path, scope, slug, op, text, decision_id, eff_kind)
            commit, stamp, new_id, version = self._stage_commit(value, path, scope, slug, op, text, decision_id, expectedRevision,
                                                                bump=bump, kind=kind, verified=verified,
                                                                replaced_by=replaced_by, reason=reason,
                                                                provenance=norm_provenance, capture_verified=capture_verified,
                                                                owner_approved=owner_approved)
            result = {'slug':slug,'scope':scope,'op':op,'decisionId':new_id,'previousRevision':expectedRevision,
                      'date':stamp,'pushed':True,'localApplied':True}
            if version:
                result['version'] = version
            if capture_verified is not None:
                result['captureVerified'] = capture_verified
            if norm_provenance is not None:
                result['provenance'] = norm_provenance
            if owner_approved is True:
                result['ownerApproved'] = True
            if replaced_by is not None:
                result['replacedByRef'] = replaced_by
            if reason is not None:
                result['retiredReason'] = reason
            if budget:
                result['sizeBudget'] = budget
                if budget.get('budgetNotice'):
                    result['budgetNotice'] = budget['budgetNotice']
            if scope == 'global':
                cur_global_rules = sum(1 for x in value['documents']['rules/global.md']['current']
                                       if x.get('kind') == 'rule' and x.get('status') != 'rejected')
                delta = 1 if (op == 'add' and kind == 'rule') else (-1 if op == 'retire' else 0)
                after_global = max(0, cur_global_rules + delta)
                result['globalRuleCount'] = after_global
                if op in ('add', 'supersede') and after_global > GLOBAL_RULE_SOFT_LIMIT:
                    result['globalGuidance'] = (
                        f'Global rules now have {after_global} active entries (recommended <= {GLOBAL_RULE_SOFT_LIMIT}). '
                        'Reserve global for short, generally permanent universal rules that can be injected every time; '
                        'file project-specific rules in their owning project brief or move them with '
                        'project_reorganize(op="move", slug="global", target="<project>", decision_ids=[...]).'
                    )
            if scope == 'project' and op in ('add', 'supersede') and kind != 'rule':
                state = self._state_note(value, slug)
                if state is None:
                    result['stateNote'] = None
                    result['stateReminder'] = ('This brief has no state note. Write one with op set_state: it is the versioned current '
                                               'truth a reader gets before any entry, and it is what replaces old entries.')
                else:
                    moment = self._when(state['date'], state.get('id'))
                    behind = 1 + sum(1 for x in value['documents'][path]['current']
                                     if x.get('kind') not in ('state', 'rule') and x.get('status') != 'rejected'
                                     and self._when(x['date'], x.get('id')) > moment)
                    result['stateNote'] = {'decisionId':state.get('id'), 'version':state.get('version'), 'date':state['date'],
                                           'entriesSince':behind}
                    if behind >= STATE_BEHIND_ENTRIES:
                        result['stateReminder'] = (f"The state note v{state.get('version')} is {behind} entries behind. If this entry changes "
                                                   'what is true for the lane, update it with op set_state.')
            if added and (added['added'] or added['removed']):
                result['addedSinceYourRead'] = added['added']
                if added['addedTotal'] > len(added['added']):
                    result['addedSinceYourReadTotal'] = added['addedTotal']
                if added['removed']:
                    result['removedSinceYourRead'] = added['removed']
                result['note'] = ('Your entry was added. Since the revision you read, other writers changed this brief: '
                                  'addedSinceYourRead lists their new entries (newest first) and removedSinceYourRead the entries '
                                  'they superseded or retired. Read them, and supersede your entry if they change what it says.')
            if self.actor:
                result['by'] = self.actor
                result['review'] = 'pending: another lead reviews this change with knowledge_review'
            return commit, result
        try:
            return self._transact(attempt)
        except KnowledgeError as error:
            if error.code == 'REVISION_CONFLICT' and 'revision' in error.details:
                self._attach_conflict_retry_details(error, scope, op, slug, text, kind, bump, decision_id,
                                                    provenance=norm_provenance, owner_approved=owner_approved)
            raise

    def _budget_gate(self, value, path, scope, slug, op, text, decision_id, kind):
        """Refuse a write that grows a brief's CURRENT past RESTRUCTURE_AT_TOKENS. The limit is hard: there is no brief
        large enough to be exempt. Owner rules and state notes still land (owner words are never refused; a state
        note is how a brief gets shorter) and report the overrun, after which every further note is refused until
        the brief is back under the limit. When the standing owner rules alone are over the limit the refusal says
        so and returns the split call that partitions the brief into component child briefs."""
        document = value['documents'][path]
        before = current_bytes(document)
        rules_b = rule_bytes(document)
        removed = 0
        removed_rule = 0
        if op in ('supersede', 'retire'):
            old = next((x for x in document['current'] if x.get('id') == decision_id), None)
            if old:
                removed = entry_view_bytes(old)
                if old.get('kind') == 'rule':
                    removed_rule = removed
        elif op == 'set_state':
            states = [x for x in document['current'] if x.get('kind') == 'state']
            removed = sum(entry_view_bytes(x) for x in states)
        added = 0
        added_rule = 0
        if op in ('add', 'supersede', 'set_state') and isinstance(text, str):
            added = entry_view_bytes({'id': 'D99999', 'date': now(), 'text': text, 'status': 'unreviewed'})
            if kind == 'rule':
                added_rule = added
        after = before + added - removed
        rules_after = max(0, rules_b + added_rule - removed_rule)
        non_rule_after = max(0, after - rules_after)
        rule_tokens = estimate_tokens(rules_after)
        non_rule_tokens = estimate_tokens(non_rule_after)
        facts = budget_facts(after)
        over = estimate_tokens(after) > RESTRUCTURE_AT_TOKENS
        if over and after > before and op in ('add', 'supersede') and kind != 'rule':
            label = slug if scope == 'project' else 'global'
            rules_heavy = rule_tokens > RESTRUCTURE_AT_TOKENS
            non_rule_cap = RESTRUCTURE_TARGET_TOKENS if rules_heavy else RESTRUCTURE_AT_TOKENS
            target_bytes = budget_bytes(RESTRUCTURE_TARGET_TOKENS)
            chosen, left = stale_candidates(document, target_bytes)
            details = dict(facts, slug=label, currentTokensBefore=estimate_tokens(before),
                           ruleTokensEstimate=rule_tokens, nonRuleTokensEstimate=non_rule_tokens,
                           nonRuleCapTokens=non_rule_cap,
                           staleCandidates=[{'id': x['id'], 'date': x['date'], 'kind': x.get('kind') or 'note',
                                             'bytes': entry_view_bytes(x), 'preview': ' '.join(x['text'].split())[:140]}
                                            for x in chosen[:40]],
                           staleCandidatesTotal=len(chosen), tokensAfterAgeOut=estimate_tokens(left))
            if scope == 'project' and chosen:
                details['nextCall'] = {'tool': 'project_reorganize', 'arguments': {
                    'op': 'age_out', 'slug': slug, 'expectedRevision': value['revision'],
                    'reason': 'Brief reached the restructure threshold; moving stale entries to its graveyard brief before adding.'}}
            split_template = {'tool': 'project_reorganize', 'arguments': {
                'op': 'split', 'slug': slug, 'new_slug': f'{slug}-<component>',
                'summary': '<one line naming the component, 200 characters or fewer>',
                'decision_ids': ['<ids of the entries, rules included, that belong to that component>'],
                'parent': slug, 'expectedRevision': value['revision'],
                'reason': 'Brief is over its hard size limit; partitioning it into component briefs.'}}
            if rules_heavy:
                # The standing owner rules alone are over the limit. There is no exemption: the brief is
                # partitioned into component briefs, and the rules move with their component. Ageing out stale
                # entries cannot bring it under, so the partition call is returned whatever else is in the brief.
                details['partitionRequired'] = True
                details['ruleEntries'] = [{'id': x['id'], 'date': x['date'], 'bytes': entry_view_bytes(x),
                                           'preview': ' '.join(x['text'].split())[:140]}
                                          for x in document['current'] if x.get('kind') == 'rule'][:80]
                first = ('Stale entries can be aged out first (nextCall), but that alone cannot bring this brief under the '
                         'limit. ' if chosen and scope == 'project' else '')
                if scope == 'project':
                    details['nextCallTemplate'] = split_template
                    details['fix'] = (f'{first}The standing owner rules of {label} alone are about {rule_tokens} tokens, over the '
                                      f'{RESTRUCTURE_AT_TOKENS}-token limit. A brief has a hard size limit, so partition it now, '
                                      'in this turn: group the entries listed in ruleEntries by component and move each group '
                                      'into its own child brief with project_reorganize op="split" (nextCallTemplate, with '
                                      'new_slug, summary and decision_ids filled in; one call per component, parent set to this '
                                      'brief, so every child still inherits the rules that stay here). Keep only the rules that '
                                      'govern every component in this brief. Then retry this write in the brief it belongs to. '
                                      'Do not drop the finding you were writing.')
                else:
                    details['fix'] = (f'{first}The global owner rules alone are about {rule_tokens} tokens, over the '
                                      f'{RESTRUCTURE_AT_TOKENS}-token limit. Move every rule that belongs to one project into '
                                      'that project\'s brief with project_reorganize op="move" (ruleEntries lists them), then '
                                      'retry. Global keeps only rules that apply everywhere.')
            elif chosen and scope == 'project':
                details['fix'] = ('Restructure, then retry this write: project_reorganize op="age_out" moves the stale entries listed '
                                  'here (oldest first; owner rules, the state note and the newest entries stay) into the graveyard brief '
                                  f'{age_out_slug(slug) if scope == "project" else "of the project"}, verbatim and searchable with graveyard_search. '
                                  'Choose differently with decision_ids, or protect entries by superseding/merging them first; '
                                  'split a second work direction into its own brief (op="split"); refresh the state note with op="set_state". '
                                  'Do not drop the finding you were writing.')
            else:
                # Nothing is stale and the rules alone are under the limit: the brief is over it as a whole.
                details['partitionRequired'] = True
                details['entries'] = [{'id': x['id'], 'date': x['date'], 'kind': x.get('kind') or 'note',
                                       'bytes': entry_view_bytes(x), 'preview': ' '.join(x['text'].split())[:100]}
                                      for x in document['current']][:80]
                if scope == 'project':
                    details['nextCallTemplate'] = split_template
                    details['fix'] = (f'No stale entries remain to age_out. The owner rules of {label} (about {rule_tokens} tokens) '
                                      f'and its other entries (about {non_rule_tokens} tokens) are together over the '
                                      f'{RESTRUCTURE_AT_TOKENS}-token limit. A brief has a hard size limit, so partition it now, '
                                      'in this turn: group the entries listed in entries by component and move each group into '
                                      'its own child brief with project_reorganize op="split" (nextCallTemplate, with new_slug, '
                                      'summary and decision_ids filled in; parent set to this brief, so the child inherits the '
                                      'rules that stay here). Replacing long entries with shorter ones (op="supersede") or '
                                      'retiring obsolete ones also counts. Then retry this write in the brief it belongs to. '
                                      'Do not drop the finding you were writing.')
                else:
                    details['fix'] = (f'The global rules (about {rule_tokens} tokens) and the '
                                      f'other global entries (about {non_rule_tokens} tokens) are together over the '
                                      f'{RESTRUCTURE_AT_TOKENS}-token limit. Move every entry that belongs to one project into that '
                                      'project\'s brief with project_reorganize op="move" (entries lists them), then retry.')
            raise KnowledgeError('RESTRUCTURE_REQUIRED',
                                 f'{label} CURRENT would be about {estimate_tokens(after)} tokens, over the restructure threshold of '
                                 f'{RESTRUCTURE_AT_TOKENS} (half of the {VENDOR_TOOL_RESULT_TOKENS}-token vendor tool-result limit). '
                                 'Restructure the brief instead of adding to it; nothing was written', **details)
        if over:
            facts['restructureRequired'] = True
            facts['guidance'] = (f'This brief is over its hard size limit. Partition it now, in this turn: project_reorganize '
                                 f'op="split" slug="{slug}" moves one component\'s entries, rules included, into a child brief, '
                                 'and op="age_out" moves stale notes to its graveyard brief. Further notes are refused until '
                                 'it is back under the limit.') if scope == 'project' else (
                                 'Global is over its hard size limit: move project-specific rules and entries to their briefs '
                                 '(project_reorganize op="move"). Further notes are refused until it is back under the limit.')
            return facts
        if estimate_tokens(after) > RESTRUCTURE_WARN_TOKENS:
            facts['guidance'] = (f'This brief is at {estimate_tokens(after)} of {RESTRUCTURE_AT_TOKENS} tokens. Restructure soon '
                                 '(op="age_out", split or supersede) rather than waiting to be refused.')
            return facts
        return None

    def _attach_conflict_retry_details(self, error, scope, op, slug, text, kind, bump, decision_id,
                                       provenance=None, owner_approved=None):
        latest_rev = error.details['revision']
        retry_args = {'scope': scope, 'op': op, 'expectedRevision': latest_rev}
        if slug is not None:
            retry_args['slug'] = slug
        if text is not None and op != 'retire':
            retry_args['text'] = text
        if kind is not None:
            retry_args['kind'] = kind
        if bump is not None and op == 'set_state':
            retry_args['bump'] = bump
        if provenance is not None and op in ('add', 'supersede'):
            retry_args['provenance'] = provenance
        if owner_approved is not None and op in ('add', 'supersede'):
            retry_args['owner_approved'] = owner_approved
        replaced_by = None
        if decision_id is not None:
            retry_args['decision_id'] = decision_id
            for rem in error.details.get('removed') or ():
                if rem.get('id') == decision_id and rem.get('replacedBy'):
                    replaced_by = rem['replacedBy']
                    retry_args['decision_id'] = replaced_by
                    break
        error.details['retryArguments'] = retry_args
        if replaced_by is not None:
            error.details['targetReplacedBy'] = replaced_by
            error.details['hint'] = (
                f'Target {decision_id} was already superseded by {replaced_by} at revision {latest_rev[:12]}. '
                f'Review "changed" and retry with retryArguments (decision_id="{replaced_by}", expectedRevision="{latest_rev}").'
            )
        else:
            error.details['hint'] = (
                f'Review "changed" and "removed", then retry project_update with expectedRevision="{latest_rev}" (see retryArguments).'
            )
        snap = getattr(self, '_snapshot', None)
        if isinstance(snap, dict) and scope == 'project' and slug in snap.get('project_paths', {}):
            st = self._state_note(snap, slug)
            error.details['stateNote'] = ({'decisionId': st.get('id'), 'version': st.get('version'), 'date': st['date']} if st else None)

    def _owner_said(self, passage):
        """True when this passage appears in a captured owner message (whitespace normalised). False when it does not,
        or when owner messages cannot be read here: an unverifiable passage is never treated as the owner's words."""
        wanted = ' '.join(str(passage or '').split())
        if not wanted:
            return False
        try:
            return any(wanted in ' '.join(str(row.get('text') or '').split()) for row in self._memory()._owner_messages())
        except Exception:
            return False

    def _quote_verified(self, text):
        """True when every straight-quoted passage of 12+ characters appears in a captured owner message, False when one
        does not, None when there is no quote or owner messages cannot be read here."""
        quotes = [' '.join(q.split()) for q in RULE_QUOTE.findall(text or '')]
        if not quotes:
            return None
        try:
            messages = [' '.join(str(row.get('text') or '').split()) for row in self._memory()._owner_messages()]
        except Exception:
            return None
        if not messages:
            return None
        return all(any(q in m for m in messages) for q in quotes)

    def _capture_verified(self, names):
        """Verify cited spool capture filenames against the local spool trust boundary.
        Returns True when every cited capture exists locally and passes validation, False when any
        cited capture exists locally but fails integrity/symlink/digest/origin checks, or None
        when a cited capture is not present on this host (e.g. captured on another machine)."""
        if not names:
            return None
        try:
            mem = self._memory()
            verified_owner = {row.get('name') for row in mem._owner_messages() if isinstance(row.get('name'), str)}
            indexed_names = {row.get('name') for row in mem._owner_index() if isinstance(row.get('name'), str)}
            pending_dir = mem._pending_dir()
            reconciled_dir = mem._reconciled_dir()
        except Exception:
            return None
        verified_count = 0
        for name in names:
            if not _valid_capture_name(name):
                return False
            if name in verified_owner:
                verified_count += 1
                continue
            local_paths = [d / name for d in (pending_dir, reconciled_dir)
                           if not mem._has_symlink_component(d) and ((d / name).exists() or (d / name).is_symlink())]
            if name in indexed_names:
                # Present in local owner-messages.jsonl but excluded from verified_owner (tampered/symlink/non-owner).
                return False
            if local_paths:
                # Present as a local pending/reconciled capture outside owner-messages.jsonl (e.g. memory_capture).
                rec = mem._owner_record(name)
                if rec is None or not mem._validate_spool_record(rec, require_owner_ingress_source=False):
                    return False
                verified_count += 1
        if verified_count == len(names):
            return True
        return None

    def project_reorganize(self, op=None, expectedRevision=None, reason=None, slug=None, target=None, new_slug=None, summary=None,
                           text=None, decision_ids=None, parent=None):
        """Create, merge, split, move, archive, restore or link project briefs in one atomic, audited commit.
        Nothing is deleted: moved entries are copied verbatim with provenance and the originals go to the source's HISTORY,
        linked to a pointer entry; archived briefs keep their file and can be restored. Every operation can be undone.
        A brief may sit under a parent brief (create/split parent, or link): it inherits every owner rule of its parents."""
        if op not in REORGANIZE_OPS:
            raise KnowledgeError('INVALID_ARGUMENT','op is one of '+', '.join(REORGANIZE_OPS))
        if not isinstance(expectedRevision,str) or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}',expectedRevision):
            raise KnowledgeError('INVALID_ARGUMENT','expectedRevision must be a full Git revision', **self._current_revision_details())
        if not isinstance(reason,str) or not reason.strip() or '\x00' in reason or len(reason) > 4000:
            raise KnowledgeError('INVALID_ARGUMENT','reason is required: why this reorganization is right (up to 4000 characters)')
        reason = ' '.join(reason.split())
        needs = {'create':{'slug','summary','text'}, 'merge':{'slug','target'}, 'split':{'slug','new_slug','summary','decision_ids'},
                 'move':{'slug','target','decision_ids'}, 'archive':{'slug'}, 'restore':{'slug'}, 'link':{'slug'},
                 'age_out':{'slug'}}[op]
        optional = {'create':{'parent'}, 'split':{'parent'}, 'link':{'target'}, 'age_out':{'decision_ids'}}.get(op, set())
        given = {name for name,value in (('slug',slug),('target',target),('new_slug',new_slug),('summary',summary),('text',text),
                                         ('decision_ids',decision_ids),('parent',parent)) if value is not None}
        if not needs <= given <= needs|optional:
            raise KnowledgeError('INVALID_ARGUMENT',f'{op} takes: reason, '+', '.join(sorted(needs))+
                                 (' and optionally '+', '.join(sorted(optional)) if optional else ''))
        if parent == '' and op != 'split':
            raise KnowledgeError('INVALID_ARGUMENT','parent "" (no parent) only applies to split; omit parent instead')
        for name, value in (('slug',slug),('target',target),('new_slug',new_slug),('parent',parent or None)):
            if value is not None and (not isinstance(value,str) or not re.fullmatch(SLUG,value) or len(value) > 64):
                raise KnowledgeError('INVALID_ARGUMENT',f'{name} must be a safe lowercase slug of at most 64 characters')
        if summary is not None and (not isinstance(summary,str) or not summary.strip() or len(summary) > 200
                                    or re.search(r'[\[\]`;]', summary) or summary.splitlines() != [summary]
                                    or any(unicodedata.category(c) in ('Cc','Cf','Zl','Zp') for c in summary)):
            raise KnowledgeError('INVALID_ARGUMENT','summary is one line of at most 200 characters without [ ] ; ` or control characters')
        if text is not None and (not isinstance(text,str) or not text.strip() or '\x00' in text):
            raise KnowledgeError('INVALID_ARGUMENT','text must be nonempty text without NUL')
        if decision_ids is not None and (not isinstance(decision_ids,list) or not 1 <= len(decision_ids) <= REORGANIZE_MAX_IDS
                                         or not all(isinstance(x,str) and re.fullmatch(r'D[1-9][0-9]*',x) for x in decision_ids)
                                         or len(set(decision_ids)) != len(decision_ids)):
            raise KnowledgeError('INVALID_ARGUMENT','decision_ids must be distinct D<n>')
        if op in ('merge','move','link') and slug == target:
            raise KnowledgeError('INVALID_ARGUMENT','source and target must differ')

        def attempt(value):
            index = value['files']['INDEX.md']
            rows = {r[1]:r for r in index_rows(index)}
            tree_paths = set(git(self.config.repo,'ls-tree','-r','--name-only',value['revision'],timeout=self.config.timeout).decode().split('\n'))
            stamp = now()
            documents, files = {}, {}
            parents = dict(value['parents'])
            def fresh(path):
                if path not in documents:
                    documents[path] = json.loads(json.dumps(self._full_document(value, path)))
                return documents[path]
            def next_id(document):
                return 'D'+str(max((int(x['id'][1:]) for group in document.values() for x in group if 'id' in x), default=0)+1)
            def pointer(document, words, replaced=()):
                identity = next_id(document)
                moved = [x for x in document['current'] if x['id'] in replaced]
                document['current'] = [x for x in document['current'] if x['id'] not in replaced]
                document['history'] += [{**x,'supersededAt':stamp,'replacement':identity} for x in moved]
                document['current'].append(self._authored({'id':identity,'date':stamp,'text':words,'reorganize':op}))
                return identity
            def active(name, role):
                if name not in value['projects']:
                    raise KnowledgeError('UNKNOWN_PROJECT',f'{role} {name} is not an active project', slug=name)
                return value['project_paths'][name]
            def unused(name):
                if name in rows or f'projects/{name}/brief.md' in tree_paths or name in value['projects']:
                    raise KnowledgeError('PROJECT_EXISTS',f'{name} already exists in INDEX or the repository; choose another slug or restore it',
                                         slug=name)
            def copy_into(document, entries, source):
                ids = []
                for entry in entries:
                    identity = next_id(document)
                    document['current'].append(moved_copy(entry, source, identity, stamp))
                    ids.append(identity)
                return ids
            def strict(paths):
                if expectedRevision == value['revision']:
                    return
                if not self._is_ancestor(expectedRevision, value['revision']):
                    raise KnowledgeError('REVISION_CONFLICT','expectedRevision is not in this repository history; reread and retry with "revision"',
                                         revision=value['revision'])
                touched = git(self.config.repo,'diff','--name-only',expectedRevision,value['revision'],'--',*paths,
                              timeout=self.config.timeout).decode().split()
                if touched:
                    raise KnowledgeError('REVISION_CONFLICT','Briefs or INDEX changed since expectedRevision; reread them and retry with "revision"',
                                         revision=value['revision'], paths=touched)
            result = {'op':op,'reason':reason,'previousRevision':expectedRevision,'date':stamp,'pushed':True,'localApplied':True}
            if op == 'create':
                unused(slug)
                strict(['INDEX.md'])
                path = f'projects/{slug}/brief.md'
                placed = ''
                if parent:
                    active(parent, 'parent')
                    parents[slug] = parent
                    placed = f' Child brief of {parent}: it inherits {parent}\'s owner rules.'
                documents[path] = {'current':[self._authored({'id':'D1','date':stamp,'text':f'{summary}\n\nCreated {stamp}: {reason}{placed}\n\n{text}',
                                                              'reorganize':'create'})],
                                   'history':[]}
                created_bytes = current_bytes(documents[path])
                if estimate_tokens(created_bytes) > RESTRUCTURE_AT_TOKENS:
                    raise KnowledgeError('RESTRUCTURE_REQUIRED',
                                         f'{slug} would start at about {estimate_tokens(created_bytes)} tokens, over the limit of '
                                         f'{RESTRUCTURE_AT_TOKENS}; nothing was written',
                                         **budget_facts(created_bytes), slug=slug,
                                         fix='A brief has a hard size limit. Create the brief with a short opening text and add '
                                             'the rest as separate entries, in component child briefs where it is long.')
                files['INDEX.md'] = set_index_row(index, slug, index_line(slug, 'active', summary))
                result.update(slug=slug, decisionId='D1', parent=parent)
            elif op in ('merge','move'):
                def move_path(name, role):
                    if op == 'move' and name == 'global':
                        return 'rules/global.md'
                    return active(name, role)
                source_path, target_path = move_path(slug, 'source'), move_path(target, 'target')
                strict([source_path, target_path])
                source, destination = fresh(source_path), fresh(target_path)
                chosen = [x for x in source['current'] if op=='merge' or x['id'] in decision_ids]
                if op == 'move':
                    absent = sorted(set(decision_ids)-{x['id'] for x in chosen})
                    if absent:
                        raise KnowledgeError('DECISION_NOT_CURRENT','Some decisions are not CURRENT in the source', decisionIds=absent)
                    if target == 'global':
                        non_rules = [x['id'] for x in chosen if x.get('kind') != 'rule']
                        if non_rules:
                            raise KnowledgeError('INVALID_ARGUMENT',
                                                 'Only kind="rule" entries may move into global; global is reserved for short, generally permanent universal rules',
                                                 decisionIds=non_rules)
                    if len(chosen) == len(source['current']):
                        if slug == 'global':
                            raise KnowledgeError('INVALID_ARGUMENT',
                                                 'Global rules cannot be emptied completely by move; keep at least one permanent universal global rule')
                        raise KnowledgeError('INVALID_ARGUMENT','Moving every entry empties the source; use merge, which also archives it')
                target_before = current_bytes(destination)
                copied = copy_into(destination, chosen, slug)
                target_after = current_bytes(destination)
                target_over = (target != 'global' and target_after > target_before
                               and estimate_tokens(target_after) > RESTRUCTURE_AT_TOKENS)
                if target_over and any(x.get('kind') != 'rule' for x in chosen):
                    # The hard size limit holds for the brief entries are moved into, not only for project_update.
                    if op == 'merge':
                        other_way = (f'Or keep {slug} as its own brief and connect the two with project_reorganize op="link".')
                    elif slug == 'global':
                        other_way = 'Or move these entries into a project brief that has room.'
                    else:
                        other_way = (f'Or put these entries in a brief of their own: project_reorganize op="split" on {slug} with '
                                     f'parent="{target}" makes a child brief of {target} that inherits its rules.')
                    raise KnowledgeError('RESTRUCTURE_REQUIRED',
                                         f'{target} CURRENT would be about {estimate_tokens(target_after)} tokens after this {op}, '
                                         f'over the limit of {RESTRUCTURE_AT_TOKENS}; nothing was written',
                                         **budget_facts(target_after), slug=target, currentTokensBefore=estimate_tokens(target_before),
                                         fix=(f'A brief has a hard size limit. Bring {target} under the limit first (age_out, or '
                                              f'split a component out of it), then retry. {other_way}'))
                verb = 'Merged' if op=='merge' else 'Moved'
                if op == 'move' and slug == 'global':
                    # Keep rules/global.md CURRENT strictly clean active global rules (no untyped pointer notes);
                    # record movedTo provenance on each archived entry in rules/global.md HISTORY.
                    replaced_ids = {x['id'] for x in chosen}
                    source['current'] = [x for x in source['current'] if x['id'] not in replaced_ids]
                    moved_refs = []
                    for entry, cid in zip(chosen, copied):
                        dest_ref = f'{target}:{cid}'
                        moved_refs.append(dest_ref)
                        source['history'].append({**entry, 'supersededAt': stamp, 'movedTo': dest_ref, 'movedReason': reason})
                    result.update(slug=slug, target=target, sourcePointer=None, movedTo=moved_refs, copiedIds=copied,
                                  globalRuleCount=sum(1 for x in source['current'] if x.get('kind') == 'rule' and x.get('status') != 'rejected'))
                else:
                    dest_label = 'global rules' if target == 'global' else f'project {target}'
                    here = pointer(source, f'{verb} {compact_ids([x["id"] for x in chosen])} into {dest_label} as {compact_ids(copied)} on {stamp}: {reason}',
                                   {x['id'] for x in chosen})
                    result.update(slug=slug, target=target, sourcePointer=here, copiedIds=copied)
                    if target == 'global':
                        result['globalRuleCount'] = sum(1 for x in destination['current'] if x.get('kind') == 'rule' and x.get('status') != 'rejected')
                if target_over:
                    # Owner rules are never refused; the overrun is reported and the target must be partitioned.
                    result['targetSizeBudget'] = dict(budget_facts(target_after), restructureRequired=True, guidance=(
                        f'{target} is over its hard size limit after receiving these owner rules. Partition it into '
                        'component child briefs now with project_reorganize op="split".'))
                if op == 'merge':
                    strict(['INDEX.md'])
                    files['INDEX.md'] = flip_index_state(index, slug, 'archive')
                    # The merged brief's children move under the target with the entries.
                    for child, above in list(parents.items()):
                        if above == slug and child == target:
                            del parents[child]
                        elif above == slug:
                            parents[child] = target
                    parents.pop(slug, None)
                    if source_path != f'projects/{slug}/brief.md':
                        raise KnowledgeError('INVALID_ARGUMENT','Only briefs stored at projects/<slug>/brief.md can be merged (restorable)')
            elif op == 'split':
                source_path = active(slug, 'source')
                unused(new_slug)
                strict([source_path, 'INDEX.md'])
                source = fresh(source_path)
                chosen = [x for x in source['current'] if x['id'] in decision_ids]
                absent = sorted(set(decision_ids)-{x['id'] for x in chosen})
                if absent:
                    raise KnowledgeError('DECISION_NOT_CURRENT','Some decisions are not CURRENT in the source', decisionIds=absent)
                if len(chosen) == len(source['current']):
                    raise KnowledgeError('INVALID_ARGUMENT','A split must leave entries in the source; rename-style moves are a merge into a new brief')
                path = f'projects/{new_slug}/brief.md'
                above = slug if parent is None else (parent or None)
                if above:
                    active(above, 'parent')
                    parents[new_slug] = above
                placed = f' Child brief of {above}: it inherits {above}\'s owner rules.' if above else ''
                created = {'current':[self._authored({'id':'D1','date':stamp,'text':f'{summary}\n\nSplit from project {slug} on {stamp}: {reason}{placed}',
                                                      'reorganize':'split'})],
                           'history':[]}
                copied = copy_into(created, chosen, slug)
                created_bytes = current_bytes(created)
                if len(chosen) > 1 and estimate_tokens(created_bytes) > RESTRUCTURE_AT_TOKENS:
                    raise KnowledgeError('RESTRUCTURE_REQUIRED',
                                         f'{new_slug} would start at about {estimate_tokens(created_bytes)} tokens, over the limit of '
                                         f'{RESTRUCTURE_AT_TOKENS}; nothing was written',
                                         **budget_facts(created_bytes), slug=new_slug,
                                         fix='A brief has a hard size limit. Split fewer entries into this child brief and put the '
                                             'rest in another component brief with a second op="split" call.')
                documents[path] = created
                here = pointer(source, f'Split {compact_ids([x["id"] for x in chosen])} into new project {new_slug} as {compact_ids(copied)} on {stamp}: {reason}',
                               {x['id'] for x in chosen})
                files['INDEX.md'] = set_index_row(index, new_slug, index_line(new_slug, 'active', summary))
                result.update(slug=slug, newSlug=new_slug, sourcePointer=here, copiedIds=copied, parent=above)
            elif op == 'age_out':
                source_path = active(slug, 'source')
                archive_slug = age_out_slug(slug)
                if archive_slug in value['archived']:
                    archive_path = value['archived'][archive_slug]['path']
                    archive_doc = json.loads(json.dumps(self._graveyard_document(value, archive_slug)))
                    strict([source_path, archive_path])
                elif archive_slug in value['projects']:
                    archive_path = value['project_paths'][archive_slug]
                    strict([source_path, archive_path])
                    archive_doc = fresh(archive_path)
                else:
                    unused(archive_slug)
                    strict([source_path, 'INDEX.md'])
                    archive_path = f'projects/{archive_slug}/brief.md'
                    archive_doc = {'current':[self._authored({'id':'D1','date':stamp,'reorganize':'age_out',
                                   'text':f'Graveyard of stale {slug} entries. Created {stamp} by age_out: entries move here '
                                          f'verbatim when {slug} reaches its restructure threshold. Historical, not current '
                                          f'instructions; read with graveyard_search or graveyard_read.'})],
                                   'history':[]}
                    summary_line = f'Stale entries aged out of {slug} (graveyard)'
                    files['INDEX.md'] = flip_index_state(set_index_row(index, archive_slug, index_line(archive_slug, 'active', summary_line)),
                                                         archive_slug, 'archive')
                source = fresh(source_path)
                before = current_bytes(source)
                if decision_ids:
                    chosen = [x for x in source['current'] if x['id'] in decision_ids]
                    absent = sorted(set(decision_ids)-{x['id'] for x in chosen})
                    if absent:
                        raise KnowledgeError('DECISION_NOT_CURRENT','Some decisions are not CURRENT in the source', decisionIds=absent)
                    rules = [x['id'] for x in chosen if x.get('kind') == 'rule']
                    if rules:
                        raise KnowledgeError('PROTECTED_ENTRY','Owner rules do not go stale by age_out; supersede, retire or move them '
                                             'explicitly', decisionIds=rules)
                else:
                    chosen, _ = stale_candidates(source, budget_bytes(RESTRUCTURE_TARGET_TOKENS))
                if not chosen:
                    raise KnowledgeError('NOTHING_TO_AGE_OUT', 'No stale entries to move: what is left is owner rules, the state '
                                         'note and the newest entries. Split a second work direction into its own brief, or supersede '
                                         'long entries with shorter ones.', **budget_facts(before))
                if len(chosen) == len(source['current']):
                    raise KnowledgeError('INVALID_ARGUMENT','age_out must leave entries in the source')
                copied = copy_into(archive_doc, chosen, slug)
                documents[archive_path] = archive_doc
                moved = {x['id'] for x in chosen}
                source['current'] = [x for x in source['current'] if x['id'] not in moved]
                for entry, identity in zip(chosen, copied):
                    # The verbatim text now lives in the graveyard brief; HISTORY keeps a short stub so the brief file
                    # stops growing and old citations still resolve (DECISION_NOT_CURRENT names movedTo).
                    stub = {k: v for k, v in entry.items() if k != 'text'}
                    stub.update(text=f'Aged out to {archive_slug}:{identity} on {stamp}.', supersededAt=stamp,
                                movedTo=f'{archive_slug}:{identity}', movedReason=reason)
                    source['history'].append(stub)
                identity = next_id(source)
                source['current'].append(self._authored({'id':identity,'date':stamp,'reorganize':'age_out','text':
                    f'Aged out {compact_ids(sorted(moved))} ({len(chosen)} stale entries) to graveyard brief {archive_slug} as '
                    f'{compact_ids(copied)} on {stamp}: {reason} Read them with graveyard_search or graveyard_read; undo with '
                    f'project_reorganize restore + move.'}))
                after = current_bytes(source)
                result.update(slug=slug, target=archive_slug, sourcePointer=identity, copiedIds=copied,
                              movedIds=sorted(moved, key=lambda x: int(x[1:])), currentTokensBefore=estimate_tokens(before),
                              **budget_facts(after))
                if estimate_tokens(after) > RESTRUCTURE_AT_TOKENS:
                    result['stillOverThreshold'] = True
                    result['guidance'] = ('Owner rules, the state note and the newest entries alone exceed the threshold: split a '
                                          'work direction into a child brief or supersede long entries with shorter ones.')
            elif op == 'link':
                path = active(slug, 'project')
                strict([path])
                if target:
                    active(target, 'parent')
                    parents[slug] = target
                    words = f'Linked under parent brief {target} on {stamp}: it inherits {target}\'s owner rules. {reason}'
                else:
                    if slug not in parents:
                        raise KnowledgeError('INVALID_ARGUMENT',f'{slug} has no parent to unlink')
                    words = f'Unlinked from parent brief {parents.pop(slug)} on {stamp}: {reason}'
                here = pointer(fresh(path), words)
                result.update(slug=slug, target=target, decisionId=here)
            elif op == 'archive':
                path = active(slug, 'project')
                if path != f'projects/{slug}/brief.md':
                    raise KnowledgeError('INVALID_ARGUMENT','Only briefs stored at projects/<slug>/brief.md can be archived (restorable)')
                children = sorted(c for c, above in parents.items() if above == slug)
                if children:
                    raise KnowledgeError('CHILDREN_ACTIVE',f'{slug} still has child briefs; link or merge them first', children=children)
                strict([path, 'INDEX.md'])
                here = pointer(fresh(path), f'Archived on {stamp}: {reason}')
                files['INDEX.md'] = flip_index_state(index, slug, 'archive')
                parents.pop(slug, None)
                for child, above in list(parents.items()):
                    if above == slug:
                        del parents[child]
                result.update(slug=slug, decisionId=here)
            else:
                row = rows.get(slug)
                path = f'projects/{slug}/brief.md'
                if not row or row[2] != 'archive' or row[3] != path or path not in tree_paths:
                    raise KnowledgeError('NOT_RESTORABLE',f'{slug} is not an archived brief stored at {path}', slug=slug)
                strict([path, 'INDEX.md'])
                content = git(self.config.repo,'show',f'{value["revision"]}:{path}',timeout=self.config.timeout).decode('utf-8','strict')
                document = parse_document(content) if content.startswith(DOCUMENT_MAGIC) else parse_document(migrate_w4(content.encode(), stamp).decode())
                here = pointer(document, f'Restored on {stamp}: {reason}')
                documents[path] = document
                files['INDEX.md'] = flip_index_state(index, slug, 'active')
                result.update(slug=slug, decisionId=here)
            problem = tree_problem(parents)
            if problem:
                raise KnowledgeError('INVALID_ARGUMENT', problem)
            rendered_tree = render_tree(parents)
            tree_changed = parents != value['parents'] or (
                op == 'archive' and TREE_FILE in value['files'] and value['files'].get(TREE_FILE) != rendered_tree
            )
            if tree_changed:
                strict([TREE_FILE])
                files[TREE_FILE] = rendered_tree
            if self.actor:
                result.update(by=self.actor, review='pending: another lead reviews this change with knowledge_review')
            record = {'op':'reorganize:'+op,'reason':reason,'date':stamp,'baseRevision':expectedRevision,
                      **{k:v for k,v in result.items() if k in ('slug','target','newSlug','copiedIds','sourcePointer','decisionId','parent','by')},
                      **({'targetDecisionIds':list(decision_ids)} if decision_ids else {})}
            commit = self._commit_files(value, documents, files, record, f'knowledge: reorganize {op} {slug}')
            return commit, result
        return self._transact(attempt, 'Reread the briefs before retrying: a reorganization that already landed is visible there '
                                       '(a retry would be refused, never applied twice)')

    # ---- Guardian review, lead records and the scope packet (TEHarness) ----

    def _documents_by_scope(self, value):
        """[(label, path)] for global and every active project."""
        return [('global', 'rules/global.md')] + [(slug, value['project_paths'][slug]) for slug in value['projects']]

    def lead_record(self, _value=None):
        """Per-lead record from the briefs themselves: changes written, approved and rejected by other leads.
        A lead is flagged (no guardian duty) when, among its last FLAG_WINDOW reviewed changes, at least FLAG_MIN_REJECTED
        were rejected and they are at least FLAG_REJECT_RATIO of them."""
        value = _value if _value is not None else self.snapshot()
        rows = {}
        for label, path in self._documents_by_scope(value):
            document = value['documents'][path]
            if isinstance(document, _LazyDocument) and not document.has_loaded_history():
                hist_entries = value.get('historyLeadMeta', {}).get(path, ())
            else:
                hist_entries = document['history']
            for entry in list(document['current']) + list(hist_entries):
                author = entry.get('by')
                if not isinstance(author, str):
                    continue
                row = rows.setdefault(author, {'lead': author, 'written': 0, 'approved': 0, 'rejected': 0, 'pending': 0, 'decided': []})
                row['written'] += 1
                if entry.get('rejectedBy'):
                    row['rejected'] += 1
                    row['decided'].append((entry.get('rejectedAt') or entry['date'], False))
                elif entry.get('reviewedBy'):
                    row['approved'] += 1
                    row['decided'].append((entry.get('reviewedAt') or entry['date'], True))
                elif entry.get('status') == 'unreviewed' and entry in document['current']:
                    row['pending'] += 1
        leads = []
        for row in rows.values():
            recent = [ok for _, ok in sorted(row.pop('decided'))][-FLAG_WINDOW:]
            rejected = recent.count(False)
            row['flagged'] = rejected >= FLAG_MIN_REJECTED and rejected >= FLAG_REJECT_RATIO*len(recent)
            leads.append(row)
        leads.sort(key=lambda r: r['lead'])
        return {'revision': value['revision'], 'leads': leads,
                'rule': f'flagged when at least {FLAG_MIN_REJECTED} of the last {FLAG_WINDOW} reviewed changes were rejected '
                        f'and they are at least {int(FLAG_REJECT_RATIO*100)}% of them; a flagged lead cannot review others'}

    def _flagged(self, lead):
        return any(r['lead'] == lead and r['flagged'] for r in self.lead_record()['leads'])

    def knowledge_review(self, expectedRevision=None, decision_id=None, verdict=None, reason=None, slug=None, scope='project'):
        """Another lead's verdict on a lead's change. approve marks it reviewed. reject takes it out of CURRENT (kept in
        HISTORY with the reason) and puts back what it replaced; a reorganization is rejected and then undone with the
        inverse project_reorganize, which the result names. A lead never reviews its own change."""
        reviewer = self.actor or 'owner'
        if verdict not in ('approve', 'reject') or scope not in ('project', 'global'):
            raise KnowledgeError('INVALID_ARGUMENT', 'verdict is approve or reject; scope is project or global')
        if not isinstance(decision_id, str) or not re.fullmatch(r'D[1-9][0-9]*', decision_id):
            raise KnowledgeError('INVALID_ARGUMENT', 'decision_id must be D<n>')
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 4000:
            raise KnowledgeError('INVALID_ARGUMENT', 'reason is required: what you checked and why this verdict')
        if not isinstance(expectedRevision, str) or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', expectedRevision):
            raise KnowledgeError('INVALID_ARGUMENT', 'expectedRevision must be a full Git revision', **self._current_revision_details())
        if (scope == 'global') != (slug is None):
            raise KnowledgeError('INVALID_ARGUMENT', 'project scope names slug; global scope omits it')
        reason = ' '.join(reason.split())
        if self.actor and self._flagged(self.actor):
            raise KnowledgeError('REVIEWER_FLAGGED', 'Other leads keep rejecting your changes, so you cannot review theirs until your '
                                 'record recovers (lead_record)')
        def attempt(value):
            if scope == 'project':
                self._project(value, slug)
            path = 'rules/global.md' if scope == 'global' else value['project_paths'][slug]
            document = json.loads(json.dumps(self._full_document(value, path)))
            entry = next((x for x in document['current'] if x.get('id') == decision_id), None)
            if entry is None:
                raise KnowledgeError('DECISION_NOT_CURRENT', 'Only a CURRENT entry can be reviewed', decisionId=decision_id)
            if entry.get('status') != 'unreviewed' or not entry.get('by'):
                raise KnowledgeError('NOT_PENDING', 'This entry is not a lead change waiting for review', decisionId=decision_id)
            if entry['by'] == reviewer:
                raise KnowledgeError('SELF_REVIEW', 'A lead never reviews its own change; another lead must', decisionId=decision_id)
            self._check_conflict(expectedRevision, value, path)
            stamp = now()
            result = {'slug': slug, 'scope': scope, 'decisionId': decision_id, 'verdict': verdict, 'reviewer': reviewer,
                      'author': entry['by'], 'date': stamp, 'pushed': True, 'localApplied': True}
            if verdict == 'approve':
                entry.update(status='reviewed', reviewedBy=reviewer, reviewedAt=stamp, reviewNote=reason)
            elif entry.get('reorganize'):
                entry.update(status='rejected', rejectedBy=reviewer, rejectedAt=stamp, rejectReason=reason)
                result['undo'] = (f'Undo the {entry["reorganize"]} with the inverse project_reorganize (restore an archived brief, move '
                                  'copied entries back, link or unlink), citing this review')
            else:
                position = document['current'].index(entry)
                document['current'].remove(entry)
                document['history'].append({**entry, 'supersededAt': stamp, 'rejectedBy': reviewer, 'rejectedAt': stamp,
                                            'rejectReason': reason})
                replaced = ([entry['supersedes']] if entry.get('supersedes') else []) + list(entry.get('replaces') or [])
                back = []
                for old in [x for x in document['history'] if x.get('id') in replaced and x.get('replacement') == decision_id]:
                    document['history'].remove(old)
                    restored = {k: v for k, v in old.items() if k not in ('supersededAt', 'replacement')}
                    back.append(restored)
                document['current'][position:position] = back
                result['restored'] = [x['id'] for x in back]
            record = {'op': 'review:' + verdict, 'slug': slug, 'scope': scope, 'decisionId': decision_id, 'reviewer': reviewer,
                      'author': entry['by'], 'reason': reason, 'date': stamp, 'baseRevision': expectedRevision}
            return self._commit_files(value, {path: document}, {}, record, f'knowledge: review {verdict} {slug or "global"} {decision_id}'), result
        return self._transact(attempt)

    def _declared(self):
        if not self.scope_file:
            return {}
        try:
            data = json.loads(Path(self.scope_file).read_text(encoding='utf-8'))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _scope_key(self, actor, conversation=None):
        if not actor:
            return None
        conv = conversation if conversation is not None else self.conversation
        return f'{actor}@{conv}' if conv else actor

    def knowledge_scope(self, slugs=None):
        """Declare (slugs given) or read the briefs this lead is working on. TEHarness puts their owner rules and entries into
        this lead's prompt from the next turn on, so declare the brief of the work you are doing now."""
        if not self.actor:
            raise KnowledgeError('LEAD_REQUIRED', 'knowledge_scope belongs to a TEHarness lead')
        if not self.scope_file:
            raise KnowledgeError('UNAVAILABLE', 'Lead scopes are not configured on this host')
        value = self.snapshot()
        if slugs is not None:
            if (not isinstance(slugs, list) or len(slugs) > 4 or len(set(slugs)) != len(slugs)
                    or not all(isinstance(x, str) and re.fullmatch(SLUG, x) for x in slugs)):
                raise KnowledgeError('INVALID_ARGUMENT', 'slugs is a list of up to 4 distinct project slugs ([] clears it)')
            for slug in slugs:
                self._project(value, slug)
            path = Path(self.scope_file)
            path.parent.mkdir(parents=True, exist_ok=True)
            lock_file = path.with_suffix('.lock')
            with open(lock_file, 'a+b') as lock:
                token = _acquire_file_lock(lock, lock_file, non_blocking=False)
                try:
                    data = self._declared()
                    scope_key = self._scope_key(self.actor)
                    data[scope_key] = {'slugs': slugs, 'at': now()}
                    temporary = path.with_name(path.name + f'.{os.getpid()}.tmp')
                    temporary.write_text(json.dumps(data, indent=1, sort_keys=True) + '\n', encoding='utf-8')
                    os.replace(temporary, path)
                finally:
                    _release_file_lock(lock, token)
        declared = self._declared().get(self._scope_key(self.actor)) or {'slugs': [], 'at': None}
        return {'lead': self.actor, 'slugs': [x for x in declared['slugs'] if x in value['projects']], 'declaredAt': declared['at'],
                'note': 'TEHarness puts these briefs\' owner rules (and their parents\') and their entries into your prompt every turn.'}

    def _pending_for_reviewer(self, value, reviewer):
        if not reviewer:
            return []
        docs = value['documents']
        pending = []
        for label, path in self._documents_by_scope(value):
            for x in docs[path]['current']:
                if x.get('status') == 'unreviewed' and x.get('by') and x['by'] != reviewer:
                    pending.append({'scope': label, 'id': x['id'], 'date': x['date'], 'by': x['by'],
                                    'kind': x.get('kind') or x.get('reorganize') or 'note', 'text': x['text'][:600]})
        pending.sort(key=lambda r: (r['kind'] != 'rule', r['date']))
        return pending

    def lead_context(self, lead=None, slugs=None, leaf_max_bytes=LEAF_MAX_BYTES, conversation=None):
        """The pieces TEHarness forces into a lead's prompt: the owner rules of every scoped brief and its parents (deduplicated,
        verbatim), each scoped brief's entries with a content hash (so a turn can resend only changed briefs), and the
        lead's guardian duty. Scopes are the configured slugs plus the briefs the lead declared."""
        value = self.snapshot()
        scope_key = self._scope_key(lead, conversation) if lead else None
        declared = (self._declared().get(scope_key) or {}).get('slugs') or [] if scope_key else []
        wanted = list(dict.fromkeys([*(slugs or []), *declared]))
        scopes = [x for x in wanted if x in value['projects']]
        shared_pending = self._pending_for_reviewer(value, lead) if lead else []
        packets = [self.scope_packet(x, reviewer=lead, leaf_max_bytes=leaf_max_bytes, _value=value, _pending_all=shared_pending) for x in scopes] or \
                  [self.scope_packet(None, reviewer=lead, leaf_max_bytes=leaf_max_bytes, _value=value, _pending_all=shared_pending)]
        rules, seen = [], set()
        for packet in packets:
            for rule in packet['rules']:
                if (rule['scope'], rule['id']) not in seen:
                    seen.add((rule['scope'], rule['id']))
                    rules.append(rule)
        leaves = []
        for packet in packets:
            if packet['leaf']['slug']:
                text = render_leaf(packet['leaf'], packet['children'])
                leaves.append({'slug': packet['leaf']['slug'], 'path': packet['path'], 'text': text,
                               'sha256': hashlib.sha256(text.encode()).hexdigest(), 'splitNeeded': packet['leaf']['splitNeeded']})
        first = packets[0]
        record = next((r for r in self.lead_record(_value=value)['leads'] if r['lead'] == lead), None) if lead else None
        return {'revision': value['revision'], 'scopes': scopes, 'unknownScopes': [x for x in wanted if x not in value['projects']],
                'paths': [p['path'] for p in packets], 'rulesText': render_rules(rules, first['untypedGlobalEntries']),
                'rules': len(rules), 'leaves': leaves, 'guardianText': render_pending(first['pendingReview'], first['pendingReviewTotal']),
                'pendingReviewTotal': first['pendingReviewTotal'], 'record': record, 'treeError': first.get('treeError')}

    def scope_packet(self, slug=None, reviewer=None, leaf_max_bytes=LEAF_MAX_BYTES, pending_limit=20, _value=None, _pending_all=None):
        """What work scoped to `slug` must carry, built by TEHarness and put into the prompt (never left for an agent to fetch):
        every owner rule in force on the path global > ... > slug, verbatim and never cut for size; every CURRENT entry
        of the scoped brief (all of it up to leaf_max_bytes, else the newest, naming what was left out and asking for a
        split); the child briefs; and, for `reviewer`, the other leads' changes waiting for review."""
        value = _value if _value is not None else self.snapshot()
        if slug is not None:
            self._project(value, slug)
        if type(leaf_max_bytes) is not int or leaf_max_bytes < 1000:
            raise KnowledgeError('INVALID_ARGUMENT', 'leaf_max_bytes is an integer of at least 1000')
        chain = ancestry(value['parents'], slug) if slug else []
        docs, paths = value['documents'], value['project_paths']
        def rule_rows(label, path):
            return owner_rule_rows(docs, label, path)
        rules = rule_rows('global', 'rules/global.md')
        for name in chain:
            rules += rule_rows(name, paths[name])
        legacy_global = [x for x in docs['rules/global.md']['current'] if x.get('kind') != 'rule']
        leaf = {'slug': slug, 'entries': [], 'omitted': [], 'bytes': 0, 'splitNeeded': False}
        if slug:
            entries = [x for x in docs[paths[slug]]['current'] if x.get('kind') != 'rule' and x.get('status') != 'rejected']
            total = sum(len(x['text'].encode()) for x in entries)
            kept, size = [], 0
            for x in reversed(entries):
                cost = len(x['text'].encode())
                if size + cost > leaf_max_bytes and kept:
                    break
                kept.append(x)
                size += cost
            keep = {x['id'] for x in kept}
            leaf.update(entries=[{'id': x['id'], 'date': x['date'], 'kind': x.get('kind', 'note'), 'by': x.get('by'),
                                  'status': x.get('status'), 'text': x['text']} for x in entries if x['id'] in keep],
                        omitted=[x['id'] for x in entries if x['id'] not in keep], bytes=total, splitNeeded=total > leaf_max_bytes)
        children = [{'slug': c, 'summary': value['projects'][c]['summary']}
                    for c in sorted(c for c, above in value['parents'].items() if above == slug)] if slug else []
        pending = _pending_all if _pending_all is not None else self._pending_for_reviewer(value, reviewer)
        packet = {'revision': value['revision'], 'path': ['global'] + chain, 'rules': rules, 'leaf': leaf, 'children': children,
                  'pendingReview': pending[:pending_limit], 'pendingReviewTotal': len(pending),
                  'untypedGlobalEntries': len(legacy_global), 'treeError': value.get('treeError')}
        packet['text'] = render_scope_packet(packet)
        packet['bytes'] = len(packet['text'].encode())
        return packet

    def _transact(self, attempt, retry_note='Retrying the same update is safe: one that already landed is reported as alreadyApplied'):
        """Catch up with origin, build a commit with attempt(snapshot) and push it, rebuilding on top of origin when another
        machine pushed meanwhile. attempt returns (None, result) when nothing needs writing, else (commit, result)."""
        repo, timeout = self.config.repo, self.config.timeout
        with self.repo_lock(wait=self.config.lock_wait):
            if git(repo, 'status', '--porcelain', timeout=timeout) and not self._recover_interrupted_checkout():
                raise KnowledgeError('DIRTY_REPO', 'Update refuses uncommitted changes')
            if not self._origin:
                raise KnowledgeError('ORIGIN_MISSING', 'project_update requires origin')
            branch = git(repo,'symbolic-ref','--short','HEAD',timeout=timeout).decode().strip()
            try:
                # Start from origin's latest state: another machine may have pushed since this clone last synced.
                self._catch_up(branch)
            except KnowledgeError as error:
                if error.code in ('NON_FAST_FORWARD','DIRTY_REPO'):
                    raise
                raise KnowledgeError('PUSH_FAILED','Origin is unreachable; nothing was written. Retry when origin is reachable',
                                     stage='fetch', cause=error.code)
            for _ in range(4):
                commit, result = attempt(self._snapshot)
                if commit is None:
                    return result
                before = self._origin_revision
                try:
                    git(repo,'push','--porcelain','origin',f'{commit}:refs/heads/{branch}',timeout=timeout)
                    break
                except KnowledgeError as error:
                    pushed = error
                try:
                    self._catch_up(branch)
                except KnowledgeError as error:
                    code = 'PUSH_OUTCOME_UNKNOWN' if pushed.code=='GIT_TIMEOUT' else 'PUSH_FAILED'
                    raise KnowledgeError(code,'Push did not report success and origin could not be rechecked. '+retry_note,
                                         stagedRevision=commit,cause=error.code)
                if self._origin_contains(commit):
                    break
                if pushed.code == 'GIT_TIMEOUT':
                    raise KnowledgeError('PUSH_OUTCOME_UNKNOWN','Push timed out and origin does not show it yet. '+retry_note,stagedRevision=commit)
                if self._origin_revision == before:
                    # Origin did not move, so it refused this commit itself (hook, permissions, disk).
                    raise KnowledgeError('PUSH_FAILED','Origin refused the update; nothing was written',stagedRevision=commit)
                # Origin advanced while we pushed (another machine updated it): rebuild on top of it and push again.
            else:
                raise KnowledgeError('PUSH_FAILED','Origin kept advancing during the update; nothing was written. Retry',stagedRevision=commit)
            with self._state_lock:
                self._origin_revision = commit
            try:
                git(repo,'merge','--ff-only','--no-edit','--no-overwrite-ignore',commit,timeout=timeout)
                self._load()
                with self._state_lock:
                    self._origin_revision = commit
            except KnowledgeError:
                raise KnowledgeError('PUSHED_LOCAL_REFRESH_REQUIRED','Origin accepted the update; local refresh incomplete. Do not repeat update.',
                                     revision=commit)
            try:
                self._save_sync_state()
            except (KnowledgeError, OSError):
                pass
            return {**result, 'revision':commit}

    def _catch_up(self, branch):
        """Fetch origin and fast-forward the clone (call with repo_lock held). Local-ahead clones are left as they are."""
        repo, timeout = self.config.repo, self.config.timeout
        git(repo, 'fetch', 'origin', timeout=timeout)
        self._refresh_origin_revision()
        with self._state_lock:
            origin_revision = self._origin_revision
        if not origin_revision:
            raise KnowledgeError('ORIGIN_MISSING','Origin branch is unknown')
        head = git(repo,'rev-parse','HEAD',timeout=timeout).decode().strip()
        if head != origin_revision:
            if self._is_ancestor(head, origin_revision):
                if git(repo,'status','--porcelain',timeout=timeout):
                    raise KnowledgeError('DIRTY_REPO','Update refuses uncommitted changes')
                git(repo,'merge','--ff-only','--no-edit','--no-overwrite-ignore',origin_revision,timeout=timeout)
            elif not self._is_ancestor(origin_revision, head):
                raise KnowledgeError('NON_FAST_FORWARD','Local clone has diverged from origin; repair it before updating')
        with self._state_lock:
            current = self._snapshot['revision'] if self._snapshot else None
            self._sync.update(lastSync=now(), state='ok', error=None)
        if current != git(repo,'rev-parse','HEAD',timeout=timeout).decode().strip():
            self._load()

    def _is_ancestor(self, older, newer):
        try:
            git(self.config.repo,'merge-base','--is-ancestor',older,newer,timeout=self.config.timeout)
            return True
        except KnowledgeError as error:
            if error.code == 'GIT_TIMEOUT':
                raise
            return False

    def _origin_contains(self, commit):
        with self._state_lock:
            origin_revision = self._origin_revision
        return bool(origin_revision) and self._is_ancestor(commit, origin_revision)

    @staticmethod
    def _already_applied(document, op, text, decision_id):
        """(decision id or None,) when an identical update is already recorded, else None."""
        wanted = text.strip() if isinstance(text, str) else None
        if op == 'add':
            match = next((x for x in document['current'] if 'supersedes' not in x and x['text'].strip()==wanted), None)
            return (match['id'],) if match else None
        if op == 'supersede':
            old = next((x for x in document['history'] if x.get('id')==decision_id and x.get('supersededAt')), None)
            if old and old.get('replacement'):
                match = next((x for x in document['current'] if x['id']==old['replacement']
                              and x.get('supersedes')==decision_id and x['text'].strip()==wanted), None)
                return (match['id'],) if match else None
            return None
        if op == 'retire':
            old = next((x for x in document['history'] if x.get('id')==decision_id and x.get('supersededAt')), None)
            # A moved entry was not retired: it lives on in its destination brief, so the caller is told where (movedTo).
            return (None,) if old and not old.get('replacement') and not old.get('movedTo') and not any(x['id']==decision_id for x in document['current']) else None
        if op == 'set_state':
            states = [x for x in document['current'] if x.get('kind') == 'state']
            if len(states) == 1 and states[0]['text'].strip() == wanted:
                return (states[0]['id'],)
            return None
        match = next((x for x in document['history'] if x.get('kind')=='checkpoint' and x['text'].strip()==wanted), None)
        return (None,) if match else None

    def _check_conflict(self, expected, value, path, ancestry_only=False, appending=False):
        """Conflict only when the target document changed since the caller's read; updates elsewhere are fine.
        With appending (an add, which replaces nothing) a changed document is no conflict either: the entries added
        since the caller's read are returned (newest ten) for the result to name. Otherwise returns None."""
        if expected == value['revision']:
            return None
        repo, timeout = self.config.repo, self.config.timeout
        if not self._is_ancestor(expected, value['revision']):
            raise KnowledgeError('REVISION_CONFLICT','expectedRevision is not in this repository history; reread the brief and retry with "revision"',
                                 revision=value['revision'], path=path)
        if ancestry_only:
            return None
        if not git(repo,'diff','--name-only',expected,value['revision'],'--',path,timeout=timeout).strip():
            return None
        try:
            old = git(repo,'show',f'{expected}:{path}',timeout=timeout).decode('utf-8','strict')
            # A brief written before living documents becomes D1 when it is migrated (migrate_w4): what the caller read is D1.
            old_ids = {x['id'] for x in parse_document(old)['current']} if old.startswith(DOCUMENT_MAGIC) else {'D1'}
        except (KnowledgeError, UnicodeError):
            old_ids = None
        current = value['documents'][path]['current']
        newest_first = lambda rows: sorted(rows, key=lambda x: (x['date'], int(x['id'][1:])), reverse=True)
        if old_ids is None:
            # The revision read cannot be read here: what changed cannot be named, so even an add conflicts and the
            # writer rereads.
            raise KnowledgeError('REVISION_CONFLICT',f'{path} changed since expectedRevision, and that revision cannot be read to compare; '
                                 'reread the brief and retry with "revision"', revision=value['revision'], path=path)
        added = newest_first([x for x in current if x['id'] not in old_ids])
        current_ids = {x['id'] for x in current}
        replaced_by = {x['supersedes']: x['id'] for x in current if x.get('supersedes')}
        removed = [{'id': i, **({'replacedBy': replaced_by[i]} if i in replaced_by else {'retired': True})}
                   for i in sorted(old_ids - current_ids, key=lambda i: int(i[1:]))]
        changed = [{'id':x['id'],'date':x['date'],'text':x['text'][:600]} for x in added[:10]]
        if appending:
            return {'added': changed, 'addedTotal': len(added), 'removed': removed}
        raise KnowledgeError('REVISION_CONFLICT',f'{path} changed since expectedRevision. Read "changed" (entries added since your read, '
                             'newest first) and "removed", then retry with "revision"', revision=value['revision'], path=path,
                             changed=changed, changedTotal=len(added), removed=removed)

    def _authored(self, entry):
        """Attribute an entry to the launching lead; a lead's entry waits for another lead's review."""
        if self.actor:
            entry['status'], entry['by'] = 'unreviewed', self.actor
        else:
            entry.setdefault('status', 'reviewed')
        return entry

    def _stage_commit(self, value, path, scope, slug, op, text, decision_id, expected, bump=None, kind=None, verified=None,
                      replaced_by=None, reason=None, provenance=None, capture_verified=None, owner_approved=None):
        """Build the update commit on top of the clone's HEAD with Git plumbing: no clone, no worktree or index change."""
        stamp = now()
        # Fresh detached data: mutating a staged document never mutates cached reads.
        document = json.loads(json.dumps(self._full_document(value, path)))
        old = None
        if op in ('supersede','retire'):
            old = next((x for x in document['current'] if x['id']==decision_id),None)
            if old is None:
                moved_entry = next((x for x in document['history'] if x.get('id')==decision_id and x.get('movedTo') and ':' in str(x.get('movedTo'))), None)
                replaced_ref_entry = next((x for x in document['history'] if x.get('id')==decision_id and x.get('replacedByRef') and ':' in str(x.get('replacedByRef'))), None)
                moved = next((x for x in document['history'] if x.get('id')==decision_id and x.get('replacement')), None)
                nums = sorted(int(e['id'][1:]) for e in document['current'] if 'id' in e)
                details = {'currentIds': compact_ids([f'D{n}' for n in nums]) if nums else ''}
                if moved_entry:
                    dest_slug, _, dest_id = str(moved_entry['movedTo']).partition(':')
                    details['movedTo'] = moved_entry['movedTo']
                    details['nextCall'] = self._moved_next_call(value, dest_slug, dest_id)
                    raise KnowledgeError('DECISION_NOT_CURRENT', f'Decision was moved to {moved_entry["movedTo"]}', decisionId=decision_id, **details)
                if moved:
                    details['replacement'] = moved['replacement']
                    details['nextCall'] = {'tool': 'project_entry', 'arguments': {'slug': slug or 'global', 'decision_id': moved['replacement']}}
                elif replaced_ref_entry:
                    dest_slug, _, dest_id = str(replaced_ref_entry['replacedByRef']).partition(':')
                    details['replacedByRef'] = replaced_ref_entry['replacedByRef']
                    details['nextCall'] = {'tool': 'project_entry', 'arguments': {'slug': dest_slug, 'decision_id': dest_id}}
                    raise KnowledgeError('DECISION_NOT_CURRENT', f'Decision was retired in favor of {replaced_ref_entry["replacedByRef"]}', decisionId=decision_id, **details)
                raise KnowledgeError('DECISION_NOT_CURRENT','Decision is absent or already superseded'+
                                     (f'; it now lives in {moved["replacement"]}' if moved else ''), decisionId=decision_id, **details)
        identities = [int(x['id'][1:]) for group in document.values() for x in group if 'id' in x]
        new_id = 'D'+str(max(identities, default=0)+1) if op in ('add','supersede','set_state') else None
        version = None
        if op == 'set_state':
            knowledge_rules.require_state_size(text)
            versions = [tuple(int(n) for n in x['version'].split('.')) for group in document.values() for x in group
                        if x.get('kind') == 'state' and isinstance(x.get('version'), str) and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', x['version'])]
            previous = '.'.join(map(str, max(versions))) if versions else None
            version = bump_version(previous, bump if previous else 'major')
            # The state note replaces only the previous state note; every other entry stays CURRENT in full.
            stale = [x for x in document['current'] if x.get('kind') == 'state']
            position = min((i for i,x in enumerate(document['current']) if x.get('kind') == 'state'), default=0)
            entry = self._authored({'id':new_id,'date':stamp,'text':text.strip(),'kind':'state','version':version})
            if stale:
                entry['replaces'] = [x['id'] for x in stale]
            document['current'] = [x for x in document['current'] if x.get('kind') != 'state']
            document['current'].insert(position, entry)
            document['history'] += [{**x,'supersededAt':stamp,'replacement':new_id} for x in stale]
        else:
            if old is not None:
                document['current'].remove(old)
                document['history'].append({**old,'supersededAt':stamp,'replacement':new_id})
            if new_id:
                entry = self._authored({'id':new_id,'date':stamp,'text':text})
                effective = kind if kind is not None else (old.get('kind') if old is not None and old.get('kind') in ENTRY_KINDS else None)
                if effective == 'rule':
                    entry['kind'] = 'rule'
                    if verified is not None:
                        entry['quoteVerified'] = verified
                    if capture_verified is not None:
                        entry['captureVerified'] = capture_verified
                if provenance is not None:
                    entry['provenance'] = provenance
                if owner_approved is True:
                    entry['ownerApproved'] = True
                if old is not None:
                    entry['supersedes'] = decision_id
                document['current'].append(entry)
            if op == 'checkpoint':
                document['history'].append(self._authored({'date':stamp,'kind':'checkpoint','text':text}))
            if op == 'retire':
                if self.actor:
                    document['history'][-1]['retiredBy'] = self.actor
                if replaced_by is not None:
                    document['history'][-1]['replacedByRef'] = replaced_by
                if reason is not None:
                    document['history'][-1]['retiredReason'] = reason
        addition = render_document(document)
        record = {'slug':slug,'scope':scope,'op':op,'decisionId':new_id,'targetDecisionId':decision_id,'date':stamp,'baseRevision':expected,
                  **({'by':self.actor} if self.actor else {}),
                  **({'replacedByRef':replaced_by} if replaced_by is not None else {}),
                  **({'retiredReason':reason} if reason is not None else {}),
                  'appendSha256':hashlib.sha256(addition.encode()).hexdigest(),'appendBytes':len(addition.encode())}
        commit = self._commit_files(value, {path:document}, {}, record, f'knowledge: {op} {slug or "global"}')
        return commit, stamp, new_id, version

    def _commit_files(self, value, documents, files, record, message):
        """Commit changed living documents (path -> document), other changed files (path -> text) and one audit record."""
        repo, timeout = self.config.repo, self.config.timeout
        tree = {}
        for line in git(repo,'ls-tree','-rz',value['revision'],timeout=timeout).split(b'\0'):
            if line:
                info, name = line.split(b'\t',1)
                tree[name.decode('utf-8','strict')] = info.decode().split()
        rows = []
        oid_len = len(next(iter(tree.values()))[2]) if tree else 40
        # First update converts every non-canonical living document (W4 migration or recovered byte length)
        # in the same transaction; already-canonical documents not in `documents` are guaranteed unchanged.
        docs_to_check = dict(documents)
        for name in value.get('needsRewrite', ()):
            if name not in docs_to_check and name in value['documents']:
                docs_to_check[name] = self._full_document(value, name)
        changed = {**{name: render_document(document) for name, document in docs_to_check.items()}, **files}
        for document_path, rendered in changed.items():
            raw = rendered.encode('utf-8')
            existing_tree = tree.get(document_path)
            if existing_tree and _git_blob_oid(raw, oid_len) == existing_tree[2]:
                continue
            mode = existing_tree[0] if existing_tree else '100644'
            blob = git(repo,'hash-object','-w','--stdin',timeout=timeout,data=raw).decode().strip()
            rows.append(f'{mode} {blob}\t{document_path}')
        # Preserve W4's extraction/conservation manifest byte-for-byte; append provenance to the audit file.
        audit = tree.get('CHECKPOINTS.jsonl')
        if audit and (audit[0] not in ('100644','100755') or audit[1] != 'blob'):
            raise KnowledgeError('LAYOUT_INVALID', 'Checkpoint audit cannot be a symlink')
        existing = git(repo,'cat-file','blob',audit[2],timeout=timeout) if audit else b''
        if existing and not existing.endswith(b'\n'):
            existing += b'\n'
        record = json.dumps(record, sort_keys=True)+'\n'
        blob = git(repo,'hash-object','-w','--stdin',timeout=timeout,data=existing+record.encode()).decode().strip()
        rows.append(f'{audit[0] if audit else "100644"} {blob}\tCHECKPOINTS.jsonl')
        scratch = Path(tempfile.mkdtemp(prefix='knowledge-index-', dir=str(self._resolve_git_dir())))
        try:
            env = {'GIT_INDEX_FILE':str(scratch/'index'),'GIT_AUTHOR_NAME':self.config.author_name,'GIT_AUTHOR_EMAIL':self.config.author_email,
                   'GIT_COMMITTER_NAME':self.config.author_name,'GIT_COMMITTER_EMAIL':self.config.author_email}
            git(repo,'read-tree',value['revision'],timeout=timeout,env_extra=env)
            git(repo,'update-index','--index-info',timeout=timeout,env_extra=env,data=''.join(r+'\n' for r in rows).encode())
            tree_id = git(repo,'write-tree',timeout=timeout,env_extra=env).decode().strip()
            commit = git(repo,'commit-tree',tree_id,'-p',value['revision'],'-m',message,
                         timeout=timeout,env_extra=env).decode().strip()
        finally:
            import shutil
            shutil.rmtree(scratch, ignore_errors=True)
        return commit

    def knowledge_status(self, attempts=None):
        if attempts is None:
            attempts = self.config.attempt_history
        if type(attempts) is not int or attempts < 0:
            raise KnowledgeError('INVALID_ARGUMENT','attempts must be a nonnegative integer')
        self._follow_head()
        self.maybe_sync()
        if self._stale():
            # A status that says "may be outdated" while the sync that fixes it is already running is a false alarm.
            self._await_sync(self.config.read_wait)
        header = self.sync_header()
        with self._state_lock:
            return {'correctedLengthDocuments': (self._snapshot or {}).get('correctedLengthDocuments', 0), 'sync':header,'attempts':[dict(x) for x in self._attempts[-attempts:]] if attempts else [],'repoPath':str(self.config.repo),'origin':self._origin,
                    'revision':self._snapshot['revision'] if self._snapshot else None,
                    'ready':self._snapshot is not None,'syncPolicy':self.config.sync,
                    'syncTimeoutSeconds':self.config.timeout,'syncIntervalSeconds':self.config.interval,
                    'staleAfterSeconds':self.config.stale_after,'attemptHistorySize':self.config.attempt_history,
                    'interiorPolicy':self.config.interior,**self._sync}

    def _memory(self):
        store = getattr(self, '_memory_store', None)
        if store is None:
            gdir = self._resolve_git_dir() if getattr(self, 'config', None) and self.config.repo.exists() else None
            root = (gdir / 'knowledge-memory') if gdir is not None else memory_layer.memory_root_for_repo(self.config.repo, git)
            store = memory_layer.MemoryStore(root)
            self._memory_store = store
        return store

    def _memory_call(self, method, *args, **kwargs):
        try:
            return getattr(self._memory(), method)(*args, **kwargs)
        except memory_layer.MemoryError as error:
            raise KnowledgeError(error.code, str(error))

    def memory_capture(self, text, source, session, at=None, include_packet=None, action=None, limit_bytes=4096, scope=None, key=None):
        """Write the owner turn verbatim before any placement; optionally return its memory_packet in the same call."""
        if include_packet is not None and type(include_packet) is not bool:
            raise KnowledgeError('INVALID_ARGUMENT', 'include_packet must be boolean')
        if action is not None and (not isinstance(action, str) or not action.strip()):
            raise KnowledgeError('INVALID_ARGUMENT', 'action must be nonempty text when provided')
        want_packet = include_packet if include_packet is not None else (action is not None)
        if want_packet:
            self._memory_call('_packet_limit', limit_bytes)
            if scope is not None:
                self._memory_call('_context', scope, key, session, None, None)
            elif key not in (None, ''):
                raise KnowledgeError('R_LEDGER_KEY_INVALID', 'key requires scope (session, tree or thread)')
        captured = self._memory_call('capture', text, source=source, session=session, at=at)
        if want_packet:
            packet = self.memory_packet(action=action, message=text, scope=scope, key=key, session=session, limit_bytes=limit_bytes)
            return {**captured, 'packet': packet}
        return captured

    def memory_pending(self, limit=None, offset=0):
        """Pending owner turns, oldest first, as before 1.7. Without limit every pending turn is returned; limit and
        offset page through them in the same order. Nothing is discarded or hidden."""
        if (limit is not None and (type(limit) is not int or not 1 <= limit <= 1000)) or type(offset) is not int or offset < 0:
            raise KnowledgeError('INVALID_ARGUMENT', 'limit must be 1..1000 (or absent for all) and offset a nonnegative integer')
        rows = list(self._memory_call('list_pending'))
        page = rows[offset:] if limit is None else rows[offset:offset+limit]
        end = offset + len(page)
        return {'pending': page, 'total': len(rows), 'offset': offset, 'nextOffset': end if end < len(rows) else None,
                'order': 'oldest first'}

    def memory_owner_message(self, text, session, receipt=None, at=None, origin=None):
        """Capture one conversation message verbatim, once per receipt, with its producer-stated origin."""
        return self._memory_call('capture_owner_message', text, session=session, receipt=receipt, at=at, origin=origin)

    def memory_owner_correction(self, name, origin, reason, evidence):
        """Append-only correction of an indexed message's origin, with producer evidence."""
        return self._memory_call('correct_owner_message', name, origin=origin, reason=reason, evidence=evidence)

    def memory_owner_index(self):
        """Every indexed message with its effective origin (read-only)."""
        return {'messages': self._memory_call('owner_index')}

    def memory_owner_words(self, query, before=None):
        """Owner messages on the query's subject from every conversation, newest first, with supersession."""
        if not memory_layer.OWNER_WORD_HOLDS:
            # 1.9.8: no caller receives a hold from old owner words.
            return {'available': False, 'reason': memory_layer.OWNER_WORDS_RETIRED, 'hold': False, 'holds': [],
                    'notice': None, 'messages': [], 'unverified': [], 'truncated': False}
        return self._memory_call('owner_words', query, before=before)

    def memory_propose(self, actor, scope, capture, key=None, parent_id=None, supersedes=None, why=None):
        """Agent placement only. Words are the capture's words. Status stays proposed."""
        return self._memory_call('propose', actor=actor, scope=scope, capture=capture, key=key,
                                 parent_id=parent_id, supersedes=supersedes, why=why)

    def memory_file(self, capture, scope, key=None, parent_id=None, supersedes=None):
        """Owner files a capture. The stored words are the captured words."""
        return self._memory_call('file_owner', capture=capture, scope=scope, key=key,
                                 parent_id=parent_id, supersedes=supersedes)

    def memory_accept(self, id):
        return self._memory_call('accept', id)

    def memory_decline(self, id, reason):
        return self._memory_call('decline', id, reason)

    def memory_link(self, id, actor, contracts=None, checks=None, acceptance=None, corrections=None):
        return self._memory_call('link', id, actor=actor, contracts=contracts, checks=checks,
                                 acceptance=acceptance, corrections=corrections)

    def memory_read(self, id):
        return self._memory_call('read', id)

    def memory_verify(self):
        return self._memory_call('verify')

    def memory_packet(self, action=None, message=None, scope=None, key=None, session=None, tree=None,
                      thread=None, ids=None, limit_bytes=4096, before=None, decisions=False, free_credit_usd=None,
                      min_overlap=1, chain_bytes=None, contracts=None):
        """Bounded override chains for a planned action or a new owner message."""
        return self._memory_call('packet', action=action, message=message, scope=scope, key=key,
                                 session=session, tree=tree, thread=thread, ids=ids, limit_bytes=limit_bytes,
                                 before=before, decisions=decisions, free_credit_usd=free_credit_usd,
                                 min_overlap=min_overlap, chain_bytes=chain_bytes, contracts=contracts)


def schema(properties, required=()):
    return {'type':'object','additionalProperties':False,'properties':properties,'required':list(required)}

TEXT = {'type':'string','minLength':1}
ACTION_TYPES = ['storage-route','credential','publishing','payment','laptop','account-route']
TOOLS = [
    {'name':'knowledge_start','description':'Quick-start card for Knowledge; no repository read.', 'inputSchema':schema({})},
    {'name':'action_query','description':'Check a planned action sentence against active rules; returns applicable rules and hold=true on contradiction.', 'inputSchema':schema({'action':TEXT,'action_types':{'type':'array','items':{'type':'string','enum':ACTION_TYPES}}}, ['action'])},
    {'name':'entry_check','description':'Lint a proposed entry (readability, evidence path, active-rule consistency) without writing.', 'inputSchema':schema({'text':TEXT,'kind':{'type':'string','enum':['add','supersede','retire','checkpoint','set_state'],'default':'add'}}, ['text'])},
    {'name':'set_current','description':'Preview a <4000-byte state note replacement without writing.', 'inputSchema':schema({'text':TEXT}, ['text'])},
    {'name':'project_list','description':'List active projects (slug, summary, host locations, brief-tree links; detail=true adds stateNote preview).', 'inputSchema':schema({'detail':{'type':'boolean','default':False}})},
    {'name':'project_find','description':'Find active project briefs by query (weighted slug/summary/locations/brief match, plus stateNote metadata).', 'inputSchema':schema({'query':TEXT,'limit':{'type':'integer','minimum':1,'maximum':50,'default':8},'offset':{'type':'integer','minimum':0,'default':0}}, ['query'])},
    {'name':'project_search','description':'Search CURRENT entries across active briefs and global rules (order="newest" default or "relevance", optional slug/since). Pass include_entries=1..10 to inline full text of top matches in 1 call. Returns ownerRules, brief stateNotes, and beforeStateNote/newerOnSubject flags.', 'inputSchema':schema({'query':TEXT,'slug':TEXT,'limit':{'type':'integer','minimum':1,'maximum':50,'default':8},'offset':{'type':'integer','minimum':0,'default':0},'order':{'type':'string','enum':['newest','relevance'],'default':'newest'},'since':TEXT,'include_entries':{'type':'integer','minimum':0,'maximum':10,'default':0},'entries_max_bytes':{'type':'integer','minimum':500,'maximum':64000,'default':24000}},['query'])},
    {'name':'project_entry','description':'Read one CURRENT entry by decision_id (or slug="global") with paging, SHA256, standing vs stateNote, or replacement id if superseded.', 'inputSchema':schema({'slug':TEXT,'decision_id':TEXT,'offset':{'type':'integer','minimum':0,'default':0},'limit':{'type':'integer','minimum':1,'maximum':100000,'default':8000},'expectedRevision':TEXT},['slug','decision_id'])},
    {'name':'graveyard_search','description':'Deliberate recall across archived briefs only when past history or an old citation is explicitly needed (not current authority).', 'inputSchema':schema({'query':TEXT,'limit':{'type':'integer','minimum':1,'maximum':50,'default':8},'offset':{'type':'integer','minimum':0,'default':0}},['query'])},
    {'name':'graveyard_read','description':'Read an archived brief with paging and SHA256; does not reactivate work or confer current authority.', 'inputSchema':schema({'slug':TEXT,'offset':{'type':'integer','minimum':0,'default':0},'limit':{'type':'integer','minimum':1,'maximum':100000,'default':8000},'expectedRevision':TEXT},['slug'])},
    {'name':'project_brief','description':'Read a project brief. Prefer view="orient" or section="ORIENT" (defaults limit=64000 so full rules+state+newest entries return in 1 call; optional `also` for up to 4 extra slugs, optional `action` for action_query): returns stateNote, verbatim scoped rules + global rule digest, newest entries. Or pass section="CURRENT"|"STATE"|"RULES"|"TREE"|"INDEX" (default limit=16000); view="document" reads stored file (+ HISTORY with include_history).', 'inputSchema':schema({'slug':{'type':'string','pattern':'^'+SLUG+'$'},'offset':{'type':'integer','minimum':0,'default':0},'limit':{'type':'integer','minimum':1},'view':{'type':'string','enum':list(VIEWS)},'section':{'type':'string','enum':['ALL','ORIENT','RULES','CURRENT','STATE','TREE','INDEX','all','orient','rules','current','state','tree','index']},'also':{'type':'array','maxItems':4,'uniqueItems':True,'items':{'type':'string','pattern':'^'+SLUG+'$'}},'action':TEXT,'action_types':{'type':'array','items':{'type':'string','enum':ACTION_TYPES}},'include_history':{'type':'boolean','default':False}}, ['slug'])},
    {'name':'project_update','description':'Revision-checked brief write (dry_run=true previews): add, supersede, retire (decision_id; replaced_by, reason), set_state (<4000B; bump), checkpoint. Rules (kind="rule") need provenance (date + session/source) or a cited capture. Over 12.5k tokens: age_out. Inline lint; safe retries.', 'inputSchema':schema({'slug':{'type':'string','pattern':'^'+SLUG+'$'},'scope':{'type':'string','enum':['project','global'],'default':'project'},'op':{'type':'string','enum':['add','supersede','retire','checkpoint','set_state'],'default':'add'},'text':TEXT,'decision_id':{'type':'string','pattern':'^D[1-9][0-9]*$'},'kind':{'type':'string','enum':list(ENTRY_KINDS)},'bump':{'type':'string','enum':['major','minor','patch']},'checkpoint':TEXT,'replaced_by':{'type':'string','pattern':'^(?:global|'+SLUG+'):D[1-9][0-9]*$'},'reason':TEXT,'provenance':{'type':'object'},'owner_approved':{'type':'boolean'},'expectedRevision':{'type':'string','pattern':'^(?:[0-9a-f]{40}|[0-9a-f]{64})$'},'dry_run':{'type':'boolean','default':False}},['expectedRevision'])},
    {'name':'project_reorganize','description':'Atomic, reversible brief-tree reorganization (create, merge, split, move, archive, restore, link) with reason. age_out moves stale to graveyard <slug>-history. op="move" also moves kind="rule" between global and project briefs preserving rule kind and provenance.',
     'inputSchema':schema({'op':{'type':'string','enum':list(REORGANIZE_OPS)},'expectedRevision':{'type':'string','pattern':'^(?:[0-9a-f]{40}|[0-9a-f]{64})$'},
                           'reason':TEXT,'slug':{'type':'string','pattern':'^'+SLUG+'$'},'target':{'type':'string','pattern':'^'+SLUG+'$'},
                           'new_slug':{'type':'string','pattern':'^'+SLUG+'$'},'summary':{'type':'string','minLength':1,'maxLength':200},'text':TEXT,
                           'decision_ids':{'type':'array','items':{'type':'string','pattern':'^D[1-9][0-9]*$'},'minItems':1,'uniqueItems':True},
                           'parent':{'type':'string','pattern':'^(?:'+SLUG+')?$'}},
                          ['op','expectedRevision','reason'])},
    {'name':'scope_packet','description':'Read-only prompt packet for slug (omit for global): active owner rules along global > parents > slug, bounded CURRENT entries, child briefs, and pending guardian reviews.',
     'inputSchema':schema({'slug':{'type':'string','pattern':'^'+SLUG+'$'},'reviewer':{'type':'string','pattern':'^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'},
                           'leaf_max_bytes':{'type':'integer','minimum':1000}})},
    {'name':'knowledge_review','description':'Guardian review of another lead\'s unreviewed change (never self-review): approve or reject (restores superseded entries; rejected reorganizations name inverse undo).',
     'inputSchema':schema({'expectedRevision':{'type':'string','pattern':'^(?:[0-9a-f]{40}|[0-9a-f]{64})$'},'decision_id':{'type':'string','pattern':'^D[1-9][0-9]*$'},
                           'verdict':{'type':'string','enum':['approve','reject']},'reason':TEXT,'slug':{'type':'string','pattern':'^'+SLUG+'$'},
                           'scope':{'type':'string','enum':['project','global'],'default':'project'}},
                          ['expectedRevision','decision_id','verdict','reason'])},
    {'name':'knowledge_scope','description':'Declare up to 4 active brief slugs for prompt rule+entry injection from next turn (omit to read; [] clears).', 'inputSchema':schema({'slugs':{'type':'array','maxItems':4,'uniqueItems':True,
     'items':{'type':'string','pattern':'^'+SLUG+'$'}}})},
    {'name':'lead_record','description':'Read-only per-lead tally of written, approved, rejected, pending and flagged guardian status.', 'inputSchema':schema({})},
    {'name':'knowledge_status','description':'Sync freshness header, recent sync attempts, cached revisions and repository readiness.', 'inputSchema':schema({'attempts':{'type':'integer','minimum':0}})},
    {'name':'memory_capture','description':'Spool one owner turn verbatim before acting (unfiled turns stay pending). Pass include_packet=true (or `action`) to also return its memory_packet override chains in 1 call.', 'inputSchema':schema({'text':TEXT,'source':TEXT,'session':{'type':'string','pattern':'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'},'at':{'type':'string'},'include_packet':{'type':'boolean','default':False},'action':{'type':'string'},'limit_bytes':{'type':'integer','minimum':256,'maximum':64000},'scope':{'type':'string','enum':['global','session','tree','thread']},'key':{'type':'string'}}, ['text','source','session'])},
    {'name':'memory_pending','description':'List unfiled pending owner captures oldest first (optional limit/offset).', 'inputSchema':schema({'limit':{'type':'integer','minimum':1,'maximum':1000},'offset':{'type':'integer','minimum':0,'default':0}})},
    {'name':'memory_propose','description':'Propose placement (scope/key/parent_id/supersedes) for a named capture; verbatim words stay immutable.', 'inputSchema':schema({'actor':{'type':'string','pattern':'^[a-z][a-z0-9_-]{0,39}$'},'scope':{'type':'string','enum':['global','session','tree','thread']},'capture':TEXT,'key':{'type':'string'},'parent_id':{'type':'string'},'supersedes':{'type':'string'},'why':{'type':'string'}}, ['actor','scope','capture'])},
    {'name':'memory_file','description':'Owner-file a named capture into scope with status open; words stay as captured.', 'inputSchema':schema({'capture':TEXT,'scope':{'type':'string','enum':['global','session','tree','thread']},'key':{'type':'string'},'parent_id':{'type':'string'},'supersedes':{'type':'string'}}, ['capture','scope'])},
    {'name':'memory_accept','description':'Owner-accept a proposed ledger record.', 'inputSchema':schema({'id':{'type':'string','pattern':'^R(?:0\\d|[1-9]\\d{0,3})(?:\\.[1-9]\\d*)*$'}}, ['id'])},
    {'name':'memory_decline','description':'Owner-decline a proposed ledger record with reason (words remain on record).', 'inputSchema':schema({'id':{'type':'string'},'reason':TEXT}, ['id','reason'])},
    {'name':'memory_link','description':'Link a ledger record to Fleet contract ids, check results, acceptance or correction ids.', 'inputSchema':schema({'id':{'type':'string'},'actor':TEXT,'contracts':{'type':'array','items':{'type':'string'}},'checks':{'type':'array','items':{'type':'object','properties':{'id':{'type':'string'},'result':{'type':'string','enum':['passed','failed','not_run','unknown']}},'required':['id','result']}},'acceptance':{'type':'object'},'corrections':{'type':'array','items':{'type':'string'}}}, ['id','actor'])},
    {'name':'memory_read','description':'Read one ledger record with verbatim words, lineage, links and hash-chain events.', 'inputSchema':schema({'id':{'type':'string'}}, ['id'])},
    {'name':'memory_verify','description':'Verify ledger history hash-chain integrity and report any drift without rewriting.', 'inputSchema':schema({})},
    {'name':'memory_packet','description':'Bounded override-chain packet (ownerWords, chains, verifiedState, openItems) for an action or owner message; decisions=true re-ranks only when free_credit_usd > $1 floor.', 'inputSchema':schema({'action':{'type':'string'},'message':{'type':'string'},'scope':{'type':'string','enum':['global','session','tree','thread']},'key':{'type':'string'},'session':{'type':'string'},'tree':{'type':'array','items':{'type':'string'}},'thread':{'type':'string'},'ids':{'type':'array','items':{'type':'string'}},'contracts':{'type':'array','items':{'type':'string'}},'limit_bytes':{'type':'integer','minimum':256,'maximum':64000},'before':{'type':'string'},'decisions':{'type':'boolean'},'free_credit_usd':{'type':'number'},'min_overlap':{'type':'integer','minimum':1},'chain_bytes':{'type':'integer','minimum':0}}, [])},
]
MEMORY_READS = frozenset({'memory_pending','memory_read','memory_verify','memory_packet'})
MEMORY_WRITES = frozenset({'memory_capture','memory_propose','memory_file','memory_accept','memory_decline','memory_link'})
USABILITY_READS = frozenset({'knowledge_start','action_query','entry_check','set_current','scope_packet','lead_record',
                            'project_search','project_entry','graveyard_search','graveyard_read'})
BRIEF_WRITES = frozenset({'project_update','project_reorganize','knowledge_review','knowledge_scope'})
for tool in TOOLS:
    tool['annotations'] = {'readOnlyHint':tool['name'] not in BRIEF_WRITES and tool['name'] not in MEMORY_WRITES,
                           'destructiveHint':False,
                           'idempotentHint':tool['name'] not in BRIEF_WRITES and tool['name'] not in MEMORY_WRITES,
                           'openWorldHint':tool['name'] in BRIEF_WRITES or tool['name']=='memory_packet'}
# 1.9.8: the verbatim capture tools are retired from the advertised list. Their handlers
# stay callable, so a session that listed tools before the upgrade keeps working, and stored captures are untouched.
RETIRED_TOOLS = MEMORY_READS | MEMORY_WRITES
LISTED_TOOLS = [tool for tool in TOOLS if tool['name'] not in RETIRED_TOOLS]


def _spellings(name):
    """The snake_case and camelCase spellings of an argument name."""
    snake = re.sub(r'(?<=[a-z0-9])([A-Z])', lambda m: '_'+m.group(1).lower(), name)
    parts = [x for x in name.split('_') if x]
    camel = parts[0]+''.join(x[:1].upper()+x[1:] for x in parts[1:]) if parts else name
    return (snake, camel)


def call(knowledge, name, arguments):
    if getattr(getattr(knowledge, 'config', None), 'readOnlyKnowledge', False) and name in (BRIEF_WRITES | MEMORY_WRITES):
        raise KnowledgeError('READ_ONLY_KNOWLEDGE', f'{name} is refused: this Knowledge copy is read-only')
    tool = next((t for t in TOOLS if t['name']==name),None)
    if tool is None:
        raise KnowledgeError('UNKNOWN_TOOL','Unknown tool; the tools are '+', '.join(t['name'] for t in LISTED_TOOLS))
    shape = tool['inputSchema']
    if not isinstance(arguments,dict):
        raise KnowledgeError('INVALID_ARGUMENT','Tool arguments must be an object')
    properties = shape['properties']
    # Results name their fields in camelCase (decisionId) and arguments are mostly snake_case (decision_id), so
    # callers mix them up. Either spelling of a declared argument is accepted; nothing else is guessed.
    given = {}
    for key, value in arguments.items():
        target = key
        if key not in properties:
            target = next((x for x in _spellings(key) if x in properties and x not in arguments), key)
        given[target] = value
    unknown, missing = sorted(set(given)-properties.keys()), sorted(set(shape['required'])-given.keys())
    if unknown or missing:
        problems = ([f'unknown argument{"s" if len(unknown) > 1 else ""} '+', '.join(unknown)] if unknown else []) + \
                   ([f'missing required argument{"s" if len(missing) > 1 else ""} '+', '.join(missing)] if missing else [])
        raise KnowledgeError('INVALID_ARGUMENT', f'{name}: '+'; '.join(problems)+'. It takes: '+
                             ', '.join(x+(' (required)' if x in shape['required'] else '') for x in properties),
                             unknown=unknown, missing=missing, accepted=list(properties))
    return getattr(knowledge,name)(**given)


TEXT_VIEW_TOOLS = frozenset({'project_brief', 'project_entry', 'graveyard_read', 'scope_packet', 'knowledge_start'})


def serve(knowledge, source=sys.stdin, sink=sys.stdout):
    lock = threading.Lock()
    session_client_name = ''
    def send(value):
        with lock:
            sink.write(json.dumps(value,ensure_ascii=True,separators=(',',':'))+'\n')
            sink.flush()
    def tool_call(request):
        params = request.get('params',{})
        tool_name = params.get('name')
        raw_args = params.get('arguments',{})
        explicit_limit = isinstance(raw_args, dict) and raw_args.get('limit') is not None
        eff_orient_cap = resolve_orient_max_bytes(session_client_name)
        def result_body(result, failed=False):
            read = tool_name in ('project_brief','project_list','project_find','knowledge_status') or tool_name in MEMORY_READS or tool_name in USABILITY_READS
            if read and 'sync' not in result:
                # A tool that reads no brief still reports freshness: let it see a sync another process made (or start
                # the one that is due) instead of repeating this process's last own sync as if the copy were stale.
                refresh = getattr(knowledge, 'maybe_sync', None)
                if callable(refresh):
                    try:
                        refresh()
                    except Exception:
                        pass
                result = {'sync':knowledge.sync_header(), **result}
            sync_prefix = (result['sync']['text']+'\n\n') if isinstance(result.get('sync'), dict) and 'text' in result['sync'] else ''
            if failed:
                compact = {k: v for k, v in result.items() if k != 'sync'}
                rendered = sync_prefix + json.dumps(compact, ensure_ascii=False, separators=(',', ':'))
            elif tool_name in TEXT_VIEW_TOOLS and isinstance(result.get('text'), str):
                has_more = bool(result.get('hasMore'))
                offset_val = result.get('offset', 0)
                meta = {}
                for k in ('slug', 'slugs', 'revision', 'view', 'section', 'totalLength', 'hasMore'):
                    if k in result:
                        meta[k] = result[k]
                if offset_val or has_more:
                    for k in ('offset', 'returnedLength', 'nextOffset', 'nextCall'):
                        if k in result:
                            meta[k] = result[k]
                if result.get('navigationHint') and 'sectionOffsets' in result:
                    meta['sectionOffsets'] = result['sectionOffsets']
                for k in ('navigationHint', 'entry', 'standing', 'notice', 'currentMaxBytes', 'actionHold'):
                    if k in result:
                        meta[k] = result[k]
                if isinstance(result.get('actionCheck'), dict) and result['actionCheck'].get('resolution'):
                    meta['actionResolution'] = result['actionCheck']['resolution']
                head = (json.dumps(meta, ensure_ascii=False, separators=(',', ':')) + '\n\n') if meta else ''
                rendered = sync_prefix + head + result['text']
                if (not failed and tool_name == 'project_brief' and result.get('view') == 'orient'
                        and not explicit_limit and eff_orient_cap < ORIENT_DEFAULT_LIMIT
                        and len(rendered.encode('utf-8')) > eff_orient_cap):
                    for _ in range(3):
                        over = len(rendered.encode('utf-8')) - eff_orient_cap
                        if over <= 0:
                            break
                        cur_txt_bytes = len(result['text'].encode('utf-8'))
                        target_txt = max(1, cur_txt_bytes - over - (64 if not result.get('hasMore') else 16))
                        trimmed = slice_utf8_prefix(result['text'], 0, target_txt)
                        if len(trimmed) >= len(result['text']):
                            break
                        result['text'] = trimmed
                        end_pos = result.get('offset', 0) + len(trimmed)
                        result['returnedLength'] = len(trimmed)
                        result['nextOffset'] = end_pos
                        result['hasMore'] = True
                        next_args = {'slug': result['slug'], 'offset': end_pos, 'view': 'orient'}
                        if isinstance(result.get('slugs'), list) and len(result['slugs']) > 1:
                            next_args['also'] = result['slugs'][1:]
                        result['nextCall'] = {'tool': 'project_brief', 'arguments': next_args}
                        meta['hasMore'] = True
                        for k_m in ('offset', 'returnedLength', 'nextOffset', 'nextCall'):
                            if k_m in result:
                                meta[k_m] = result[k_m]
                        head = json.dumps(meta, ensure_ascii=False, separators=(',', ':')) + '\n\n'
                        rendered = sync_prefix + head + result['text']
            else:
                compact = {k: v for k, v in result.items() if k not in ('sync', 'scoring', 'howToRead')}
                if tool_name == 'project_find' and isinstance(compact.get('matches'), list):
                    compact['matches'] = [{k: v for k, v in m.items() if k not in ('reasons', 'summaryTruncated')} for m in compact['matches']]
                elif tool_name == 'project_search' and isinstance(compact.get('matches'), list):
                    compact['matches'] = [{k: v for k, v in m.items() if k not in ('textSha256', 'excerptOffset') and not (k == 'excerpt' and 'text' in m)} for m in compact['matches']]
                rendered = sync_prefix + json.dumps(compact, ensure_ascii=False, separators=(',', ':'))
            # A read can complete with a typed unavailable result. Preserve the error
            # payload and sync status so consumers never mistake it for an empty brief.
            # Keep failed mutations as MCP errors; post-tool observers also receive
            # completed unavailable reads on clients without failure hooks.
            return {'content':[{'type':'text','text':rendered}],'structuredContent':result,'isError':failed and not read}
        try:
            arguments = raw_args
            if (tool_name in TEXT_VIEW_TOOLS and isinstance(arguments, dict) and type(arguments.get('limit')) is int
                    and arguments['limit'] > RESPONSE_MAX_BYTES):
                arguments = {**arguments, 'limit': RESPONSE_MAX_BYTES}
            _SESSION_STATE.orient_max_bytes = eff_orient_cap
            try:
                result = call(knowledge, tool_name, arguments)
            finally:
                _SESSION_STATE.orient_max_bytes = None
            body = result_body(result)
        except KnowledgeError as error:
            body = result_body(error.result(), True)
        except Exception as error:
            import traceback
            # Name the kind and place of the fault, never its data, so a defect can be reported and found.
            frame = traceback.extract_tb(error.__traceback__)[-1] if error.__traceback__ else None
            where = f'{type(error).__name__} at {os.path.basename(frame.filename)}:{frame.lineno}' if frame else type(error).__name__
            try:
                print(f'knowledge: INTERNAL_ERROR in {request.get("params",{}).get("name")}: {where}', file=sys.stderr, flush=True)
            except Exception:
                pass
            body = result_body({'error':'INTERNAL_ERROR','message':'Operation failed; no automatic write retry','detail':where}, True)
        send({'jsonrpc':'2.0','id':request['id'],'result':body})
    executor = None
    try:
        initialized = False
        for line in source:
            try:
                request = json.loads(line)
            except (ValueError,UnicodeError):
                send({'jsonrpc':'2.0','id':None,'error':{'code':-32700,'message':'Parse error'}})
                continue
            if not isinstance(request,dict) or request.get('jsonrpc')!='2.0' or not isinstance(request.get('method'),str):
                send({'jsonrpc':'2.0','id':None,'error':{'code':-32600,'message':'Invalid Request'}})
                continue
            method = request['method']
            if 'id' not in request:
                continue
            response = {'jsonrpc':'2.0','id':request['id']}
            if not isinstance(request.get('params',{}),dict):
                response['error']={'code':-32602,'message':'params must be an object'}
                send(response)
                continue
            if method=='initialize':
                init_params = request.get('params',{})
                client_info = init_params.get('clientInfo')
                if isinstance(client_info, dict) and isinstance(client_info.get('name'), str):
                    session_client_name = client_info['name'].strip()
                proposed = init_params.get('protocolVersion')
                response['result']={'protocolVersion':proposed if proposed in PROTOCOLS else PROTOCOLS[0],
                                    'capabilities':{'tools':{'listChanged':False}},'serverInfo':{'name':'knowledge','version':VERSION},
                                    'instructions':'Locate briefs with project_find (or project_list), then orient in 1 call via project_brief(slug, view="orient", also=[...], action="...") — returns stateNote, verbatim scoped rules, newest entries, sectionOffsets, and optional actionCheck. Use section="CURRENT"|"STATE"|"RULES" for direct section reads, project_search + project_entry for granular facts (owner rules and stateNote govern over entries marked beforeStateNote/newerOnSubject), and entry_check + project_update (add or set_state) to record verified changes. Use graveyard_search/graveyard_read only for explicit historical recall.'}
                initialized = True
            elif method=='ping':
                response['result']={}
            elif not initialized:
                response['error']={'code':-32002,'message':'Initialize first'}
            elif method=='tools/list':
                response['result']={'tools':LISTED_TOOLS}
            elif method=='tools/call':
                if executor is None:
                    from concurrent.futures import ThreadPoolExecutor
                    executor = ThreadPoolExecutor()
                executor.submit(tool_call,request)
                continue
            else:
                response['error']={'code':-32601,'message':'Method not found'}
            send(response)
    finally:
        if executor is not None:
            executor.shutdown(wait=True)


def main():
    import argparse
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--owner-launch',action='store_true',help='explicit owner-scoped registration')
    parser.add_argument('--actor',help='the lead this server serves; its writes are attributed and reviewed by other leads')
    parser.add_argument('--actor-env',action='store_true',help='the lead is named by TEHARNESS_LEAD_NAME (TEHarness sets it for every lead)')
    args = parser.parse_args()
    try:
        if not args.owner_launch:
            raise KnowledgeError('OWNER_LAUNCH_REQUIRED','Register only in an explicit owner launch')
        config = Config.load(json.loads(Path(args.config).read_text(encoding='utf-8')))
        guard(config.interior)
        actor = args.actor
        if args.actor_env and actor is None:
            # A TEHarness lead launch: an unnamed lead still gets attributed writes that wait for review.
            actor = os.environ.get('TEHARNESS_LEAD_NAME') or os.environ.get('TESI_LEAD_NAME') or 'unidentified-lead'
        if actor is not None and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}', actor):
            raise KnowledgeError('CONFIG_INVALID','--actor must be a lead name')
        knowledge = Knowledge(config)
        knowledge.actor = actor
        conv_env = os.environ.get('TESI_CONVERSATION_ID') or None
        if conv_env and not any(c in conv_env for c in ('\0', '\r', '\n')) and len(conv_env) <= 128:
            knowledge.conversation = conv_env
        knowledge.scope_file = str(Path(args.config).resolve().parent / 'lead-scopes.json')
        serve(knowledge)
    except (KnowledgeError,OSError,ValueError) as error:
        print(getattr(error,'code','CONFIG_OR_REPO_INVALID')+': '+(str(error) if isinstance(error,KnowledgeError) else 'Cannot load configuration or repository'),file=sys.stderr)
        return 2
    return 0

if __name__=='__main__':
    sys.exit(main())

#!/usr/bin/env python3
"""Computer-written memory for Knowledge.

Ports the ToolsEnabled 1.0.50 owner-capture spool and the rules-ledger
history model (verbatim records, dotted refinements, supersedes /
supersededBy, per-record hash chain, scope tiers). Agents propose
placement only. Owner words are stored exactly as captured.

Storage changes from 1.0.50 are listed in reports/DESIGN.md. This module
does not interpret, summarize, or rewrite owner words.
"""
from __future__ import annotations

import time
try:
    import fcntl
except ImportError:
    fcntl = None
try:
    import msvcrt
except ImportError:
    msvcrt = None
import hashlib
import json
import os
import re
import subprocess
import unicodedata
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

SCHEMA_VERSION = 1
RECORD_VERSION = 1
PERSON = 'owner'
GENESIS_LABEL = 'owner-request-record-events:genesis'
SCOPES = ('global', 'session', 'tree', 'thread')
ACTIVE_STATUSES = frozenset({'open', 'in-progress', 'partial', 'blocked-external'})
STANDING_STATUSES = ACTIVE_STATUSES | {'proposed'}
HIDDEN_STATUSES = frozenset({'declined', 'removed'})
EVENT_KINDS = frozenset({
    'file', 'edit', 'remove', 'approve', 'decline', 'drift-observed',
    'complete', 'answer', 'record', 'supersede', 'resolve', 'recover', 'reset', 'handoff',
})
STATUS_VOCABULARY = {
    'proposed': 'Filed by an agent; waiting for you.',
    'open': 'Accepted, not started.',
    'in-progress': 'Actively being worked.',
    'partial': 'Substantially delivered with a stated shortfall.',
    'blocked-external': 'Cannot proceed without owner action.',
    'done': 'Delivered and independently verified.',
    'not-possible-as-asked': 'The literal request cannot be satisfied.',
    'superseded': 'Replaced by a later rule; kept for the record.',
    'declined': 'You declined it.',
    'removed': 'You deleted it; kept for the record.',
}
SAFE_KEY = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
REQUEST_ID_RE = re.compile(r'^(R)(0\d|[1-9]\d{0,3})(\.[1-9]\d*)*$')
AGENT_RE = re.compile(r'^[a-z][a-z0-9_-]{0,39}$')
CONTRACT_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$')
CHECK_RESULTS = frozenset({'passed', 'failed', 'not_run', 'unknown'})
ACCEPTANCE_STATUSES = frozenset({'accepted', 'rejected', 'pending'})
SPOOL_DIRECTORY_NAME = 'owner-capture-spool'
PENDING = 'pending'
RECONCILED = 'reconciled'
MAX_WHY_CHARS = 300
MAX_EVENT_BYTES = 8192
DEFAULT_PACKET_BYTES = 4096
MIN_PACKET_BYTES = 256
MAX_PACKET_BYTES = 64000
DECISIONS_URL = 'https://api.openai.com/v1/decisions'
DECISIONS_MODEL = 'gpt-6-luna'
DECISIONS_CRED_NAME = 'toolsenabled-openai-decisions-key'
# KNOWLEDGE_DECISIONS_CRED, else the merchant credential under the user's ~/.local/share/toolsenabled.
DECISIONS_CRED_PATH = Path(os.environ.get('KNOWLEDGE_DECISIONS_CRED')
                           or Path.home() / '.local' / 'share' / 'toolsenabled' / 'merchant-credentials' / 'openai-decisions-key.cred')
FREE_CREDIT_FLOOR_USD = 1.0
CALL_RESERVE_USD = 0.05
DECISIONS_CANDIDATE_CAP = 12
STOPWORDS = frozenset('a an the please work on in at my our to for of and i me you this it is be or as'.split())
KEY_RE = re.compile(r'sk-[A-Za-z0-9_-]{8,}')

# Newest owner words. Every owner message the TEHarness adapter receives is
# captured verbatim with this source before routing, and indexed so any lead,
# in any conversation, can read the newest owner words on a subject before it
# acts, whether or not the capture was ever filed.
OWNER_MESSAGE_SOURCE = 'teaa-owner-message'
OWNER_MESSAGE_INDEX = 'owner-messages.jsonl'
OWNER_WORDS_MAX = 8
# 1.9.8: verbatim handling is dropped. With this off, packets carry no owner
# words and never hold on them. The code and every stored capture stay; turning it on restores the 1.9.7 behaviour.
OWNER_WORD_HOLDS = False
OWNER_WORDS_RETIRED = 'owner-word checks were retired in Knowledge 1.9.8'
UNVERIFIED_SHOWN_MAX = 3
SPOOL_RECORD_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.json$')
UNTRUSTED_CAPTURE_SOURCE_RE = re.compile(
    r'\b(?:backfill(?:ed)?|forged|synthetic|synthesized|reconstructed|fabricated|agent-backfill|manual-backfill|agent-generated)\b',
    re.IGNORECASE,
)
# Origin of an indexed message, as its producer states it. Only 'owner' rows are
# owner words. A row its producer did not mark is 'unverified': it is shown with
# its time but is never owner words, never supersedes and is never superseded.
# 'automation' rows (restart notices, lane notes) are left out. Append-only
# correction rows in the index change a row's origin; nothing is deleted.
# A 'relay' row is an unmarked message that quotes an owner-origin record
# verbatim together with that record's capture time and conversation; it counts
# as that record (at the record's own time) and never as a newer owner message.
ORIGINS = ('owner', 'unverified', 'automation', 'relay')
# Subject rule (mechanical): subject words are keyword tokens of 3+ letters,
# not digits only and not common words, with a plural -s removed. Two owner
# messages are on the same subject when they share at least 3 subject words
# that are at least a quarter of the smaller message's subject words, or at
# least 2 that are at least half of them (short messages). A message that
# refers to the owner's last or previous message is on the same subject as
# the owner message received just before it, in any conversation. Sharing at
# least 2 subject words otherwise makes them possibly related.
SUBJECT_SAME_MIN_SHARED = 3
SUBJECT_SAME_MIN_RATIO = 0.25
SUBJECT_SHORT_MIN_SHARED = 2
SUBJECT_SHORT_MIN_RATIO = 0.5
SUBJECT_RELATED_MIN_SHARED = 2
# Long messages share many common words by chance (measured on the owner's
# messages 30-40: Jaccard up to 0.17, the same as a real correction pair), so
# word overlap alone may supersede only short messages. A longer message is
# superseded only by a newer owner message that refers to it explicitly (its
# time, or "my last message" when it is the owner message just before) and
# carries a correction marker or negation.
SHORT_MESSAGE_MAX_WORDS = 12
REFERS_PREVIOUS_RE = re.compile(
    r"\b(?:my|the|that) (?:last|previous|earlier|prior) (?:message|instruction|request|words|note)\b", re.IGNORECASE)
SUBJECT_STOPWORDS = STOPWORDS | frozenset((
    'all any also and are but can did does doing done not don dont from get got had has have her him his how '
    'into its just let lets like more most much must now off one only other out over said same say says see '
    'should since some such than that then them there these they thing things this those too very was way '
    'were what when where which while who why will with would yes yet your you about after again before '
    'being both each few here just next once own still them under until upon').split())
# A newer message reverses an older one on the same subject when it says so
# (a correction marker) or negates a subject word the two messages share.
REVERSAL_RE = re.compile(
    r"\b(?:correction|correcting|corrected|scratch that|disregard|ignore (?:that|my|the)|never ?mind|"
    r"changed my mind|on second thought|instead|reverse|reversed|undo|cancel (?:that|my)|no longer|"
    r"supersedes?|superseded|replaces?|overrides?|withdraws?|withdrawn|"
    r"not any ?more)\b",
    re.IGNORECASE)
NEGATION_PREFIX = r"\b(?:do not|don't|don’t|dont|never|not|no)\s+(?:[\w'’-]+\s+){0,2}?"
OWNER_WORDS_RULE = ('Subject words: keyword tokens of 3+ letters, not digits only or common words, plural -s removed. '
                    f'Same subject: at least {SUBJECT_SAME_MIN_SHARED} shared subject words that are at least '
                    f'{int(SUBJECT_SAME_MIN_RATIO * 100)}% of the smaller message, or at least '
                    f'{SUBJECT_SHORT_MIN_SHARED} that are at least {int(SUBJECT_SHORT_MIN_RATIO * 100)}%; or the newer '
                    'message refers to the owner\'s last or previous message and the older one is the owner message '
                    f'received just before it. Possibly related: at least {SUBJECT_RELATED_MIN_SHARED} shared. '
                    'Superseded: a newer owner message on the same subject carries a correction marker or negates a '
                    f'shared subject word, and either both messages have at most {SHORT_MESSAGE_MAX_WORDS} subject words or '
                    'the newer one refers to the older explicitly (its HH:MM:SS or HH:MMZ time, or "my last message" '
                    'when the older is the owner message just before it). Otherwise both are shown and the newer one is marked.')


class MemoryError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def fail(code, message):
    raise MemoryError(code, message)


def sha256_text(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


GENESIS_SHA256 = sha256_text(GENESIS_LABEL)


def js_stringify(value):
    """JSON.stringify for the scalars the chain canonicalizes."""
    if value is None:
        return 'null'
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    if isinstance(value, str):
        encoded = json.dumps(value, ensure_ascii=False)
        return encoded.replace('\u2028', '\\u2028').replace('\u2029', '\\u2029')
    fail('MEMORY_CANONICAL_UNSUPPORTED', 'The history canonical form only covers JSON scalars, arrays and objects.')


def canonical(value):
    """Sorted-key canonical JSON, the 1.0.50 chain formula."""
    if isinstance(value, list):
        return '[' + ','.join(canonical(item) for item in value) + ']'
    if isinstance(value, dict):
        parts = [js_stringify(key) + ':' + canonical(value[key]) for key in sorted(value)]
        return '{' + ','.join(parts) + '}'
    return js_stringify(value)


def chain_hash(previous, event):
    body = {key: value for key, value in event.items() if key != 'eventSha256'}
    return sha256_text(previous + '\n' + canonical(body))


def redact(text):
    return KEY_RE.sub('[KEY]', text)


def stamp_of(moment):
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    moment = moment.astimezone(timezone.utc)
    return moment.strftime('%Y-%m-%dT%H:%M:%S.') + f'{moment.microsecond // 1000:03d}Z'


def date_of(moment):
    return stamp_of(moment)[:10]


def parse_stamp(value):
    if not isinstance(value, str):
        return None
    text = value.replace('Z', '+00:00')
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def parse_request_id(value):
    if not isinstance(value, str):
        return None
    match = REQUEST_ID_RE.fullmatch(value)
    if not match:
        return None
    family, root_number = match.group(1), match.group(2)
    rest = value[len(family) + len(root_number):]
    segments = [] if not rest else [int(part) for part in rest[1:].split('.')]
    return {'id': value, 'family': family, 'root': family + root_number, 'rootNumber': int(root_number), 'segments': segments}


def parent_id_of(value):
    parsed = parse_request_id(value)
    if not parsed or not parsed['segments']:
        return None
    above = parsed['segments'][:-1]
    return parsed['root'] + ('.' + '.'.join(str(part) for part in above) if above else '')


_KEYWORD_TOKEN_RE = re.compile(r'[^\W_]+', flags=re.UNICODE)


def keyword_tokens(value):
    if not isinstance(value, str):
        return []
    folded = value.lower() if value.isascii() else unicodedata.normalize('NFKC', value).casefold()
    found = []
    for token in _KEYWORD_TOKEN_RE.findall(folded):
        if token in STOPWORDS or len(token) < 2:
            continue
        found.append(token)
    return found


def tokens_match(left, right):
    if left == right:
        return True
    if len(left) >= 3 and left.startswith(right) and left[len(right):] in ('s', 'es'):
        return True
    if len(right) >= 3 and right.startswith(left) and right[len(left):] in ('s', 'es'):
        return True
    return False


def subject_tokens(value):
    """Subject words of a text under OWNER_WORDS_RULE."""
    found = set()
    for token in keyword_tokens(value):
        if len(token) < 3 or token.isdigit() or token in SUBJECT_STOPWORDS:
            continue
        if len(token) > 4 and token.endswith('s') and not token.endswith('ss'):
            token = token[:-1]
        found.add(token)
    return found


def subject_relation(left, right):
    """('same' | 'related' | None, shared words) for two subject-word sets."""
    shared = left & right
    smaller = min(len(left), len(right))
    ratio = len(shared) / smaller if smaller else 0
    if len(shared) >= SUBJECT_SAME_MIN_SHARED and ratio >= SUBJECT_SAME_MIN_RATIO:
        return 'same', shared
    if len(shared) >= SUBJECT_SHORT_MIN_SHARED and ratio >= SUBJECT_SHORT_MIN_RATIO:
        return 'same', shared
    if len(shared) >= SUBJECT_RELATED_MIN_SHARED:
        return 'related', shared
    return None, shared


def reverses(newer_text, shared):
    """Whether the newer owner text reverses an older one sharing these subject words."""
    text = unicodedata.normalize('NFKC', newer_text or '')
    if REVERSAL_RE.search(text):
        return True
    folded = text.casefold()
    for word in shared:
        if re.search(NEGATION_PREFIX + re.escape(word), folded):
            return True
    return False


def cites_time(text, stamp):
    """The text names this capture time: HH:MM:SS, or HH:MM followed by Z, as owners write it."""
    if not isinstance(stamp, str) or len(stamp) < 19:
        return False
    hhmmss, hhmm = stamp[11:19], stamp[11:16]
    return bool(re.search(r'(?<![\d:])' + re.escape(hhmmss) + r'(?![\d])', text or '')
                or re.search(r'(?<![\d:])' + re.escape(hhmm) + r'Z', text or ''))


def _quoted_whole(words, text):
    """The exact words occur in text as a whole quote: not inside a longer word on either side."""
    start = text.find(words)
    while start >= 0:
        end = start + len(words)
        before = text[start - 1] if start > 0 else ' '
        after = text[end] if end < len(text) else ' '
        if not (before.isalnum() or before == '_') and not (after.isalnum() or after == '_'):
            return True
        start = text.find(words, start + 1)
    return False


def _flat(value):
    if not value:
        return ''
    folded = value.lower() if value.isascii() else unicodedata.normalize('NFKC', value).casefold()
    return ' '.join(folded.split())


def empty_links():
    return {'contracts': [], 'checks': [], 'acceptance': None, 'corrections': []}


def normalize_links(value):
    links = empty_links()
    if not isinstance(value, dict):
        return links
    contracts = value.get('contracts') or []
    if isinstance(contracts, list):
        links['contracts'] = [item for item in contracts if isinstance(item, str)]
    checks = value.get('checks') or []
    if isinstance(checks, list):
        clean = []
        for item in checks:
            if isinstance(item, dict) and isinstance(item.get('id'), str) and isinstance(item.get('result'), str):
                clean.append({'id': item['id'], 'result': item['result']})
        links['checks'] = clean
    acceptance = value.get('acceptance')
    if isinstance(acceptance, dict) and isinstance(acceptance.get('status'), str):
        links['acceptance'] = {
            'status': acceptance['status'],
            'at': acceptance.get('at') if isinstance(acceptance.get('at'), str) else None,
        }
    corrections = value.get('corrections') or []
    if isinstance(corrections, list):
        links['corrections'] = [item for item in corrections if isinstance(item, str)]
    return links


def core_of(entry):
    provenance = entry.get('provenance') if isinstance(entry.get('provenance'), dict) else {}
    scope = entry.get('scope') if entry.get('scope') in SCOPES else 'global'
    scope_key = entry.get('scopeKey') if isinstance(entry.get('scopeKey'), str) and entry.get('scopeKey') else None
    parent = entry.get('parentId') if isinstance(entry.get('parentId'), str) and entry.get('parentId') else parent_id_of(entry.get('id'))
    core = {
        'id': entry.get('id'),
        'parentId': parent,
        'scope': scope,
        'scopeKey': scope_key,
        'status': entry.get('status') if isinstance(entry.get('status'), str) else '',
        'verbatim': entry.get('verbatim') if isinstance(entry.get('verbatim'), str) else '',
        'filedBy': entry.get('filedBy') if isinstance(entry.get('filedBy'), str) and entry.get('filedBy') else None,
        'provenanceClass': provenance.get('class') if isinstance(provenance.get('class'), str) else None,
        'provenanceRecordedBy': provenance.get('recordedBy') if isinstance(provenance.get('recordedBy'), str) else None,
        'decisions': len(entry['decisions']) if isinstance(entry.get('decisions'), list) else 0,
        'removedAt': entry.get('removedAt') if isinstance(entry.get('removedAt'), str) else None,
        'links': normalize_links(entry.get('links')),
    }
    if isinstance(entry.get('supersedes'), str) and entry.get('supersedes'):
        core['supersedes'] = entry['supersedes']
    if isinstance(entry.get('supersededBy'), str) and entry.get('supersededBy'):
        core['supersededBy'] = entry['supersededBy']
    return core


def core_sha256(entry):
    return sha256_text(canonical(core_of(entry)))


def packet_bytes(value):
    return len(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8'))


class MemoryStore:
    """Filesystem spool plus rules ledger. The spool write returns only after fsync."""

    def __init__(self, root, clock=None, pid=None, key_loader=None, decisions_transport=None):
        self.root = Path(root)
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.pid = os.getpid() if pid is None else pid
        self.key_loader = key_loader or load_decisions_key
        self.decisions_transport = decisions_transport or post_decisions
        self.ledger_path = self.root / 'ledger.json'
        self.history_path = self.root / 'history' / 'record-events.jsonl'
        self._thread_lock_fd = None
        self._chain_cache = None
        self._verify_cache = None

    def capture(self, text, *, source, session, at=None, actor=PERSON):
        """Write one owner turn ahead of any ledger placement. Bytes are fsynced before return."""
        if not isinstance(text, str) or text.strip() == '':
            fail('OWNER_CAPTURE_SPOOL_EMPTY', 'Refusing to spool an empty capture; there are no words to protect.')
        if not isinstance(source, str) or source.strip() == '':
            fail('MEMORY_SOURCE_REQUIRED', 'A capture records the source of the owner turn.')
        if UNTRUSTED_CAPTURE_SOURCE_RE.search(source):
            fail('UNTRUSTED_CAPTURE_SOURCE', 'Refusing capture with untrusted backfill/synthetic source; captures must come from live owner ingress.')
        if not isinstance(session, str) or not SAFE_KEY.fullmatch(session):
            fail('MEMORY_SESSION_REQUIRED', 'A capture records the session id (letters, digits, . _ -).')
        moment = self._moment(at)
        directory = self._pending_dir()
        self._ensure_private_dir(directory)
        name = self._record_name(moment)
        record = {
            'version': RECORD_VERSION,
            'name': name,
            'spooledAt': stamp_of(moment),
            'spooledByPid': self.pid,
            'mode': 'ingress',
            'id': None,
            'text': text,
            'interpretation': None,
            'actor': actor,
            'source': source,
            'session': session,
            'threadId': session,
            'gates': [],
            'status': 'unclassified',
            'scope': 'session',
            'provenanceClass': 'owner-ingress',
            'proposal': None,
            'ledgerOutcome': 'pending',
        }
        self._atomic_json(directory / name, record)
        return self._capture_view(record)

    def list_pending(self):
        """Every valid capture still in pending/, oldest first, including unfiled notes. Never a discard."""
        directory = self._pending_dir()
        if not directory.exists() or self._has_symlink_component(directory):
            return []
        names = sorted(name for name in os.listdir(directory) if SPOOL_RECORD_NAME_RE.fullmatch(name))
        views = []
        for name in names:
            path = directory / name
            if path.is_symlink() or not path.is_file():
                continue
            try:
                record = self._read_json(path)
            except MemoryError:
                continue
            if 'name' in record and record['name'] != name:
                continue
            record['name'] = name
            if not self._validate_spool_record(record):
                continue
            views.append(self._capture_view(record))
        return views

    def capture_owner_message(self, text, *, session, receipt=None, at=None, origin=None):
        """Capture one owner message verbatim, once per receipt, and index it for owner_words.

        A replay of the same receipt (engine restart, recovery) returns the
        existing capture instead of making the replayed words look newer.
        """
        if receipt is not None and (not isinstance(receipt, str) or not SAFE_KEY.fullmatch(receipt)):
            fail('INVALID_ARGUMENT', 'receipt must be a receipt id (letters, digits, . _ -).')
        origin = 'unverified' if origin is None else origin
        if origin not in ('owner', 'unverified', 'automation'):
            fail('INVALID_ARGUMENT', 'origin must be one of owner, unverified, automation.')
        if receipt is not None:
            for row in self._owner_index():
                if row.get('receipt') == receipt:
                    record = self._owner_record(row.get('name'))
                    if record is not None:
                        view = self._capture_view(record)
                        view['existing'] = True
                        view['receipt'] = receipt
                        view['origin'] = row.get('origin') or 'unverified'
                        return view
        relay_of = self._relay_of(text) if origin == 'unverified' else None
        if relay_of is not None:
            origin = 'relay'
        source = OWNER_MESSAGE_SOURCE + (f' receipt={receipt}' if receipt else '')
        view = self.capture(text, source=source, session=session, at=at)
        row = {'name': view['name'], 'spooledAt': view['spooledAt'], 'session': session,
               'receipt': receipt, 'textSha256': sha256_text(text), 'origin': origin}
        if relay_of is not None:
            row['relayOf'] = relay_of['name']
            view['relayOf'] = relay_of['name']
        self._append_owner_index(row)
        view['existing'] = False
        view['receipt'] = receipt
        view['origin'] = origin
        return view

    def _relay_of(self, text):
        """The owner-origin record an unmarked message relays, or None.

        Counts only when the message holds the record's exact words, its exact
        capture time (to the second) and its conversation id, checked against the record.
        """
        for message in sorted(self._owner_messages(None), key=lambda item: item['seq'], reverse=True):
            words, stamp, session = message['text'], message['receivedAt'] or '', message['session'] or ''
            if len(words.strip()) < 12 or len(stamp) < 19 or not session:
                continue
            if _quoted_whole(words, text) and stamp[:19] in text and session in text:
                return message
        return None

    def correct_owner_message(self, name, *, origin, reason, evidence):
        """Append a correction that sets an indexed message's origin. The capture is never touched."""
        if origin not in ORIGINS:
            fail('INVALID_ARGUMENT', 'origin must be one of owner, unverified, automation.')
        if not isinstance(reason, str) or not reason.strip() or not isinstance(evidence, str) or not evidence.strip():
            fail('INVALID_ARGUMENT', 'A correction records its reason and the producer evidence.')
        if not any(row.get('name') == name for row in self._owner_index()):
            fail('INVALID_ARGUMENT', 'That capture is not in the owner-message index.')
        row = {'correction': name, 'origin': origin, 'reason': reason.strip(), 'evidence': evidence.strip(),
               'correctedAt': stamp_of(self.clock())}
        self._append_owner_index(row)
        return row

    def owner_index(self):
        """Every indexed message with its effective origin, oldest first (read-only)."""
        return [{key: message.get(key) for key in ('name', 'receivedAt', 'session', 'receipt', 'origin', 'relayOf',
                                                   'ledgerOutcome', 'text')}
                for message in sorted(self._owner_messages(None, origins=None), key=lambda item: item['seq'])]

    def _append_owner_index(self, row):
        index = self._owner_index_path()
        self._ensure_private_dir(index.parent)
        if self._has_symlink_component(index):
            fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'Symlinked owner-message index is refused.')
        line = (json.dumps(row, ensure_ascii=False, sort_keys=True) + '\n').encode('utf-8')
        fd = os.open(index, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, line)
            os.fsync(fd)
        finally:
            os.close(fd)

    def owner_words(self, query, *, before=None, limit=OWNER_WORDS_MAX):
        """Owner messages on the query's subject from every conversation, newest first.

        Filed or still pending. An older message that a newer owner message on
        the same subject reverses is marked superseded; one with a newer owner
        message on a possibly related subject is marked newer-exists. Nothing
        is hidden. hold is true when the query rests on superseded words and
        does not cite the newer message.
        """
        before_at = parse_stamp(before) if isinstance(before, str) else before
        everything = self._owner_messages(before_at, origins=None)
        messages = [message for message in everything if message['origin'] == 'owner']
        unverified_all = [message for message in everything if message['origin'] == 'unverified']
        query_text = query if isinstance(query, str) else ''
        query_words = subject_tokens(query_text)
        query_flat = _flat(query_text)
        for message in messages:
            message['_words'] = subject_tokens(message['text'])
        timeline = sorted(messages, key=lambda item: (item['receivedAt'], item['seq']))
        previous = {later['name']: earlier['name'] for earlier, later in zip(timeline, timeline[1:])}
        def relation(one, two, explicit_only=False):
            newer, older = (one, two) if (one['receivedAt'], one['seq']) > (two['receivedAt'], two['seq']) else (two, one)
            kind, shared = subject_relation(one['_words'], two['_words'])
            explicit = ((previous.get(newer['name']) == older['name'] and bool(REFERS_PREVIOUS_RE.search(newer['text'])))
                        or cites_time(newer['text'], older['receivedAt']))
            if explicit:
                kind = 'same'
            if explicit_only:
                return kind, shared, explicit
            return kind, shared
        def touches_query(message):
            flat = _flat(message['text'])
            if flat and len(flat) >= 12 and flat in query_flat:
                return True
            kind, _shared = subject_relation(query_words, message['_words'])
            return kind is not None
        seeds = [message for message in messages if touches_query(message)]
        chosen = {message['name']: message for message in seeds}
        for seed in seeds:
            for other in messages:
                if other['name'] in chosen:
                    continue
                kind, _shared = relation(seed, other)
                if kind is not None:
                    chosen[other['name']] = other
        ordered = sorted(chosen.values(), key=lambda item: (item['receivedAt'], item['seq']), reverse=True)
        rows = []
        for index, message in enumerate(ordered):
            superseded_by, newer = [], []
            shared_words = set()
            for later in ordered[:index]:
                kind, shared, explicit = relation(message, later, explicit_only=True)
                if kind is None:
                    continue
                short = max(len(message['_words']), len(later['_words'])) <= SHORT_MESSAGE_MAX_WORDS
                if kind == 'same' and (explicit or short) and reverses(later['text'], shared):
                    superseded_by.append(later['name'])
                    shared_words |= shared
                else:
                    newer.append(later['name'])
            status = 'superseded' if superseded_by else ('newer-exists' if newer else 'newest')
            rows.append({
                'name': message['name'], 'receivedAt': message['receivedAt'], 'session': message['session'],
                'receipt': message['receipt'], 'ledgerOutcome': message['ledgerOutcome'], 'status': status,
                'supersededBy': superseded_by, 'newerOnSubject': newer, 'sharedWords': sorted(shared_words),
                'queryMatch': message['name'] in {seed['name'] for seed in seeds}, 'text': message['text'],
            })
        by_name = {row['name']: row for row in rows}
        holds = []
        for row in rows:
            if row['status'] != 'superseded' or not row['queryMatch']:
                continue
            for name in row['supersededBy']:
                newer = by_name[name]
                if self._cites(query_text, query_words, newer, row):
                    continue
                # The query is itself an owner message received after the
                # correction: those are the newest words, not a stale action.
                restated = any(rows.index(other) < rows.index(newer) and len(_flat(other['text'])) >= 12
                               and _flat(other['text']) in query_flat for other in rows)
                if not restated:
                    holds.append({'superseded': row['name'], 'newer': name})
        truncated = len(rows) > limit
        rows = rows[:limit]
        unverified = []
        for message in sorted(unverified_all, key=lambda item: (item['receivedAt'], item['seq']), reverse=True):
            if len(unverified) >= UNVERIFIED_SHOWN_MAX:
                break
            if touches_query(dict(message, _words=subject_tokens(message['text']))):
                unverified.append({key: message[key] for key in ('name', 'receivedAt', 'session', 'receipt', 'text')})
        return {'rule': OWNER_WORDS_RULE, 'hold': bool(holds), 'holds': holds,
                'notice': self._owner_notice(rows, holds, unverified), 'messages': rows, 'unverified': unverified,
                'truncated': truncated}

    def _cites(self, query_text, query_words, newer, older):
        """The query cites the newer message: its time, its exact words, or 2+ of its own subject words."""
        stamp = newer['receivedAt'] or ''
        if len(stamp) >= 16 and (stamp[11:16] in query_text):
            return True
        flat = _flat(newer['text'])
        if flat and flat in _flat(query_text):
            return True
        own = subject_tokens(newer['text']) - subject_tokens(older['text'])
        return len(query_words & own) >= 2

    def _owner_notice(self, rows, holds, unverified=()):
        if not rows and not unverified:
            return None
        parts = ['Owner words on this subject, newest first, from every conversation. The newest owner words govern.']
        if not rows:
            parts.append('No owner message on this subject is indexed.')
        times = {row['name']: row['receivedAt'] for row in rows}
        for row in rows:
            where = f"[{row['receivedAt']}, conversation {row['session']}, {row['ledgerOutcome']}]"
            if row['status'] == 'newest':
                label = 'NEWEST on its subject'
            elif row['status'] == 'superseded':
                later = ', '.join(times.get(name, name) for name in row['supersededBy'])
                label = (f'SUPERSEDED by the owner message of {later}, which reverses it; not current. '
                         'Parts the newer message leaves standing still stand')
            else:
                later = ', '.join(times.get(name, name) for name in row['newerOnSubject'])
                label = (f'A NEWER owner message on a possibly related subject exists ({later}); '
                         'read both, the newer governs where they differ')
            parts.append(f'{where} {label}: {json.dumps(row["text"], ensure_ascii=False)}')
        for row in unverified:
            parts.append(f"[{row['receivedAt']}, conversation {row['session']}] UNVERIFIED ORIGIN: its producer did not "
                         f"mark it as the owner's; it is not owner words and supersedes nothing: {json.dumps(row['text'], ensure_ascii=False)}")
        if holds:
            parts.append('STOP: this rests on owner words that a newer owner message reverses. Do not answer, submit, '
                         'amend or cancel a contract, or stop or start anything on the superseded words. Act on the '
                         'newest owner words, or ask the owner.')
        return ' '.join(parts)

    def _owner_index_path(self):
        return self.ledger_path.parent / SPOOL_DIRECTORY_NAME / OWNER_MESSAGE_INDEX

    def _owner_index_rows(self):
        path = self._owner_index_path()
        if not path.exists() or self._has_symlink_component(path):
            return []
        rows = []
        for line in path.read_text(encoding='utf-8').splitlines():
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(row, dict):
                rows.append(row)
        return rows

    def _owner_index(self):
        return [row for row in self._owner_index_rows() if isinstance(row.get('name'), str)]

    def _validate_spool_record(self, record, *, require_owner_ingress_source=False, index_row=None):
        """Enforce strict capture schema, provenance, and digest binding on owner-capture spool records."""
        if not isinstance(record, dict):
            return False
        if record.get('version') != RECORD_VERSION:
            return False
        if record.get('actor') != PERSON or record.get('mode') != 'ingress':
            return False
        if record.get('provenanceClass') != 'owner-ingress':
            return False
        text = record.get('text')
        if not isinstance(text, str) or text.strip() == '':
            return False
        pid = record.get('spooledByPid')
        if type(pid) is not int or pid <= 0:
            return False
        if parse_stamp(record.get('spooledAt')) is None:
            return False
        session = record.get('session')
        if not isinstance(session, str) or not SAFE_KEY.fullmatch(session):
            return False
        source = record.get('source')
        if not isinstance(source, str) or source.strip() == '':
            return False
        if UNTRUSTED_CAPTURE_SOURCE_RE.search(source):
            return False
        if require_owner_ingress_source:
            if not (source == OWNER_MESSAGE_SOURCE or source.startswith(OWNER_MESSAGE_SOURCE + ' ')):
                return False
        if index_row is not None:
            expected_sha = index_row.get('textSha256')
            if not isinstance(expected_sha, str) or sha256_text(text) != expected_sha:
                return False
            if record.get('session') != index_row.get('session'):
                return False
            if record.get('spooledAt') != index_row.get('spooledAt'):
                return False
            if record.get('name') != index_row.get('name'):
                return False
        return True

    def _owner_record(self, name):
        if not isinstance(name, str) or not SPOOL_RECORD_NAME_RE.fullmatch(name):
            return None
        for directory in (self._pending_dir(), self._reconciled_dir()):
            if self._has_symlink_component(directory):
                continue
            path = directory / name
            if path.is_symlink() or not path.is_file():
                continue
            try:
                record = self._read_json(path)
            except MemoryError:
                return None
            if 'name' in record and record['name'] != name:
                return None
            record['name'] = name
            return record if isinstance(record.get('text'), str) else None
        return None

    def _owner_messages(self, before_at=None, origins=('owner',)):
        """Indexed messages with their effective origin; one per receipt (earliest), or per conversation and identical words."""
        corrected = {}
        for row in self._owner_index_rows():
            if isinstance(row.get('correction'), str) and row.get('origin') in ORIGINS:
                corrected[row['correction']] = row['origin']
        seen = {}
        for seq, row in enumerate(self._owner_index()):
            record = self._owner_record(row['name'])
            if record is None:
                continue
            if not self._validate_spool_record(record, require_owner_ingress_source=True, index_row=row):
                continue
            spooled = parse_stamp(record.get('spooledAt'))
            if before_at is not None and spooled is not None and spooled > before_at:
                continue
            receipt = row.get('receipt')
            key = ('receipt', receipt) if receipt else ('text', record.get('session'), sha256_text(record['text']))
            message = {'name': record['name'], 'text': record['text'], 'receivedAt': record.get('spooledAt') or '',
                       'session': record.get('session'), 'receipt': receipt,
                       'ledgerOutcome': record.get('ledgerOutcome'), 'seq': seq,
                       'origin': corrected.get(record['name'], row.get('origin') or 'unverified'),
                       'relayOf': row.get('relayOf')}
            if key not in seen:
                seen[key] = message
        return [message for message in seen.values() if origins is None or message['origin'] in origins]

    def mark_unfiled(self, name, reason, actor=None, at=None):
        """A turn ended with nothing filed. The capture stays pending and listable."""
        if not isinstance(reason, str) or reason.strip() == '':
            fail('OWNER_CAPTURE_SPOOL_UNFILED_REASON_REQUIRED', 'Recording that a turn filed nothing requires a reason.')
        path = self._pending_path(name)
        record = self._read_json(path)
        record['ledgerOutcome'] = 'unfiled'
        record['unfiledAt'] = stamp_of(self._moment(at))
        record['unfiledBy'] = actor
        record['unfiledReason'] = reason.strip()
        self._atomic_json(path, record)
        return self._capture_view(record)

    def discard(self, *_args, **_kwargs):
        """Unfiled owner turns are never discarded. There is no removal path."""
        fail('MEMORY_NEVER_DISCARD', 'Unfiled owner turns stay pending and listable. Nothing is discarded.')

    def propose(self, *, actor, scope, capture, key=None, parent_id=None, supersedes=None, why=None, words=None):
        """An agent names placement. The words are copied from the capture. Status is proposed."""
        if words is not None:
            fail('MEMORY_AGENT_CANNOT_WRITE_WORDS', 'Agents propose placement only. Owner words are not rewritten and are not supplied by the agent.')
        if not isinstance(actor, str) or not AGENT_RE.fullmatch(actor) or actor == PERSON:
            fail('R_LEDGER_PROPOSAL_ACTOR_INVALID', 'The proposing agent must be named.')
        self._assert_scope(scope)
        layer_key = self._assert_key(scope, key)
        reason = self._normalize_why(why)
        pending = self._pending_record(capture)
        text = pending['text']
        filed = self._file_record(
            text=text, actor=actor, scope=scope, layer_key=layer_key, status='proposed',
            parent_id=parent_id, supersedes=supersedes, source=pending.get('source'), why=reason,
            provenance_class='agent-proposal', capture_name=pending['name'],
        )
        self._mark_reconciled(pending, filed['id'])
        return filed

    def file_owner(self, *, capture, scope, key=None, parent_id=None, supersedes=None, words=None):
        """The owner files a capture. Words come from the capture. Status is open."""
        if words is not None:
            fail('MEMORY_WORDS_IMMUTABLE', 'Owner words are taken from the capture. A second copy of the words is refused.')
        self._assert_scope(scope)
        layer_key = self._assert_key(scope, key)
        pending = self._pending_record(capture)
        text = pending['text']
        filed = self._file_record(
            text=text, actor=PERSON, scope=scope, layer_key=layer_key, status='open',
            parent_id=parent_id, supersedes=supersedes, source=pending.get('source'), why=None,
            provenance_class='owner-stated', capture_name=pending['name'],
        )
        self._mark_reconciled(pending, filed['id'])
        return filed

    def accept(self, record_id):
        """The owner accepts a proposal. Placement stands. Words are untouched."""
        return self._decide(record_id, 'open', 'approve')

    def decline(self, record_id, reason):
        """The owner declines a proposal. The words stay on the record."""
        if not isinstance(reason, str) or reason.strip() == '':
            fail('R_LEDGER_REASON_INVALID', 'Declining a proposal requires a reason.')
        return self._decide(record_id, 'declined', 'decline', reason=reason.strip())

    def link(self, record_id, *, actor, contracts=None, checks=None, acceptance=None, corrections=None, words=None):
        """Attach Fleet contracts, check results, acceptance, or correction records. Words stay."""
        if words is not None:
            fail('MEMORY_WORDS_IMMUTABLE', 'Links do not rewrite owner words.')
        if actor != PERSON and (not isinstance(actor, str) or not AGENT_RE.fullmatch(actor)):
            fail('MEMORY_ACTOR_INVALID', 'Links name the owner or the agent that recorded a verified result.')
        parsed = parse_request_id(record_id)
        if not parsed:
            fail('R_LEDGER_ID_INVALID', 'ids look like R12, or a refinement like R12.1.')
        extra_contracts = self._clean_contracts(contracts)
        extra_checks = self._clean_checks(checks)
        extra_acceptance = self._clean_acceptance(acceptance)
        extra_corrections = self._clean_corrections(corrections)
        if not extra_contracts and not extra_checks and extra_acceptance is None and not extra_corrections:
            fail('MEMORY_LINK_EMPTY', 'A link names a contract, a check result, acceptance, or a correction record.')

        def mutate(document, at, chain):
            del chain
            index, entry = self._locate(document, record_id)
            if entry.get('verbatim') is None:
                entry['verbatim'] = ''
            links = normalize_links(entry.get('links'))
            for contract_id in extra_contracts:
                if contract_id not in links['contracts']:
                    links['contracts'].append(contract_id)
            known_checks = {(item['id'], item['result']) for item in links['checks']}
            for item in extra_checks:
                if (item['id'], item['result']) not in known_checks:
                    links['checks'].append(item)
            if extra_acceptance is not None:
                links['acceptance'] = extra_acceptance
            present = set(row['id'] for row in document['requests'])
            for correction_id in extra_corrections:
                if correction_id == record_id:
                    fail('MEMORY_LINK_SELF', 'A record is not its own correction.')
                if correction_id not in present:
                    fail('MEMORY_CORRECTION_UNKNOWN', f'{correction_id} is not a record, so it cannot be linked as a correction.')
                if correction_id not in links['corrections']:
                    links['corrections'].append(correction_id)
            history_row = {'kind': 'edit', 'at': at, 'actor': actor, 'operation': 'link', 'seq': 0, 'eventSha256': ''}
            updated = dict(entry)
            updated['links'] = links
            updated['history'] = list(entry.get('history') or []) + [history_row]
            requests = list(document['requests'])
            requests[index] = updated
            return {'requests': requests, 'events': [{'kind': 'edit', 'actor': actor, 'record': updated, 'historyRow': history_row}]}

        result = self._transact(mutate)
        record = result['record']
        return {'id': record['id'], 'links': normalize_links(record.get('links')), 'revision': result['revision'], 'verbatim': record['verbatim']}

    def read(self, record_id):
        parsed = parse_request_id(record_id)
        if not parsed:
            fail('R_LEDGER_ID_INVALID', 'ids look like R12, or a refinement like R12.1.')
        document = self._read_ledger()
        entry = next((row for row in document['requests'] if row.get('id') == record_id), None)
        if entry is None:
            fail('R_LEDGER_ENTRY_UNKNOWN', f'{record_id} is not in the ledger.')
        return self._public_record(entry)

    def verify(self):
        """Walk the hash chain. A broken line and a drifted record are answers, not exceptions."""
        ledger_raw = self.ledger_path.read_bytes() if self.ledger_path.exists() else None
        chain_raw = self.history_path.read_bytes() if self.history_path.exists() else None
        cache_key = (
            hashlib.sha256(ledger_raw).hexdigest() if ledger_raw is not None else None,
            hashlib.sha256(chain_raw).hexdigest() if chain_raw is not None else None,
        )
        if self._verify_cache is not None and self._verify_cache[0] == cache_key:
            return json.loads(self._verify_cache[1])
        chain = self._read_chain()
        if chain['broken']:
            broken_report = {
                'ok': False, 'events': len(chain['events']), 'head': chain['head'],
                'drift': [], 'missing': [], 'unchained': [],
                'broken': chain['broken'],
                'code': 'R_LEDGER_CHAIN_BROKEN',
                'message': f"The history breaks at line {chain['broken']['line']}; it was edited in place.",
            }
            self._verify_cache = (cache_key, json.dumps(broken_report))
            return broken_report
        latest = {}
        for event in chain['events']:
            if event.get('kind') != 'drift-observed':
                latest[event['requestId']] = event
        document = self._read_ledger()
        drift, missing, unchained, present = [], [], [], set()
        for entry in document['requests']:
            if not isinstance(entry, dict) or not parse_request_id(entry.get('id')):
                continue
            present.add(entry['id'])
            last = latest.get(entry['id'])
            history = entry.get('history') if isinstance(entry.get('history'), list) else []
            carries = any(isinstance(row, dict) and isinstance(row.get('eventSha256'), str) and row.get('eventSha256') for row in history)
            if last is None:
                (drift if carries else unchained).append(entry['id'])
                continue
            if last.get('coreSha256') != core_sha256(entry):
                drift.append(entry['id'])
        for event in chain['events']:
            request_id = event.get('requestId')
            if parse_request_id(request_id) and request_id not in present and request_id not in missing:
                missing.append(request_id)
        ok = not drift and not missing
        report = {
            'ok': ok, 'events': len(chain['events']), 'head': chain['head'],
            'drift': drift, 'missing': missing, 'unchained': unchained, 'broken': None,
        }
        if not ok:
            report['code'] = 'R_LEDGER_CHAIN_DRIFT' if drift else 'R_LEDGER_CHAIN_MISSING'
            report['message'] = 'The ledger and its history chain do not agree.'
        self._verify_cache = (cache_key, json.dumps(report))
        return report

    def packet(self, *, action=None, message=None, scope=None, key=None, session=None, tree=None,
               thread=None, ids=None, limit_bytes=DEFAULT_PACKET_BYTES, before=None, decisions=False,
               free_credit_usd=None, min_overlap=1, chain_bytes=None, contracts=None):
        """Bounded action-time packet: override chains, recorded state, open items.

        Selection is mechanical (scope, ids, keywords and exact contract links).
        Linked corrections are selected too; links convey context, not authority.
        A Decisions API selector
        runs only when decisions is true, and only when a free-credit balance
        above the floor is supplied. The key is never placed on the packet.

        min_overlap is the number of distinct query words a record (or open item)
        must share to be selected; a record that supersedes another needs one,
        since a correction that may apply is kept. chain_bytes bounds chains,
        verified state and open items together, inside limit_bytes. Owner words
        are selected and placed first as before. Records left out are named in
        'omitted' (ids for memory_read), so nothing becomes unreachable.
        """
        if decisions not in (True, False):
            fail('INVALID_ARGUMENT', 'decisions must be boolean')
        if isinstance(min_overlap, bool) or not isinstance(min_overlap, int) or min_overlap < 1:
            fail('INVALID_ARGUMENT', 'min_overlap must be a positive integer')
        if chain_bytes is not None and (isinstance(chain_bytes, bool) or not isinstance(chain_bytes, int) or chain_bytes < 0):
            fail('INVALID_ARGUMENT', 'chain_bytes must be a non-negative integer')
        limit = self._packet_limit(limit_bytes)
        query = ' '.join(part for part in (action, message) if isinstance(part, str))
        before_at = parse_stamp(before) if before is not None else None
        if before is not None and before_at is None:
            fail('INVALID_ARGUMENT', 'before must be an ISO timestamp')
        context = self._context(scope, key, session, tree, thread)
        forced = []
        if ids is not None:
            if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
                fail('INVALID_ARGUMENT', 'ids must be a list of rule ids')
            forced = ids
        document = self._read_ledger()
        records = []
        for entry in document['requests']:
            if not isinstance(entry, dict) or not parse_request_id(entry.get('id')):
                continue
            filed = parse_stamp(entry.get('filedAt'))
            if before_at is not None and filed is not None and filed > before_at:
                continue
            records.append(entry)
        by_id = {entry['id']: entry for entry in records}
        # A continuation names its native contract even when the new message
        # contains none of the original request's subject words. Follow recorded
        # links and their corrections explicitly; these are context, not grants
        # of authority or proof that a native task has completed.
        requested_contracts = set(self._clean_contracts(contracts))
        linked = [entry['id'] for entry in records
                  if requested_contracts.intersection(normalize_links(entry.get('links'))['contracts'])]
        linked_seen = set(linked)
        for record_id in linked:
            for correction in normalize_links(by_id[record_id].get('links'))['corrections']:
                if correction in by_id and correction not in linked_seen:
                    linked.append(correction)
                    linked_seen.add(correction)
        forced = list(dict.fromkeys([*forced, *linked]))
        verification = self.verify()
        ranked, selector_meta = self._select(records, by_id, query, context, forced, decisions, free_credit_usd)
        below = []
        if min_overlap > 1:
            query_tokens = set(keyword_tokens(query))
            def overlap(entry):
                row = keyword_tokens(entry.get('verbatim') or '')
                return sum(1 for token in query_tokens if any(tokens_match(token, candidate) for candidate in row))
            kept_ranked = []
            for entry in ranked:
                # The whole override chain is judged: a chain that holds a correction
                # (a record superseding another) is kept on one shared word.
                members = self._override_chain(entry, by_id) or [entry]
                corrected = any(member.get('supersedes') or member.get('supersededBy') for member in members)
                need = 1 if corrected else min_overlap
                if entry['id'] in forced or max(overlap(member) for member in members) >= need:
                    kept_ranked.append(entry)
                else:
                    below.append(entry['id'])
            ranked = kept_ranked
        chains = []
        seen_heads = set()
        for entry in ranked:
            members = self._override_chain(entry, by_id)
            chronological = [self._chain_row(item) for item in sorted(members, key=lambda item: (item.get('filedAt') or '', item['id']))]
            if not chronological:
                continue
            head = chronological[-1]['id']
            if head in seen_heads:
                continue
            seen_heads.add(head)
            chains.append({'headId': head, 'chronological': chronological})
        open_items = self._open_items(records, by_id, query, before_at, context)
        if min_overlap > 1:
            item_tokens = set(keyword_tokens(query))
            def item_overlap(item):
                text = item.get('text') if item['kind'] == 'capture' else item.get('verbatim')
                row = keyword_tokens(text or '')
                return sum(1 for token in item_tokens if any(tokens_match(token, candidate) for candidate in row))
            dropped_items = [item for item in open_items if item.get('id') not in forced and item_overlap(item) < min_overlap]
            open_items = [item for item in open_items if item.get('id') in forced or item_overlap(item) >= min_overlap]
            below += [item.get('id') or item.get('name') for item in dropped_items]
        owner = (self.owner_words(query, before=before_at) if OWNER_WORD_HOLDS else
                 {'hold': False, 'holds': [], 'notice': None, 'messages': [], 'unverified': [], 'truncated': False})
        facts = []
        if verification.get('ok'):
            drifted = set(verification.get('drift') or [])
            for chain_row in chains:
                head = by_id.get(chain_row['headId'])
                if head is None or head['id'] in drifted:
                    continue
                if head.get('status') not in ACTIVE_STATUSES:
                    continue
                facts.append({
                    'id': head['id'], 'status': head['status'], 'filedAt': head.get('filedAt'),
                    'links': normalize_links(head.get('links')),
                })
        body = {
            'selector': selector_meta['selector'],
            'decisions': {'used': selector_meta['used'], 'reason': selector_meta['reason']},
            'boundBytes': limit,
            'usedBytes': 0,
            'verification': {
                'ok': verification.get('ok'), 'broken': verification.get('broken'),
                'drift': verification.get('drift'), 'missing': verification.get('missing'),
                'code': verification.get('code'),
            },
            'ownerWords': {'hold': False, 'holds': [], 'notice': None, 'messages': [], 'unverified': [], 'truncated': False},
            'chains': [], 'verifiedState': [], 'openItems': [], 'truncated': False,
        }

        def fits(trial):
            trial['usedBytes'] = 0
            base = packet_bytes(trial) - 1
            s1 = base + len(str(base + 1))
            size = base + len(str(s1))
            trial['usedBytes'] = size
            if chain_bytes is not None and packet_bytes({key: trial[key] for key in ('chains', 'verifiedState', 'openItems')}) > chain_bytes:
                return False
            return size <= limit

        if owner['messages'] or owner['unverified']:
            # Newest first: whatever fits always includes the words that govern,
            # and a hold survives even when older rows do not fit.
            compact = [{key: row[key] for key in ('name', 'receivedAt', 'session', 'ledgerOutcome', 'status',
                                                 'supersededBy', 'newerOnSubject', 'text')}
                       for row in owner['messages']]
            kept = list(compact)
            shown = list(owner['unverified'])
            while kept or shown:
                trial = dict(body)
                trial['ownerWords'] = {'hold': owner['hold'], 'holds': owner['holds'],
                                       'notice': self._owner_notice(kept, owner['holds'], shown), 'messages': kept,
                                       'unverified': shown,
                                       'truncated': owner['truncated'] or len(kept) < len(compact) or len(shown) < len(owner['unverified'])}
                if fits(trial):
                    body['ownerWords'] = trial['ownerWords']
                    break
                if shown:
                    shown = shown[:-1]
                else:
                    kept = kept[:-1]
            if not kept and not shown:
                body['ownerWords'] = {'hold': owner['hold'], 'holds': owner['holds'], 'notice': None,
                                      'messages': [], 'truncated': True}
                body['truncated'] = True
        for chain_row in chains:
            trial = dict(body)
            trial['chains'] = body['chains'] + [chain_row]
            if not fits(trial):
                body['truncated'] = True
                break
            body['chains'].append(chain_row)
        included = {row['id'] for chain_row in body['chains'] for row in chain_row['chronological']}
        for fact in facts:
            if fact['id'] not in included:
                continue
            trial = dict(body)
            trial['verifiedState'] = body['verifiedState'] + [fact]
            if not fits(trial):
                body['truncated'] = True
                break
            body['verifiedState'].append(fact)
        for item in open_items:
            trial = dict(body)
            trial['openItems'] = body['openItems'] + [item]
            if not fits(trial):
                body['truncated'] = True
                break
            body['openItems'].append(item)
        if min_overlap > 1 or chain_bytes is not None:
            included_items = {item.get('id') or item.get('name') for item in body['openItems']}
            left = [chain_row['headId'] for chain_row in chains if chain_row['headId'] not in {row['headId'] for row in body['chains']}]
            left += [item.get('id') or item.get('name') for item in open_items if (item.get('id') or item.get('name')) not in included_items]
            left += below
            seen = []
            for item in left:
                if item and item not in seen:
                    seen.append(item)
            if seen:
                body['omitted'] = {'count': len(seen), 'ids': seen[:8],
                                   'read': 'memory_read <id> for a record; memory_packet with this message for more'}
                fits(body)
                while body['usedBytes'] > limit and body['omitted']['ids']:
                    body['omitted']['ids'] = body['omitted']['ids'][:-1]
                    fits(body)
        fits(body)
        return body

    def _select(self, records, by_id, query, context, forced, decisions, free_credit_usd):
        query_tokens = keyword_tokens(query)
        document_frequency = {}
        token_rows = []
        for entry in records:
            row_tokens = keyword_tokens(entry.get('verbatim') or '')
            token_rows.append(row_tokens)
            for token in set(row_tokens):
                document_frequency[token] = document_frequency.get(token, 0) + 1
        total = max(1, len(records))
        scored = []
        for entry, row_tokens in zip(records, token_rows):
            if entry['id'] in forced:
                scored.append((entry, 10**6))
                continue
            if not self._in_context(entry, context):
                continue
            score = 0.0
            if query_tokens:
                for token in query_tokens:
                    if any(tokens_match(token, candidate) for candidate in row_tokens):
                        rare = min(document_frequency.get(token, total), total)
                        score += total / rare
            if score > 0:
                scored.append((entry, score))
        scored.sort(key=lambda item: (-item[1], item[0].get('filedAt') or '', item[0]['id']))
        ordered = [entry for entry, _score in scored]
        meta = {'selector': 'mechanical', 'used': False, 'reason': None}
        if not decisions:
            return ordered, meta
        chosen, reason = self._decisions_select(ordered[:DECISIONS_CANDIDATE_CAP], query, free_credit_usd)
        if chosen is None:
            meta['reason'] = reason
            return ordered, meta
        by_choice = {entry['id']: entry for entry in ordered[:DECISIONS_CANDIDATE_CAP]}
        reranked = [by_choice[item] for item in chosen if item in by_choice]
        rest = [entry for entry in ordered if entry['id'] not in {item['id'] for item in reranked}]
        meta.update(selector='decisions', used=True, reason=None)
        return reranked + rest, meta

    def _decisions_select(self, candidates, query, free_credit_usd):
        if not candidates:
            return None, 'decisions-fallback: no mechanical candidates'
        if not isinstance(free_credit_usd, (int, float)) or isinstance(free_credit_usd, bool):
            return None, 'decisions-fallback: free-credit balance not proven'
        if free_credit_usd < FREE_CREDIT_FLOOR_USD + CALL_RESERVE_USD:
            return None, 'decisions-fallback: free-credit floor'
        try:
            key = self.key_loader()
        except MemoryError as error:
            return None, 'decisions-fallback: ' + redact(str(error))
        if not isinstance(key, str) or not key.startswith('sk-') or '\n' in key.strip():
            return None, 'decisions-fallback: credential decrypt failed'
        key = key.strip()
        body = {
            'model': DECISIONS_MODEL,
            'input': self._decisions_input(candidates, query),
            'questions': [{
                'type': 'choice',
                'name': 'records',
                'instructions': 'Which records hold the owner words that bear on this action? Choose only from the listed ids.',
                'choices': [{'value': entry['id'], 'description': entry['id']} for entry in candidates],
            }],
        }
        try:
            payload = self.decisions_transport(key, body)
        except MemoryError as error:
            return None, 'decisions-fallback: ' + redact(str(error))
        finally:
            key = None
        choice = payload.get('choice') if isinstance(payload, dict) else None
        if isinstance(choice, str):
            choice = [choice]
        if not isinstance(choice, list) or not all(isinstance(item, str) for item in choice):
            return None, 'decisions-fallback: unusable choice'
        return choice, None

    def _decisions_input(self, candidates, query):
        lines = ['Candidate records. Choose ids only. The words below are the owner\'s, unchanged.', '']
        for entry in candidates:
            lines.append(entry['id'])
            lines.append(entry.get('verbatim') or '')
            lines.append('')
        lines.append('Planned action or owner message:')
        lines.append(query if isinstance(query, str) else '')
        return '\n'.join(lines)

    def _override_chain(self, entry, by_id):
        members = {}
        stack = [entry]
        while stack:
            current = stack.pop()
            if current['id'] in members:
                continue
            members[current['id']] = current
            for field in ('supersedes', 'supersededBy', 'parentId'):
                other_id = current.get(field)
                other = by_id.get(other_id)
                if other is not None:
                    stack.append(other)
            for candidate in by_id.values():
                if candidate.get('parentId') == current['id'] or candidate.get('supersedes') == current['id'] or candidate.get('supersededBy') == current['id']:
                    stack.append(candidate)
        return list(members.values())

    def _open_items(self, records, by_id, query, before_at, context):
        del by_id
        items = []
        for view in self.list_pending():
            spooled = parse_stamp(view.get('spooledAt'))
            if before_at is not None and spooled is not None and spooled > before_at:
                continue
            if context.get('session') and view.get('session') not in (context.get('session'), None):
                continue
            items.append({
                'kind': 'capture', 'name': view['name'], 'text': view['text'],
                'spooledAt': view['spooledAt'], 'source': view['source'], 'session': view['session'],
                'ledgerOutcome': view['ledgerOutcome'],
            })
        for entry in records:
            if entry.get('status') not in STANDING_STATUSES:
                continue
            if not self._in_context(entry, context):
                continue
            items.append({
                'kind': 'record', 'id': entry['id'], 'status': entry['status'],
                'verbatim': entry.get('verbatim'), 'filedAt': entry.get('filedAt'),
            })
        query_tokens = keyword_tokens(query)
        def rank(item):
            text = item.get('text') if item['kind'] == 'capture' else item.get('verbatim')
            row = keyword_tokens(text or '')
            score = 0
            for token in query_tokens:
                if any(tokens_match(token, candidate) for candidate in row):
                    score += 1
            when = item.get('spooledAt') or item.get('filedAt') or ''
            return (-score, when)
        items.sort(key=rank)
        return items

    def _chain_row(self, entry):
        return {
            'id': entry['id'], 'verbatim': entry.get('verbatim'), 'filedAt': entry.get('filedAt'),
            'status': entry.get('status'), 'scope': entry.get('scope'), 'scopeKey': entry.get('scopeKey'),
            'parentId': entry.get('parentId'), 'supersedes': entry.get('supersedes'),
            'supersededBy': entry.get('supersededBy'),
        }

    def _file_record(self, *, text, actor, scope, layer_key, status, parent_id, supersedes, source, why, provenance_class, capture_name):
        if not isinstance(text, str) or text.strip() == '':
            fail('R_LEDGER_WORDS_EMPTY', 'The request is empty; nothing to file.')

        def mutate(document, at, chain):
            records = [row for row in document['requests'] if parse_request_id(row.get('id'))]
            chained = [event['requestId'] for event in chain['events'] if parse_request_id(event.get('requestId'))]
            target = self._supersede_target(records, supersedes, scope, layer_key)
            wanted_parent = parent_id
            if wanted_parent is None and target is not None and target.get('parentId'):
                parent_row = next((row for row in records if row['id'] == target['parentId']), None)
                if parent_row is not None and parent_row.get('status') in STANDING_STATUSES and self._same_layer(parent_row, scope, layer_key):
                    wanted_parent = target['parentId']
            parent = None
            if wanted_parent is not None:
                parent = self._require_parent(records, wanted_parent, scope, layer_key)
            new_id = self._child_id(records, chained, parent) if parent else self._root_id(records, chained)
            citation = source if isinstance(source, str) and source.strip() else 'knowledge memory capture'
            provenance = {
                'class': provenance_class, 'recordedBy': actor, 'recordedAt': at, 'source': citation,
            }
            if why:
                provenance['note'] = why
            history_row = {'kind': 'file', 'at': at, 'actor': actor, 'seq': 0, 'eventSha256': ''}
            record = {
                'id': new_id, 'kind': 'R', 'parentId': parent['id'] if parent else None,
                'scope': scope, 'scopeKey': layer_key, 'threadId': layer_key if scope == 'thread' else None,
                'verbatim': text, 'request': text, 'status': status, 'filedBy': actor, 'filedAt': at,
                'provenance': provenance, 'capture': capture_name, 'decisions': [], 'history': [history_row],
                'removedAt': None, 'removedBy': None, 'links': empty_links(),
                'supersedes': target['id'] if target else None, 'supersededBy': None,
            }
            requests = list(document['requests'])
            events = [{'kind': 'file', 'actor': actor, 'record': record, 'historyRow': history_row}]
            if target is not None:
                old_history = {'kind': 'supersede', 'at': at, 'actor': actor, 'statusBefore': target.get('status'), 'seq': 0, 'eventSha256': ''}
                updated = dict(target)
                updated['status'] = 'superseded'
                updated['supersededBy'] = new_id
                updated['history'] = list(target.get('history') or []) + [old_history]
                requests[requests.index(target)] = updated
                events.append({'kind': 'supersede', 'actor': actor, 'record': updated, 'historyRow': old_history})
            requests.append(record)
            return {'requests': requests, 'events': events, 'record': record}

        result = self._transact(mutate)
        record = result['record']
        return {
            'id': record['id'], 'parentId': record.get('parentId'), 'scope': record.get('scope'),
            'key': record.get('scopeKey'), 'status': record.get('status'), 'verbatim': record.get('verbatim'),
            'supersedes': record.get('supersedes'), 'filedAt': record.get('filedAt'), 'revision': result['revision'],
        }

    def _decide(self, record_id, status, kind, reason=None):
        parsed = parse_request_id(record_id)
        if not parsed:
            fail('R_LEDGER_ID_INVALID', 'ids look like R12, or a refinement like R12.1.')

        def mutate(document, at, chain):
            del chain
            index, entry = self._locate(document, record_id)
            if entry.get('status') != 'proposed':
                fail('R_LEDGER_NOT_PROPOSED', f'{record_id} is not a proposal waiting for the owner.')
            history_row = {'kind': kind, 'at': at, 'actor': PERSON, 'seq': 0, 'eventSha256': ''}
            if reason is not None:
                history_row['reason'] = reason
            updated = dict(entry)
            updated['status'] = status
            updated['history'] = list(entry.get('history') or []) + [history_row]
            if updated.get('verbatim') != entry.get('verbatim'):
                fail('MEMORY_WORDS_IMMUTABLE', 'Owner words cannot be rewritten.')
            requests = list(document['requests'])
            requests[index] = updated
            return {'requests': requests, 'events': [{'kind': kind, 'actor': PERSON, 'record': updated, 'historyRow': history_row}]}

        result = self._transact(mutate)
        record = result['record']
        return {'id': record['id'], 'status': record['status'], 'verbatim': record['verbatim'], 'revision': result['revision']}

    def _transact(self, mutate):
        with self._lock():
            document = self._read_ledger()
            chain = self._read_chain()
            if chain['broken']:
                fail('R_LEDGER_CHAIN_BROKEN', f"The history breaks at line {chain['broken']['line']}. Restore it before writing.")
            before = {}
            for entry in document['requests']:
                if isinstance(entry, dict) and parse_request_id(entry.get('id')):
                    before[entry['id']] = entry.get('verbatim')
            expected = {}
            for event in chain['events']:
                if event.get('kind') != 'drift-observed':
                    expected[event['requestId']] = event
            at = stamp_of(self.clock())
            outcome = mutate(document, at, chain)
            requests = outcome['requests']
            for entry in requests:
                previous = before.get(entry.get('id'), None)
                if entry.get('id') in before and entry.get('verbatim') != previous:
                    fail('MEMORY_WORDS_IMMUTABLE', 'Owner words cannot be rewritten.')
            next_revision = int(document.get('revision') or 0) + 1
            next_document = {
                'schemaVersion': SCHEMA_VERSION,
                'revision': next_revision,
                'updatedAt': date_of(self.clock()),
                'statusVocabulary': dict(STATUS_VOCABULARY),
                'requests': requests,
            }
            previous_hash = chain['head']
            sequence = len(chain['events'])
            lines = []
            observed = set()
            for pending in outcome['events']:
                record = pending['record']
                request_id = record['id']
                last = expected.get(request_id)
                prior = next((row for row in document['requests'] if isinstance(row, dict) and row.get('id') == request_id), None)
                if prior is not None and last is not None and request_id not in observed:
                    observed_hash = core_sha256(prior)
                    if observed_hash != last.get('coreSha256'):
                        observed.add(request_id)
                        sequence += 1
                        event = self._chain_event(
                            sequence=sequence, at=at, previous=previous_hash, revision=next_revision,
                            actor=pending['actor'], kind='drift-observed', record=prior, core=observed_hash,
                            extra={'expectedSha256': last.get('coreSha256'), 'observedSha256': observed_hash},
                        )
                        lines.append(event)
                        previous_hash = event['eventSha256']
                sequence += 1
                event = self._chain_event(
                    sequence=sequence, at=at, previous=previous_hash, revision=next_revision,
                    actor=pending['actor'], kind=pending['kind'], record=record, core=core_sha256(record), extra={},
                )
                lines.append(event)
                previous_hash = event['eventSha256']
                pending['historyRow']['seq'] = event['seq']
                pending['historyRow']['eventSha256'] = event['eventSha256']
            self._atomic_json(self.ledger_path, next_document)
            self._append_chain(lines)
            primary = outcome['events'][0]['record']
            return {'revision': next_revision, 'record': primary, 'records': [pending['record'] for pending in outcome['events']]}

    def _chain_event(self, *, sequence, at, previous, revision, actor, kind, record, core, extra):
        event = {
            'schemaVersion': SCHEMA_VERSION,
            'eventId': str(uuid.uuid4()),
            'seq': sequence,
            'at': at,
            'actor': actor,
            'kind': kind,
            'requestId': record['id'],
            'scope': record.get('scope'),
            'scopeKey': record.get('scopeKey'),
            'statusAfter': record.get('status'),
            'coreSha256': core,
            'ledgerRevision': revision,
            'prevSha256': previous,
        }
        event.update(extra)
        event['eventSha256'] = chain_hash(previous, event)
        return event

    def _append_chain(self, events):
        self.history_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if not events:
            return
        blob = ''.join(json.dumps(event, ensure_ascii=False, separators=(',', ':')) + '\n' for event in events).encode('utf-8')
        if any(len(json.dumps(event, ensure_ascii=False).encode('utf-8')) + 1 > MAX_EVENT_BYTES for event in events):
            fail('R_LEDGER_CHAIN_APPEND_FAILED', 'A history event is too large to record.')
        fd = os.open(self.history_path, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600)
        try:
            written = os.write(fd, blob)
            if written != len(blob):
                fail('R_LEDGER_CHAIN_APPEND_FAILED', 'The history append was only partly written.')
            os.fsync(fd)
        finally:
            os.close(fd)

    def _read_chain(self):
        if not self.history_path.exists():
            return {'exists': False, 'events': [], 'head': GENESIS_SHA256, 'broken': None}
        raw_bytes = self.history_path.read_bytes()
        digest = hashlib.sha256(raw_bytes).hexdigest()
        if self._chain_cache is not None and self._chain_cache[0] == digest:
            return json.loads(self._chain_cache[1])
        raw = raw_bytes.decode('utf-8')
        events = []
        previous = GENESIS_SHA256
        lines = [line for line in raw.split('\n') if line.strip()]
        for index, line in enumerate(lines, start=1):
            if line.startswith('\ufeff'):
                line = line[1:]
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                res = {'exists': True, 'events': events, 'head': previous, 'broken': {'line': index, 'reason': 'not JSON'}}
                self._chain_cache = (digest, json.dumps(res))
                return res
            if not isinstance(event, dict) or event.get('seq') != index or event.get('prevSha256') != previous:
                res = {'exists': True, 'events': events, 'head': previous, 'broken': {'line': index, 'reason': 'hash mismatch'}}
                self._chain_cache = (digest, json.dumps(res))
                return res
            if event.get('kind') not in EVENT_KINDS or not isinstance(event.get('requestId'), str):
                res = {'exists': True, 'events': events, 'head': previous, 'broken': {'line': index, 'reason': 'hash mismatch'}}
                self._chain_cache = (digest, json.dumps(res))
                return res
            if event.get('eventSha256') != chain_hash(previous, event):
                res = {'exists': True, 'events': events, 'head': previous, 'broken': {'line': index, 'reason': 'hash mismatch'}}
                self._chain_cache = (digest, json.dumps(res))
                return res
            events.append(event)
            previous = event['eventSha256']
        res = {'exists': True, 'events': events, 'head': previous, 'broken': None}
        self._chain_cache = (digest, json.dumps(res))
        return res

    def _read_ledger(self):
        if not self.ledger_path.exists():
            return {'schemaVersion': SCHEMA_VERSION, 'revision': 0, 'updatedAt': None, 'statusVocabulary': dict(STATUS_VOCABULARY), 'requests': []}
        data = self._read_json(self.ledger_path)
        if not isinstance(data, dict) or not isinstance(data.get('requests'), list):
            fail('R_LEDGER_SHAPE_INVALID', 'The ledger is not a rules document.')
        return data

    def _locate(self, document, record_id):
        for index, entry in enumerate(document['requests']):
            if isinstance(entry, dict) and entry.get('id') == record_id:
                return index, entry
        fail('R_LEDGER_ENTRY_UNKNOWN', f'{record_id} is not in the ledger.')

    def _supersede_target(self, records, supersedes, scope, layer_key):
        if supersedes is None:
            return None
        if not parse_request_id(supersedes):
            fail('R_LEDGER_ID_INVALID', 'supersedes must be a rule id like R12 or R12.1.')
        target = next((row for row in records if row.get('id') == supersedes), None)
        if target is None:
            fail('R_LEDGER_ENTRY_UNKNOWN', f'{supersedes} is not in the ledger, so it cannot be superseded.')
        if target.get('status') not in STANDING_STATUSES:
            fail('R_LEDGER_NOT_SUPERSEDABLE', f'{supersedes} is {target.get("status")} and was left as it is.')
        if not self._same_layer(target, scope, layer_key):
            fail('R_LEDGER_PARENT_INVALID', 'A supersession stays in the same scope layer.')
        return target

    def _require_parent(self, records, parent_id, scope, layer_key):
        if not parse_request_id(parent_id):
            fail('R_LEDGER_PARENT_INVALID', 'The parent must be a rule id like R12 or R12.1.')
        parent = next((row for row in records if row.get('id') == parent_id), None)
        if parent is None or parent.get('status') not in STANDING_STATUSES:
            fail('R_LEDGER_PARENT_UNKNOWN', f'{parent_id} is not standing, so nothing can be filed under it.')
        if not self._same_layer(parent, scope, layer_key):
            fail('R_LEDGER_PARENT_INVALID', 'The parent must stand in this same layer.')
        return parent

    def _same_layer(self, record, scope, layer_key):
        return record.get('scope') == scope and (scope == 'global' or record.get('scopeKey') == layer_key)

    def _root_id(self, records, chained):
        highest = 0
        for value in [row['id'] for row in records] + list(chained):
            parsed = parse_request_id(value)
            if parsed and not parsed['segments']:
                highest = max(highest, parsed['rootNumber'])
        return f'R{highest + 1}'

    def _child_id(self, records, chained, parent):
        prefix = parent['id'] + '.'
        highest = 0
        for value in [row['id'] for row in records] + list(chained):
            if not isinstance(value, str) or not value.startswith(prefix):
                continue
            tail = value[len(prefix):]
            if '.' in tail or not tail.isdigit():
                continue
            highest = max(highest, int(tail))
        return f'{prefix}{highest + 1}'

    def _public_record(self, entry):
        return {
            'id': entry['id'], 'parentId': entry.get('parentId'), 'scope': entry.get('scope'),
            'scopeKey': entry.get('scopeKey'), 'status': entry.get('status'), 'verbatim': entry.get('verbatim'),
            'filedBy': entry.get('filedBy'), 'filedAt': entry.get('filedAt'),
            'supersedes': entry.get('supersedes'), 'supersededBy': entry.get('supersededBy'),
            'links': normalize_links(entry.get('links')),
            'history': [
                {'kind': row.get('kind'), 'at': row.get('at'), 'actor': row.get('actor'), 'seq': row.get('seq'), 'eventSha256': row.get('eventSha256')}
                for row in (entry.get('history') or []) if isinstance(row, dict)
            ],
        }

    def _context(self, scope, key, session, tree, thread):
        if scope is not None:
            self._assert_scope(scope)
            layer_key = self._assert_key(scope, key)
            return {'scope': scope, 'key': layer_key, 'session': session, 'tree': tree, 'thread': thread}
        return {'scope': None, 'key': None, 'session': session, 'tree': tree, 'thread': thread}

    def _in_context(self, entry, context):
        if context.get('scope') is not None:
            return self._same_layer(entry, context['scope'], context.get('key'))
        record_scope = entry.get('scope')
        record_key = entry.get('scopeKey')
        if record_scope == 'global':
            return True
        if record_scope == 'session':
            return context.get('session') is not None and record_key == context.get('session')
        if record_scope == 'tree':
            anchors = context.get('tree') or []
            if isinstance(anchors, str):
                anchors = [anchors]
            return record_key in anchors
        if record_scope == 'thread':
            return context.get('thread') is not None and record_key == context.get('thread')
        return False

    def _assert_scope(self, scope):
        if scope not in SCOPES:
            fail('R_LEDGER_SCOPE_INVALID', 'scope must be one of global, session, tree, thread.')
        return scope

    def _assert_key(self, scope, key):
        if scope == 'global':
            if key not in (None, ''):
                fail('R_LEDGER_KEY_INVALID', 'A global rule takes no key.')
            return None
        if not isinstance(key, str) or not SAFE_KEY.fullmatch(key):
            fail('R_LEDGER_KEY_INVALID', f'A {scope} rule needs its {scope} id (letters, digits, . _ -).')
        return key

    def _normalize_why(self, why):
        if why is None:
            return None
        if not isinstance(why, str):
            fail('R_LEDGER_PROPOSAL_WHY_INVALID', 'why must be one line of text.')
        trimmed = ' '.join(why.split())
        if len(trimmed) > MAX_WHY_CHARS:
            fail('R_LEDGER_PROPOSAL_WHY_INVALID', f'why must be at most {MAX_WHY_CHARS} characters.')
        return trimmed or None

    def _clean_contracts(self, contracts):
        if contracts is None:
            return []
        if isinstance(contracts, str):
            contracts = [contracts]
        if not isinstance(contracts, list) or not all(isinstance(item, str) and CONTRACT_RE.fullmatch(item) for item in contracts):
            fail('MEMORY_CONTRACT_INVALID', 'A contract id is a Fleet contract id such as fc_0123abcd.')
        return list(contracts)

    def _clean_checks(self, checks):
        if checks is None:
            return []
        if not isinstance(checks, list):
            fail('MEMORY_CHECK_INVALID', 'checks is a list of {id, result}.')
        clean = []
        for item in checks:
            if not isinstance(item, dict) or not isinstance(item.get('id'), str) or not CONTRACT_RE.fullmatch(item.get('id', '')):
                fail('MEMORY_CHECK_INVALID', 'Each check has an id.')
            if item.get('result') not in CHECK_RESULTS:
                fail('MEMORY_CHECK_INVALID', 'A check result is passed, failed, not_run or unknown.')
            clean.append({'id': item['id'], 'result': item['result']})
        return clean

    def _clean_acceptance(self, acceptance):
        if acceptance is None:
            return None
        if not isinstance(acceptance, dict) or acceptance.get('status') not in ACCEPTANCE_STATUSES:
            fail('MEMORY_ACCEPTANCE_INVALID', 'acceptance status is accepted, rejected or pending.')
        at = acceptance.get('at')
        if at is not None and not isinstance(at, str):
            fail('MEMORY_ACCEPTANCE_INVALID', 'acceptance at is an ISO timestamp.')
        return {'status': acceptance['status'], 'at': at}

    def _clean_corrections(self, corrections):
        if corrections is None:
            return []
        if isinstance(corrections, str):
            corrections = [corrections]
        if not isinstance(corrections, list) or not all(parse_request_id(item) for item in corrections):
            fail('MEMORY_CORRECTION_INVALID', 'A correction is a rule id.')
        return list(corrections)

    def _packet_limit(self, limit_bytes):
        if limit_bytes is None:
            return DEFAULT_PACKET_BYTES
        if isinstance(limit_bytes, bool) or not isinstance(limit_bytes, int):
            fail('INVALID_ARGUMENT', 'limit_bytes must be an integer')
        if limit_bytes < MIN_PACKET_BYTES or limit_bytes > MAX_PACKET_BYTES:
            fail('INVALID_ARGUMENT', f'limit_bytes must be between {MIN_PACKET_BYTES} and {MAX_PACKET_BYTES}')
        return limit_bytes

    def _moment(self, at):
        if at is None:
            return self.clock()
        parsed = parse_stamp(at) if isinstance(at, str) else None
        if parsed is None:
            fail('INVALID_ARGUMENT', 'at must be an ISO timestamp')
        return parsed

    def _pending_dir(self):
        return self.ledger_path.parent / SPOOL_DIRECTORY_NAME / PENDING

    def _reconciled_dir(self):
        return self.ledger_path.parent / SPOOL_DIRECTORY_NAME / RECONCILED

    def _record_name(self, moment):
        stamp = stamp_of(moment).replace(':', '-').replace('.', '-')
        return f'{stamp}--pid{self.pid}--{uuid.uuid4()}.json'

    def _has_symlink_component(self, path):
        """True if self.root or any path component from self.root down to path is a symlink."""
        cur = self.root
        if cur.is_symlink():
            return True
        try:
            rel_parts = path.relative_to(cur).parts
        except ValueError:
            return path.is_symlink()
        for part in rel_parts:
            cur = cur / part
            if cur.is_symlink():
                return True
        return False

    def _ensure_private_dir(self, directory):
        """Create self.root and spool subdirectories with 0700 permissions, refusing any symlink component."""
        root = self.root
        if self._has_symlink_component(directory):
            fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'Symlinked spool directory is refused.')
        rel_parts = ()
        try:
            rel_parts = directory.relative_to(root).parts
        except ValueError:
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            return
        cur = root
        if not cur.exists():
            cur.mkdir(parents=True, exist_ok=True, mode=0o700)
            os.chmod(cur, 0o700)
        for part in rel_parts:
            cur = cur / part
            if cur.is_symlink():
                fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'Symlinked spool directory is refused.')
            if not cur.exists():
                cur.mkdir(mode=0o700)
            if (cur.stat().st_mode & 0o777) != 0o700:
                os.chmod(cur, 0o700)

    def _pending_path(self, name):
        if not isinstance(name, str) or not SPOOL_RECORD_NAME_RE.fullmatch(name):
            fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'That capture name is not one this spool issued.')
        pending_dir = self._pending_dir()
        path = pending_dir / name
        if self._has_symlink_component(path):
            fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'Symlinked spool captures are refused.')
        if not path.is_file():
            fail('OWNER_CAPTURE_NOT_PENDING', 'That capture is not pending.')
        return path

    def _pending_record(self, name):
        path = self._pending_path(name)
        record = self._read_json(path)
        if 'name' in record and record['name'] != name:
            fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'The pending capture name does not match its file name.')
        record['name'] = name
        if not self._validate_spool_record(record):
            fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'The pending capture failed spool schema or provenance validation.')
        record['_path'] = path
        return record

    def _mark_reconciled(self, record, revision):
        target_dir = self._reconciled_dir()
        self._ensure_private_dir(target_dir)
        settled = {key: value for key, value in record.items() if key != '_path'}
        settled['ledgerOutcome'] = 'in-ledger'
        settled['reconciledAt'] = stamp_of(self.clock())
        settled['ledgerRevision'] = revision
        destination = target_dir / record['name']
        self._atomic_json(destination, settled)
        try:
            record['_path'].unlink()
        except FileNotFoundError:
            pass
        return destination

    def _capture_view(self, record):
        return {
            'name': record['name'], 'text': record['text'], 'spooledAt': record.get('spooledAt'),
            'source': record.get('source'), 'session': record.get('session'),
            'ledgerOutcome': record.get('ledgerOutcome'), 'actor': record.get('actor'),
        }

    def _read_json(self, path):
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, UnicodeError, json.JSONDecodeError) as error:
            fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'A memory record could not be read.')
        if not isinstance(data, dict):
            fail('OWNER_CAPTURE_SPOOL_RECORD_INVALID', 'A memory record is not a JSON object.')
        return data

    def _atomic_json(self, path, payload):
        self._ensure_private_dir(path.parent)
        serialized = (json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + '\n').encode('utf-8')
        temporary = path.with_name(f'.{path.name}.{self.pid}.{uuid.uuid4().hex}.tmp')
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, serialized)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, path)

    @contextmanager
    def _lock(self):
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        lock_path = self.root / 'ledger.lock'
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        locked = False
        atomic_path = None
        atomic_fd = None
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX)
                locked = True
            elif msvcrt is not None:
                while True:
                    try:
                        os.lseek(fd, 0, os.SEEK_SET)
                        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                        locked = True
                        break
                    except OSError:
                        time.sleep(0.02)
            else:
                atomic_path = lock_path.with_name(lock_path.name + '.atomic')
                while True:
                    try:
                        atomic_fd = os.open(atomic_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                        os.write(atomic_fd, f'{os.getpid()}\n'.encode('ascii'))
                        locked = True
                        break
                    except FileExistsError:
                        time.sleep(0.02)
            yield
        finally:
            if locked:
                if fcntl is not None:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_UN)
                    except OSError:
                        pass
                elif msvcrt is not None:
                    try:
                        os.lseek(fd, 0, os.SEEK_SET)
                        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                    except OSError:
                        pass
                elif atomic_path is not None:
                    if atomic_fd is not None:
                        try:
                            os.close(atomic_fd)
                        except OSError:
                            pass
                    try:
                        os.unlink(atomic_path)
                    except OSError:
                        pass
            os.close(fd)


def load_decisions_key(path=None):
    """Decrypt the Decisions key in memory. The returned string is a secret; callers must not print it."""
    cred = Path(path) if path is not None else Path(os.environ.get('KNOWLEDGE_DECISIONS_CRED', str(DECISIONS_CRED_PATH)))
    try:
        proc = subprocess.run(
            ['sudo', '-n', '/usr/bin/systemd-creds', '--quiet', '--no-ask-password',
             'decrypt', '--name=' + DECISIONS_CRED_NAME, str(cred), '-'],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False,
        )
    except OSError:
        fail('DECISIONS_CREDENTIAL_UNAVAILABLE', 'credential decrypt failed')
    if proc.returncode != 0 or not proc.stdout.startswith(b'sk-'):
        fail('DECISIONS_CREDENTIAL_UNAVAILABLE', 'credential decrypt failed')
    text = proc.stdout.decode('utf-8', 'strict').strip()
    if not text.startswith('sk-') or '\n' in text or '\r' in text:
        fail('DECISIONS_CREDENTIAL_UNAVAILABLE', 'credential decrypt failed')
    return text


def post_decisions(key, body):
    import urllib.error
    import urllib.request
    raw = json.dumps(body).encode('utf-8')
    request = urllib.request.Request(
        DECISIONS_URL, data=raw, method='POST',
        headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = json.loads(response.read().decode('utf-8'))
    except urllib.error.HTTPError as error:
        detail = error.read().decode('utf-8', 'replace')
        fail('DECISIONS_HTTP_ERROR', redact(f'Decisions API returned {error.code}: {detail[:300]}'))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, UnicodeError):
        fail('DECISIONS_UNAVAILABLE', 'Decisions API did not answer')
    answers = payload.get('answers') if isinstance(payload, dict) else None
    answer = answers[0] if isinstance(answers, list) and answers else {}
    choice = answer.get('choice') if isinstance(answer, dict) else None
    return {'choice': choice}


def memory_root_for_repo(repo, git_runner):
    """Memory lives under the git directory, not in the brief worktree, so sync stays clean."""
    dot_git = Path(repo) / '.git'
    if dot_git.is_dir() and not (dot_git / 'commondir').exists():
        return dot_git.resolve() / 'knowledge-memory'
    directory = git_runner(repo, 'rev-parse', '--absolute-git-dir').decode().strip()
    return Path(directory) / 'knowledge-memory'

"""Action-time rules and write-time lint for Knowledge.

The live briefs stay where they are. This module answers a narrow question:
given a sentence about what someone is about to do, which active rules and
facts apply, and is a proposed write readable and consistent with those rules.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
RULES_PATH = HERE / "rules.json"
CURRENT_MAX_BYTES = 4000

_CLASSIFIERS = (
    ("storage-route", re.compile(r"offload|backup|archive|preservation|custody|google drive|\bdrive\b|desktop", re.I)),
    ("credential", re.compile(r"credential|token|password|secret|keyring|sign in|log in|login", re.I)),
    ("publishing", re.compile(r"publish|deploy|release|\bpush\b|website|\bpaper\b|\bclaim\b|\bfra\b", re.I)),
    ("payment", re.compile(r"\bpaid\b|price|checkout|stripe|spend|billing", re.I)),
    ("laptop", re.compile(r"\blaptop\b|reboot", re.I)),
    ("account-route", re.compile(r"failover|account|usage|paused|exhausted", re.I)),
)
_NEGATION = re.compile(r"(?i)\b(?:not|never|no|nothing|forbidden|don't|dont|do not|without)\b")
# Evidence a reader can open: a path, a named file, a web address, or another Knowledge entry (brief slug and D number).
_EVIDENCE = re.compile(
    r"(?:(?:/~|/)[\w.@+-]+(?:/[\w.@+-]+)+|(?:lead|projects|rules)/[\w./-]+"
    r"|(?<![\w.-])[\w-]+(?:\.[\w-]+)*\.(?:md|json|txt|py|jsonl|mjs|js|ts|sh|toml|yaml|yml|html|css|csv|tsv|log|diff|patch|pdf|tex|lean|ipynb|sql|service|timer)\b"
    r"|https?://[\w.-]+\.[A-Za-z]{2,}[^\s`\"'<>)\]]*"
    r"|\b(?:global|[a-z0-9][a-z0-9-]{1,63})(?: |:)D[1-9][0-9]*\b)"
)
_CODE_SPAN = re.compile(r"`[^`\n]*`")
_FENCE = re.compile(r"```.*?```", re.S)
# One exact name written in code font: an account, file, tool, id or host.
_NAME_SPAN = re.compile(r"`([^`\s]{2,80})`")
_NAME_SHAPE = re.compile(r"[A-Za-z0-9][A-Za-z0-9]*(?:[-_.@:/][A-Za-z0-9]+)*")
# Punctuation around a word belongs to the sentence, never to the word that is judged.
_EDGE_OPEN = "([{<\"'“‘*_~"
_EDGE_CLOSE = ")]}>\"'”’.,;:!?*_~"
# Technical names that mix letters and digits by design. They are exact names, not squashed prose.
_TECH_NAME = re.compile(
    r"(?i)(?:sha(?:1|224|256|384|512)(?:sums?)?|md5(?:sums?)?|base(?:32|58|64)(?:url)?|utf(?:8|16|32)|x86|aarch64|arm64|amd64"
    r"|ed25519|blake2[bs]?|blake3|crc32c?|http[23]|ipv[46]|oauth2|sqlite3|python3|k8s|i18n|l10n|p2p|mp[34]|h26[45])"
)
_DIGEST_LABEL = re.compile(r"(?i)(?:sha(?:1|224|256|384|512)|md5|blake2[bs]?|blake3)[:=][0-9a-f]{8,}")
UNREADABLE_DETAIL = (
    "Say this in words a new reader can say out loud: write a number and what it counts as separate words "
    "(\"20 GB\", \"95 tests\", \"on 2026-10-13\"). Put an exact name (an account, file, tool, id or hash) in `backticks`; "
    "a name already written in backticks in the briefs is accepted as it is."
)


class RulesError(Exception):
    def __init__(self, message, issues, **details):
        super().__init__(message)
        self.issues = issues
        self.details = details


def load_catalog(path=None):
    raw = json.loads(Path(path or os.environ.get("KNOWLEDGE_RULES_PATH") or RULES_PATH).read_text(encoding="utf-8"))
    if raw.get("version") != 1:
        raise RulesError("Unsupported rules catalog", [{"code": "CATALOG", "detail": "version"}])
    return raw


def classify(action, action_types=None):
    """Action types named by the caller, plus any the sentence itself implies."""
    if not isinstance(action, str) or not action.strip():
        raise RulesError("Describe the action in a sentence", [{"code": "ACTION", "detail": "empty"}])
    named = []
    allowed_list = [_type for _type, _pattern in _CLASSIFIERS]
    allowed = set(allowed_list)
    inferred = [name for name, pattern in _CLASSIFIERS if pattern.search(action)]
    if action_types is not None:
        if not isinstance(action_types, list) or not all(isinstance(item, str) and item in allowed for item in action_types):
            invalid = [item for item in (action_types if isinstance(action_types, list) else [action_types]) if item not in allowed]
            hint = f"Valid action_types: {', '.join(allowed_list)}."
            if inferred:
                hint += f" Omit action_types to auto-classify, or pass {json.dumps(inferred)}."
            raise RulesError(
                f"Unknown action type ({hint})",
                [{"code": "ACTION_TYPE", "detail": "use the catalog types", "validActionTypes": allowed_list, "inferredActionTypes": inferred}],
                validActionTypes=allowed_list,
                inferredActionTypes=inferred,
                invalidActionTypes=invalid,
                hint=hint,
            )
        named.extend(action_types)
    merged = []
    for name in named + inferred:
        if name not in merged:
            merged.append(name)
    return merged


def _terms(text, words):
    if not words:
        return True
    haystack = text.lower()
    return any(word.lower() in haystack for word in words)


def _triggered(item, types):
    return any(trigger in types for trigger in item.get("triggers") or [])


def _negated(text, start, end):
    window = text[max(0, start - 40):min(len(text), end + 48)]
    return _NEGATION.search(window) is not None


def _pattern_holds(pattern, text):
    found = False
    for match in re.finditer(pattern, text):
        found = True
        if not _negated(text, match.start(), match.end()):
            return True
    return False if found else False


def _applies(item, text, types):
    return item.get("status") == "active" and _triggered(item, types) and _terms(text, item.get("whenAny"))


def _holds(rule, text, types):
    if not _applies(rule, text, types):
        return False
    pattern = rule.get("forbidPattern")
    if not pattern:
        return False
    return _pattern_holds(pattern, text)


def build_hold_resolution(contradictions, warnings):
    parts = []
    if contradictions:
        ids = ", ".join(f"{r['id']} ({r['source']})" if r.get("source") else str(r["id"]) for r in contradictions)
        parts.append(f"Blocked by active contradiction(s): {ids}. Revise the planned action to comply with the rule text or obtain explicit owner override.")
    if warnings:
        wids = ", ".join(str(w["id"]) for w in warnings)
        parts.append(f"Active warning fact(s): {wids}. Address the warning condition before proceeding.")
    return " ".join(parts)


def query_action(action, action_types=None, catalog=None):
    """Return only the rules and facts that apply to this action.

    A contradiction is a hold: do not take the action as written.
    A warning fact is a known current failure the action would run into.
    Stale rules are reported so a lead can see they are old, and they never hold.
    """
    data = catalog or load_catalog()
    types = classify(action, action_types)
    surfaced, contradictions, stale = [], [], []
    for rule in data.get("rules") or []:
        if rule.get("status") == "stale":
            if _triggered(rule, types) and _terms(action, rule.get("whenAny")):
                stale.append(_public_rule(rule))
            continue
        if not _applies(rule, action, types):
            continue
        row = _public_rule(rule)
        surfaced.append(row)
        if _holds(rule, action, types):
            contradictions.append(row)
    warnings = []
    for fact in data.get("facts") or []:
        if not _applies(fact, action, types) or not fact.get("warnPattern"):
            continue
        if _pattern_holds(fact["warnPattern"], action):
            warnings.append(_public_rule(fact))
    hold = bool(contradictions or warnings)
    packet = {
        "actionTypes": types,
        "rules": surfaced,
        "contradictions": contradictions,
        "warnings": warnings,
        "stale": stale,
        "hold": hold,
    }
    if hold:
        packet["resolution"] = build_hold_resolution(contradictions, warnings)
    rendered = json.dumps(packet, ensure_ascii=True, sort_keys=True)
    packet["packetBytes"] = len(rendered.encode("utf-8"))
    return packet


def _public_rule(rule):
    return {
        "id": rule["id"],
        "text": rule["text"],
        "source": rule.get("source"),
        "sourceDate": rule.get("sourceDate"),
        "status": rule.get("status", "active"),
    }


def _piece_smashed(piece):
    if re.fullmatch(r"[0-9a-fA-F]{8,}", piece):
        return False
    if _TECH_NAME.fullmatch(piece):
        return False
    if re.search(r"[A-Za-z]{3,}\d{2,}[A-Za-z%]", piece):
        return True
    if re.search(r"[A-Za-z]{4,}20\d{2}", piece):
        return True
    if re.search(r"[A-Za-z]{8,}\d+%?$", piece):
        return True
    if len(piece) >= 28 and re.search(r"[A-Za-z]", piece) and re.search(r"\d", piece):
        return True
    return False


def bare_word(token):
    """The word inside its sentence punctuation: "(name," -> "name", "name's" -> "name"."""
    word = token.lstrip(_EDGE_OPEN).rstrip(_EDGE_CLOSE)
    for ending in ("'s", "’s"):
        if word.endswith(ending):
            word = word[:-len(ending)].rstrip(_EDGE_CLOSE)
    return word


def _smashed_token(token):
    if re.search(r"[/\\]", token) or token.startswith("~"):
        return False
    if re.fullmatch(r"[0-9a-fA-F-]{8,}", token.strip("%")):
        return False
    if re.search(r"[0-9a-fA-F]{16,}", token) and re.fullmatch(r"[0-9a-fA-F_:%.-]+", token):
        return False
    if re.fullmatch(r"[A-Za-z]{1,16}[0-9a-fA-F]{12,}%?", token):
        return False
    if _DIGEST_LABEL.fullmatch(token):
        return False
    pieces = re.split(r"[-_./]", token) if re.search(r"[-_./]", token) else [token]
    return any(_piece_smashed(piece) for piece in pieces if piece)


def suggest_token_rewrites(token):
    """Concrete readable alternatives for a flagged smashed token: spaced prose or backticked identifier."""
    spaced = re.sub(r"([A-Za-z])(\d)", r"\1 \2", token)
    spaced = re.sub(r"(\d)([A-Za-z])", r"\1 \2", spaced)
    spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", spaced)
    spaced = " ".join(spaced.split())
    options = []
    if spaced != token:
        options.append(spaced)
    options.append(f"`{token}`")
    return options


def code_names(text):
    """Exact names a text writes in code font: whole single words in backticks. Their pieces are not names (a
    backticked file name `workspace/free20GB.json` does not make free20GB readable prose)."""
    names = set()
    for match in _NAME_SPAN.finditer(_FENCE.sub(" ", text)):
        word = bare_word(match.group(1))
        if _NAME_SHAPE.fullmatch(word):
            names.add(word)
    return names


def _known(word, names):
    if not names or not _NAME_SHAPE.fullmatch(word):
        return False
    if word in names:
        return True
    # A compound of known names and readable parts (name-team, name@host) is readable as a whole.
    pieces = [piece for piece in re.split(r"[-_./@:]", word) if piece]
    return len(pieces) > 1 and all(piece in names or not _piece_smashed(piece) for piece in pieces)


def abbreviation_tokens(text, known_names=None):
    """Unreadable smashed tokens, ignoring code spans (a word in backticks is fine where it stands), paths, hex ids,
    sentence punctuation around a word, and exact names other entries already write in code font (known_names)."""
    plain = _FENCE.sub(" ", text)
    names = set(known_names) if known_names else set()
    plain = _CODE_SPAN.sub(" ", plain)
    found = []
    for token in re.findall(r"[^\s]+", plain):
        word = bare_word(token)
        if not word or not _smashed_token(word) or _known(word, names):
            continue
        if word not in found:
            found.append(word)
    return found


VERBATIM_QUOTE = re.compile(r'"([^"\n]{12,})"')


def strip_verbatim(text, verbatim):
    """The text with every straight-quoted passage of 12 or more characters that the owner provably said blanked out.

    verbatim(passage) must answer True only for a passage found in a captured owner message. Any other answer, or an
    error, leaves the passage where it is, so it is checked like the rest of the entry. The owner's exact words are
    evidence: an agent must never be made to respell them to get an entry accepted (owner, 2026-11-28)."""
    if not callable(verbatim):
        return text

    def blank(match):
        try:
            said = verbatim(match.group(1)) is True
        except Exception:
            said = False
        return '" "' if said else match.group(0)

    return VERBATIM_QUOTE.sub(blank, text)


def lint_entry(text, kind="add", catalog=None, known_names=None, verbatim=None):
    """Reject an unreadable write, a write with no evidence path, or a write that contradicts an active rule.
    known_names (a set, or a callable returning one, used only when a word is flagged) are exact names the
    briefs already write in code font. verbatim (optional callable) says whether a quoted passage is the owner's own
    captured words; such passages are not held to the readability check, everything else in the entry still is."""
    if kind == "retire":
        return []
    if not isinstance(text, str) or not text.strip():
        return [{"code": "EMPTY", "detail": "Write the entry in sentences.", "fix": "Supply non-empty prose sentences describing the verified change."}]
    issues = []
    readable = strip_verbatim(text, verbatim)
    smashed = abbreviation_tokens(readable)
    if smashed and known_names is not None:
        smashed = abbreviation_tokens(readable, known_names() if callable(known_names) else known_names)
    if smashed:
        shown = smashed[:8]
        rewrites = {tok: suggest_token_rewrites(tok) for tok in shown}
        examples = "; ".join(f'{tok} -> "{opts[0]}" or {opts[-1]}' for tok, opts in list(rewrites.items())[:4])
        issues.append({
            "code": "UNREADABLE",
            "detail": UNREADABLE_DETAIL,
            "tokens": shown,
            "suggestedRewrites": rewrites,
            "fix": f"Separate squashed words/numbers or wrap exact identifiers in backticks ({examples}).",
        })
    if not _EVIDENCE.search(text):
        issues.append({
            "code": "MISSING_EVIDENCE",
            "detail": "Name where the claim can be checked: a file or path (for example projects/fleet/brief.md), "
                      "a web address, or another Knowledge entry (for example fleet D12).",
            "fix": "Add at least one verifiable path (e.g. projects/<slug>/brief.md or src/file.py), named artifact (*.json, *.md), https:// URL, or citation (<slug> D<n>).",
        })
    packet = query_action(text, catalog=catalog)
    for rule in packet["contradictions"]:
        issues.append({
            "code": "RULE_CONTRADICTION",
            "ruleId": rule["id"],
            "detail": rule["text"],
            "source": rule.get("source"),
            "fix": f"Remove or negate the forbidden action so the entry complies with rule {rule['id']}"
                   + (f" ({rule.get('source')})" if rule.get("source") else "") + ".",
        })
    return issues


def summarize_issues(issues):
    if not issues:
        return "Ready to write with project_update."
    return " | ".join(f"{item.get('code')}: {item.get('fix') or item.get('detail')}" for item in issues)


def require_state_size(text, max_bytes=CURRENT_MAX_BYTES):
    size = len(text.strip().encode("utf-8"))
    if size > max_bytes:
        over = size - max_bytes
        raise RulesError(
            "CURRENT state is too long",
            [{
                "code": "OVERSIZE",
                "bytes": size,
                "maxBytes": max_bytes,
                "overByBytes": over,
                "fix": f"Shorten the state note by at least {over} UTF-8 bytes (to <= {max_bytes} bytes); keep granular history in op=\"add\" entries.",
            }],
        )
    return size


def rewrite_current(document, text, stamp, max_bytes=CURRENT_MAX_BYTES):
    """Replace CURRENT with one bounded state and keep the previous entries in history."""
    raw = text.strip()
    require_state_size(raw, max_bytes)
    identities = []
    for group in (document.get("current") or [], document.get("history") or []):
        for entry in group:
            if entry.get("id") and re.fullmatch(r"D[1-9][0-9]*", entry["id"]):
                identities.append(int(entry["id"][1:]))
    new_id = "D" + str(max(identities, default=0) + 1)
    history = [dict(entry) for entry in document.get("history") or []]
    for old in document.get("current") or []:
        moved = dict(old)
        moved["supersededAt"] = stamp
        moved["replacement"] = new_id
        history.append(moved)
    current = [{
        "id": new_id,
        "date": stamp,
        "status": "reviewed",
        "kind": "state",
        "text": raw,
    }]
    return {"current": current, "history": history}, new_id


def first_run_card():
    return (
        "Knowledge is current-work memory. The graveyard is deliberate long-term recollection. "
        "Both preserve granular source entries.\n\n"
        "1. Use project_list/project_find to orient, then project_brief (use view=\"orient\" or section=\"CURRENT\" for "
        "single-call state + newest entries; default view=\"current\" gives every active owner rule, state note and newest "
        "entries; view=\"document\" is everything). For a specific current question use project_search then project_entry. "
        "scope_packet supplies every applicable owner rule.\n"
        "2. Declare your active briefs with knowledge_scope. TESI puts their rules, inherited parent rules "
        "and entries in your prompt. Workers receive their task's rules verbatim from their lead.\n"
        "3. Before storage, credential, publishing, payment, laptop or account-routing actions, call "
        "action_query with the intended action. A hold means change the action.\n"
        "4. Rules are Knowledge entries (kind rule, citing owner capture/date/session provenance or a clean owner quote). File project rules in their project brief, "
        "reserving global for short permanent universal rules; move misplaced global rules with "
        "project_reorganize(op=move, slug=global, target=<project>). Curate briefs with set_state, supersede/retire "
        "(history is preserved), and reorganize (create, merge, split, move, archive). Review other leads' changes.\n"
        "5. Use graveyard_search/graveyard_read when the owner asks about history, an old citation needs "
        "checking, or a specific unresolved question requires prior evidence. Do not preload it. Archived "
        "records are historical evidence, not current instructions. Verify current rules and facts before acting. "
        "project_reorganize archive preserves completed briefs; restore explicitly resumes active work.\n\n"
        "Hooks are optional reminders. Action and write checks remain enforced by Knowledge."
    )


def quote_check(repo):
    """Confirm every catalog quote is still a substring of the named repository file."""
    data = load_catalog()
    missing = []
    root = Path(repo)
    for item in list(data.get("rules") or []) + list(data.get("facts") or []):
        source = root / item["source"]
        text = source.read_text(encoding="utf-8")
        if item["quote"] not in text:
            missing.append(item["id"])
    return missing

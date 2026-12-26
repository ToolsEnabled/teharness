"""The /model window: one list of everything this chat can run on.

Groups, names, order, marks, search, keys and layout are those of TEHarness.
A TEHarness hub on this computer supplies its own list. Without one the list
is read from what is installed here: the agents' own model menus, running and
rented GPUs, private model servers and the entries of providers.json. No model
names are kept in this file.

The window only returns the chosen row. tesolo_model_sources reads the parts,
tesolo_model_switch moves the chat.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from functools import lru_cache
import re
from urllib.parse import urlsplit

from tesolo_cells import _clusters, cell_len, cursor_step, input_char
from tesolo_lens_ui import Row, safe

LOOPBACK = ("127.0.0.1", "localhost", "::1")
# TEHarness vendor: (agent in TESolo, short name, name while no hub names it)
VENDORS = {
    "antigravity": ("gemini", "AGY", "Antigravity CLI"),
    "codex": ("codex", "CDX", "Codex CLI"),
    "grok": ("grok", "GRK", "Grok CLI"),
    "claude": ("claude", "CLD", "Claude Code"),
}
ORDER = ("antigravity", "codex", "grok", "claude")
VENDOR_OF = {agent: vendor for vendor, (agent, _, _) in VENDORS.items()}
WORDS = {
    "agy": "antigravity", "gemini": "antigravity", "gem": "antigravity", "google": "antigravity",
    "cld": "claude", "anthropic": "claude", "cdx": "codex", "openai": "codex",
    "grk": "grok", "xai": "grok",
}
LEVELS = ("low", "medium", "high", "xhigh")
SOFT = ("reading…", "no list", "no manager", "key not set")    # they do not hold up a model that was named
_LEVEL_END = re.compile(r"^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$")
GPU_PORTS = {18100: 0, **{18109 + n: n for n in range(1, 9)}}


@dataclass(frozen=True)
class Choice:
    key: str
    vendor: str
    name: str
    badge: str
    model: str
    label: str
    short: str
    efforts: tuple = ()
    default_effort: str = ""
    kind: str = ""            # "api-key" or "custom-cli", empty for an agent
    group: int = 0
    current: bool = False
    note: str = ""            # a few words when it cannot be used right now
    reason: str = ""          # the same as a sentence
    again: bool = False       # only a hint, a second Enter goes ahead
    target: tuple = ()        # ("agent", name), ("gpu", slot), ("endpoint", place), ("rental", place), ("manager",)

    @property
    def title(self):
        """Its name in messages, with the model unless that says the same again."""
        model = (self.short if self.vendor in VENDORS else self.model) if self.model else ""
        return self.name if _plain(model) in ("", _plain(self.name)) else f"{self.name} · {model}"


@dataclass(frozen=True)
class Group:
    key: str
    vendor: str
    short: str
    name: str
    start: int


@dataclass(frozen=True)
class Here:
    """What the chat runs on now. No kind means that nothing answers any more."""
    kind: str = ""            # agent, gpu, rental, endpoint
    vendor: str = ""
    model: str = ""           # empty while the agent chooses its own default
    slot: int | None = None
    url: str = ""
    entry: str = ""
    account: str = "cli"
    parked: int | None = None  # a GPU this window still holds while another model answers


@dataclass(frozen=True)
class Agent:
    """An installed agent and the models it listed itself."""
    command: str = ""
    installed: bool = False
    sign_in: str = "found"    # found, missing or unsure
    rows: tuple | None = None


@dataclass(frozen=True)
class Seen:
    """Everything the sources have told so far."""
    hub: dict | None = None
    agents: dict = field(default_factory=dict)
    manager: bool = False
    gpus: tuple | None = None
    places: tuple = ()
    reading: tuple = ()
    missing: tuple = ()


# ---------------------------------------------------------------------------
# The list
# ---------------------------------------------------------------------------
size_of = lru_cache(maxsize=4096)(cell_len)     # the same pieces return in every picture


def head(text, width):
    """As much of the text as fits."""
    out = []
    for part, size in _clusters(text):
        if size > width:
            break
        out.append(part)
        width -= size
    return "".join(out)


@lru_cache(maxsize=2048)
def cut(text, width):
    """TEHarness's cut: whole text, or as much as fits with an ellipsis."""
    text = safe(text)
    if width <= 0:
        return ""
    return text if cell_len(text) <= width else head(text, max(1, width - 1)) + "…"


def _plain(value):
    return re.sub("[^a-z0-9]", "", str(value or "").lower())


def model_names(name):
    """Write a model ID the way TEHarness labels it."""
    base, bracket, extra = name.partition("[")
    words, number = [], False
    for word in base.rsplit("/", 1)[-1].split("-"):
        digits = re.fullmatch(r"\d{1,2}", word) is not None
        if digits and number:
            words[-1] += "." + word
        else:
            words.append("GPT" if word == "gpt" else word[:1].upper() + word[1:])
        number = digits
    if len(words) > 1 and words[0] == "GPT":
        words[:2] = ["GPT-" + words[1]]
    if bracket:
        words.append(bracket + extra)
    label = " ".join(words) or name
    short = label
    if words[:1] == ["Claude"] and len(words) > 1:
        short = " ".join(words[1:])
    elif words[:1] == ["Gemini"]:
        short = " ".join(["Gem", *words[1:]])
    return label, short


def _agent_models(vendor, rows):
    """The agent's own menu in the shape of a hub's model list."""
    models = {}
    for row in rows or ():
        name, efforts = row.name, tuple(row.efforts)
        level = _LEVEL_END.match(name) if vendor == "antigravity" and not efforts else None
        if level:                            # one row per model, its levels are efforts
            name, efforts = level[1], (*models.get(level[1], {}).get("efforts", ()), level[2])
        label, short = model_names(name)
        models[name] = dict(id=name, label=label, short=short, efforts=tuple(dict.fromkeys(efforts)),
                            defaultEffort=row.default_effort)
    return list(models.values())


def _agent_state(agent, name):
    """(note, reason, again) for an agent that cannot answer here."""
    if agent is None:
        return "", "", False
    if not agent.installed:
        return "not installed", f"{name} is not installed on this computer.", False
    if agent.sign_in == "missing":
        return "not signed in", "No sign-in found. Enter again switches anyway.", True
    return "", "", False


def _current_model(models, here, rows):
    """(row, name) of the running agent. Without a chosen model it is the agent's own default."""
    name = here.model or next((row.name for row in rows or () if row.default), "")
    name = next((row.name for row in rows or () if name and row.alias == name), name)
    level = _LEVEL_END.match(name) if here.vendor == "antigravity" else None
    for wanted in (name, level[1] if level else ""):
        for row in models:
            if wanted and wanted in (row["id"], row["label"]):
                return row["id"], name
    return "", name


def _vendor_rows(vendor, seen, here, group):
    data = ((seen.hub or {}).get("providers") or {}).get(vendor) or {}
    agent, short, name = VENDORS.get(vendor, ("", vendor[:4].upper(), vendor))
    state = seen.agents.get(agent)
    if not data and state is not None and state.command == "gemini":
        short, name = "GEM", "Gemini CLI"
    short, name = data.get("short") or short, data.get("name") or name
    note, reason, again = _agent_state(state, name)
    if not agent:
        note, reason = "in TEHarness", f"{name} runs only in TEHarness."
    own = state.rows if state else ()
    models = list(data.get("models") or _agent_models(vendor, own))
    mine = here.kind == "agent" and here.vendor == vendor
    current, running = _current_model(models, here, own) if mine else ("", "")
    if running and not current:
        label, brief = model_names(running)
        models.append(dict(id=running, label=label, short=brief, efforts=()))
        current = running
    if not models:
        # One row stands for the agent until its models are known.
        models = [dict(id="", label=name, short=short, efforts=())]
        if not note:
            busy = vendor in seen.reading or "TEHarness" in seen.reading
            note, again = "reading…" if busy else "no list", True
            reason = f"No model list{' yet' if busy else ''}. Enter again uses its default."
    for row in models:
        efforts = row.get("efforts")
        yield Choice(f"{vendor}::{row['id']}", vendor, name, short, row["id"], row["label"],
                     row.get("short") or row["label"], LEVELS if efforts is None else tuple(efforts),
                     row.get("defaultEffort") or "", group=group,
                     current=mine and row["id"] == current, note="" if mine else note,
                     reason="" if mine else reason, again=again, target=("agent", agent))


def address(url):
    """(host, port, path) of a model address, or None when it is not usable."""
    try:
        parts = urlsplit(str(url or "").strip())
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
        return None
    return parts.hostname.lower(), port, parts.path.rstrip("/") or "/v1"


def gpu_slot(url):
    where = address(url)
    if where and where[0] in (*LOOPBACK, "0.0.0.0"):
        return GPU_PORTS.get(where[1])
    return None


def same_place(a, b):
    a, b = address(a), address(b)
    if a and b and a[0] in LOOPBACK and b[0] in LOOPBACK:
        return a[1:] == b[1:]
    return a is not None and a == b


def gpu_name(slot):
    return "Desktop" if slot == 0 else f"Colab {slot}"


def _gpu_state(seen, slot, here):
    """(note, reason, again, model) of one GPU slot. Unknown is not a refusal."""
    name = gpu_name(slot)
    if here.kind == "gpu" and here.slot == slot:
        return "", "", False, here.model
    if not seen.manager:
        return "no manager", f"Enter again tries the private address of {name}.", True, ""
    row = next((g for g in seen.gpus or () if g.get("slot") == slot), None)
    if row is None and seen.gpus is None:
        return "", "", False, ""
    row = row or {}
    model = str(row.get("model") or "")
    if not row.get("active"):
        return "GPU off", f"{name} is off. Use instance-manager to start it.", False, model
    if row.get("starting"):
        return "starting", f"{name} is still starting. Try again in a moment.", False, model
    if not row.get("healthy"):
        return "reconnecting", f"{name} does not answer. Try again in a moment.", False, model
    used, places = row.get("used"), row.get("places")
    if type(used) is int and type(places) is int and used >= places and slot != here.parked:
        # Desktop shares its places. On Colab joining could push another window out.
        taken = f"{name} is full." if places > 1 else f"Another window uses {name}."
        return f"{used}/{places} in use", taken + (" Enter again joins anyway." if slot == 0 else ""), slot == 0, model
    return "", "", False, model


def _gpu_row(key, label, model, group, seen, slot, here, **row):
    note, reason, again, running = _gpu_state(seen, slot, here)
    return _custom(key, label, model or running, group, note=note, reason=reason, again=again,
                   target=("gpu", slot), current=here.kind == "gpu" and here.slot == slot, **row)


def gpu_row(slot, seen, here):
    """A GPU named directly. It may not be in the list yet."""
    return _gpu_row(f"gpu-{slot}", gpu_name(slot), "", 0, seen, slot, here)


def _custom(key, label, model, group, *, kind="api-key", badge="Local", **state):
    same = label and (not _plain(model) or _plain(label) == _plain(model))
    return Choice(f"custom::{key}", "custom", label or key, badge, model,
                  label if same else f"{label or key} · {model}", cut(label or model or key, 14),
                  () if kind == "custom-cli" else LEVELS, kind=kind, group=group, **state)


def _hub_custom(entry, seen, here, group):
    key, kind = entry["id"], entry.get("kind") or "api-key"
    model = entry.get("model") or entry.get("command") or key
    label, url = entry.get("label") or "", entry.get("baseUrl") or ""
    where = address(url)
    local = kind != "custom-cli" and (str(entry.get("preset") or "").lower() == "local"
                                      or bool(where) and where[0] in (*LOOPBACK, "0.0.0.0"))
    badge = "CLI" if kind == "custom-cli" else "Local" if local else "API"
    row = dict(kind=kind, badge=badge)
    if kind == "custom-cli":
        return _custom(key, label, model, group, **row, note="in TEHarness",
                       reason=f"{label or key} runs only in TEHarness.")
    slot = gpu_slot(url)
    if slot is not None:
        return _gpu_row(key, label, model, group, seen, slot, here, **row)
    place = next((p for p in seen.places if p.get("id") == key and same_place(p.get("url"), url)), None)
    place = dict(place or {}, id=key, label=label, url=url, model=model)
    note = reason = ""
    if where is None or entry.get("protocol") == "anthropic":
        note, reason = "in TEHarness", f"{label or key} runs only in TEHarness."
    elif not place.get("has_key") and (entry.get("hasApiKey") and not local or place.get("denied")):
        note = "needs its key"
        reason = "Its key is in TEHarness. Add it to providers.json."
    elif place.get("up") is False:
        note, reason = "not running", f"Nothing answers at {url}."
    return _custom(key, label, model, group, **row, note=note, reason=reason, target=("endpoint", place),
                   current=here.kind == "endpoint" and here.model == model
                   and (here.entry == key or same_place(here.url, url)))


def _local_rows(seen, here, group):
    """TEHarness's own entries, then what this computer runs beside them."""
    rows = [_hub_custom(entry, seen, here, group) for entry in (seen.hub or {}).get("customProviders") or ()
            if entry.get("enabled") is not False and entry.get("id")]
    slots = {row.target[1] for row in rows if row.target[:1] == ("gpu",)}
    known = [(row.target[1].get("url"), row.model) for row in rows if row.target[:1] == ("endpoint",)]
    for place in seen.places:
        url, model = place.get("url") or "", place.get("model") or ""
        if place.get("hub") or gpu_slot(url) is not None or any(
                model == name and (same_place(url, old) or url == old) for old, name in known):
            continue
        known.append((url, model))
        kind = "rental" if place.get("kind") == "rental" else "endpoint"
        where, title = address(url), place.get("label") or url
        badge = "Local" if kind == "rental" or url.startswith("unix://") or where and where[0] in LOOPBACK else "API"
        mine = here.kind == kind and (same_place(here.url, url) or here.url == url != "") and here.model == model
        note, reason, again = "", "", False
        if mine:
            pass
        elif place.get("denied") and not place.get("has_key"):
            note, reason = "needs its key", f"Set the key of {title} in providers.json."
        elif place.get("needs_key") and not place.get("has_key"):
            name = (place.get("entry") or {}).get("api_key_env") or "its key"
            note, reason, again = "key not set", f"Set {name}. Enter again tries without it.", True
        elif place.get("up") is False:
            note, reason = "not running", f"{title} does not answer."
        rows.append(_custom(place.get("id") or url, place.get("label") or "", model, group, badge=badge,
                            note=note, reason=reason, again=again, target=(kind, place), current=mine))
    if here.kind in ("endpoint", "rental") and not any(row.current for row in rows):
        # Another model on a known server, or a server that has left the list.
        known = next((row for row in rows if row.target[:1] == (here.kind,) and (
            same_place(row.target[1]["url"], here.url) or here.entry and row.target[1].get("id") == here.entry)), None)
        place = dict(known.target[1] if known else {}, url=here.url, model=here.model)
        rows.append(_custom("running", known.name if known else urlsplit(here.url).netloc, here.model, group,
                            badge=known.badge if known else "API", target=(here.kind, place), current=True))
    running = [g for g in seen.gpus or () if g.get("active")]
    if here.kind == "gpu" and here.slot not in [g.get("slot") for g in running]:
        running.append(dict(slot=here.slot, active=True, model=here.model))
    for gpu in sorted(running, key=lambda g: g.get("slot") or 0):
        slot = gpu.get("slot")
        if slot not in slots:
            rows.append(_gpu_row(f"gpu-{slot}", gpu_name(slot), "", group, seen, slot, here))
    return rows


def build(seen, here):
    """Every row and group in the order of TEHarness."""
    hub = seen.hub or {}
    providers = hub.get("providers") or {}
    order = [v for v in hub.get("providerPriority") or () if v in ORDER or v in providers and v != "teci"]
    rows, groups = [], []
    for vendor in dict.fromkeys((*order, *ORDER)):
        found = list(_vendor_rows(vendor, seen, here, len(groups)))
        groups.append(Group(vendor, vendor, found[0].badge, found[0].name, len(rows)))
        rows += found
    te = hub.get("te") or {}
    note, reason = ("", "") if seen.manager else (
        "not installed", "Instance Manager is not installed on this computer.")
    entry = next((c for c in te.get("choices") or () if c.get("id") == "instance-manager"), {})
    groups.append(Group("te", "te", "TE", te.get("label") or "TE", len(rows)))
    rows.append(Choice("te::instance-manager", "te", "TE", "TE", "instance-manager",
                       "instance-manager · Pick GPU → this chat", entry.get("label") or "instance-manager",
                       tuple(entry.get("efforts") or ("off", *LEVELS)), group=len(groups)-1,
                       current=here.kind == "gpu", note=note, reason=reason, target=("manager",)))
    local = _local_rows(seen, here, len(groups))
    if local:
        groups.append(Group("custom", "custom", "Local", "Local Models, Custom APIs & CLIs", len(rows)))
        rows += local
    return rows, groups


def matching(rows, query):
    words = query.lower().split()
    return [row for row in rows if all(
        word in f"{row.label} {row.short} {row.model} {row.vendor} {row.badge} {row.name}".lower()
        for word in words)]


def _of_vendor(row, word):
    vendor = WORDS.get(word, word)
    return row.vendor.startswith(vendor) or row.badge.lower() == word or word in row.name.lower()


def _by_model(rows, text):
    """(row, effort). An exact model wins over a part of another name."""
    if not text:
        return (rows[0], "") if rows else (None, "")
    for row in rows:
        if text in (row.model.lower(), row.label.lower(), row.short.lower()):
            return row, ""
    level = _LEVEL_END.match(text)
    if level:
        for row in rows:
            if row.vendor == "antigravity" and row.model.lower() == level[1]:
                return row, level[2] if not row.efforts or level[2] in row.efforts else ""
    for row in rows:
        if text in row.model.lower() or text in row.short.lower() or text in row.label.lower():
            return row, ""
    return None, ""


def named(row, text):
    """The text means this row itself and is not only a part of its name."""
    text = text.strip().lower()
    word = text.partition(":")[0]
    return (text in (row.model.lower(), row.label.lower(), row.short.lower()) or named_slot(text) is not None
            or WORDS.get(word, word) == row.vendor or word in (row.badge.lower(), row.name.lower()))


def named_slot(text):
    """The GPU slot in desktop, colab:2 or slot:2."""
    text = text.strip().lower()
    head, _, tail = text.partition(":")
    if text in ("desktop", "slot:0"):
        return 0
    return int(tail) if head in ("slot", "colab") and re.fullmatch("[1-8]", tail) else None


def find(rows, text, here):
    """The row meant by /model NAME, as in TEHarness, and an effort named with it."""
    text = text.strip().lower()
    head, colon, tail = text.partition(":")
    slot = named_slot(text)
    if slot is not None:
        return next((row for row in rows if row.target == ("gpu", slot)), None), ""
    if head == "custom" and tail:
        return next((row for row in rows if row.key.lower() == "custom::" + tail), None), ""
    exact = next((row for row in rows if text == row.model.lower() != ""), None)
    if colon and exact is None:
        return _by_model([row for row in rows if _of_vendor(row, head.strip())], tail.strip())
    own = [row for row in rows if here.kind == "agent" and row.vendor == here.vendor]
    for pool in (own, rows):
        row, effort = _by_model(pool, text)
        if row is not None:
            return row, effort
    return next((row for row in rows if _of_vendor(row, text)), None), ""


# ---------------------------------------------------------------------------
# The window
# ---------------------------------------------------------------------------
_TONES = {
    # name: dark, light, tokyo-night
    "modal": ((16, 16, 22), (255, 255, 255), (31, 34, 51)),
    "chosen": ((32, 32, 42), (234, 238, 246), (41, 46, 66)),
    "backdrop": ((4, 4, 6), (226, 230, 238), (16, 17, 25)),
    "shadow": ((3, 3, 5), (206, 211, 222), (16, 17, 25)),
    "pill": ((24, 24, 31), (236, 239, 245), (36, 40, 59)),
    "pill_low": ((16, 16, 21), (244, 246, 250), (28, 31, 46)),
    "chip": ((36, 36, 44), (226, 231, 240), (46, 54, 82)),
    "pointer": ((244, 244, 248), (17, 19, 24), (122, 162, 247)),
    "pointer_ink": ((12, 12, 14), (255, 255, 255), (26, 27, 38)),
    "field": ((11, 11, 15), (255, 255, 255), (22, 23, 34)),
    "head": ((20, 20, 26), (246, 247, 251), (36, 40, 59)),
    "white": ((255, 255, 255), (12, 12, 14), (192, 202, 245)),
    "cyan": ((86, 156, 255), (43, 111, 224), (125, 207, 255)),
    "mint": ((72, 224, 158), (15, 157, 107), (158, 206, 106)),
    "faded": ((82, 84, 96), (134, 142, 156), (120, 124, 153)),
    "edge": ((108, 110, 124), (120, 128, 144), (122, 162, 247)),
    "text": ((245, 246, 250), (12, 12, 14), (192, 202, 245)),
    "sub": ((196, 200, 212), (75, 82, 98), (169, 177, 214)),
    "muted": ((156, 163, 178), (107, 114, 128), (154, 165, 206)),
    "dim": ((134, 140, 156), (138, 146, 160), (120, 124, 153)),
    "rule": ((44, 46, 58), (224, 228, 236), (65, 72, 104)),
    "amber": ((245, 158, 11), (180, 83, 9), (224, 175, 104)),
    "thumb": ((118, 174, 255), (36, 98, 212), (122, 162, 247)),
    "thumb_back": ((24, 38, 66), (214, 228, 252), (36, 48, 82)),
    "match": ((122, 186, 255), (24, 82, 196), (158, 206, 106)),
    "match_back": ((22, 42, 74), (214, 230, 255), (43, 54, 84)),
    "key": ((34, 40, 58), (232, 236, 244), (43, 49, 74)),
    "claude": ((255, 146, 84), (217, 98, 43), (255, 158, 100)),
    "claude_back": ((52, 28, 14), (255, 237, 224), (56, 36, 26)),
    "codex": ((72, 224, 158), (15, 157, 107), (158, 206, 106)),
    "codex_back": ((16, 40, 31), (224, 247, 237), (28, 45, 38)),
    "antigravity": ((86, 156, 255), (43, 111, 224), (122, 162, 247)),
    "antigravity_back": ((16, 29, 50), (226, 238, 255), (34, 43, 68)),
    "grok": ((182, 124, 255), (124, 58, 237), (187, 154, 247)),
    "grok_back": ((35, 22, 54), (240, 232, 255), (43, 34, 70)),
}
THEMES = ("dark", "light", "tokyo-night")
KEYS = (("↑↓", "choose"), ("Enter", "switch"), ("Type", "filter"), ("←/→", "vendor"),
        ("PgUp/PgDn", "page"), ("Home/End", "first/last"))
HANDOFF = "Switching vendor resets session & hands off context · /model NAME"


def tones(theme):
    number = THEMES.index(theme) if theme in THEMES else 0
    return {name: colors[number] for name, colors in _TONES.items()}


def backdrop_style(theme):
    """Base colour of the rows behind the window."""
    shade = tones(theme)
    return "\033[0;22;38;2;{};{};{};48;2;{};{};{}m".format(*shade["faded"], *shade["backdrop"])


class Line:
    """One row of coloured text, measured in terminal cells."""

    def __init__(self, back):
        self.back, self.parts, self.width = back, [], 0

    def add(self, text, ink, back=None, bold=False):
        if text:
            self.parts.append((text, ink, back or self.back, bold))
            self.width += size_of(text)
        return self

    def join(self, other):
        self.parts += other.parts
        self.width += other.width
        return self

    def fitted(self, width, back=None):
        """Exactly this many cells. A cut row ends with an ellipsis."""
        out = Line(back or self.back)
        over = self.width > width
        if over and cell_len("".join(p[0] for p in self.parts).rstrip()) <= width:
            over = None                      # only trailing blanks run over
        room = width - 1 if over else width
        for text, ink, shade, bold in self.parts:
            size = size_of(text)
            out.add(text if size <= room else head(text, room), ink, shade, bold)
            room -= size
            if room <= 0:
                break
        if over and width > 0:
            out.add("…", out.parts[-1][1] if out.parts else (127, 127, 127))
        ink = out.parts[-1][1] if out.parts else (127, 127, 127)
        return out.add(" " * max(0, width - out.width), ink, back or self.back)

    def row(self, role="backdrop"):
        text, spans = "", []
        for part, ink, back, bold in self.parts:
            spans.append((len(text), len(text) + len(part), ("fgbg", ink, back, bold)))
            text += part
        return Row(text, role, spans=tuple(spans))


@lru_cache(maxsize=1024)
def cells(text, start, width):
    """A slice in terminal cells. Half of a wide character becomes a blank."""
    if text.isascii() and text.isprintable():
        return text[start:start + width].ljust(width)
    out, at = [], 0
    for part, size in _clusters(text):
        if at >= start + width:
            break
        if at >= start and at + size <= start + width:
            out.append(part)
        else:
            out.append(" " * max(0, min(at + size, start + width) - max(at, start)))
        at += size
    return "".join(out) + " " * max(0, width - max(0, min(at, start + width) - start))


def key_bar(pairs, width, shade):
    """Whole hints only. The least important one goes first, the way out stays."""
    pairs = list(pairs)
    while len(pairs) > 1 and sum(size_of(k + a) + 1 for k, a in pairs) + 3 * (len(pairs) - 1) > width:
        del pairs[-2]
    line = Line(shade["modal"])
    for i, (key, action) in enumerate(pairs):
        if i:
            line.add(" · ", shade["dim"])
        line.add(key, shade["text"], shade["key"], True).add(" " + action, shade["muted"])
    return line


def marked(text, query):
    """Character ranges of the typed words."""
    hits, low = set(), text.lower()
    for word in query.lower().split():
        at = low.find(word)
        while at >= 0:
            hits.update(range(at, at + len(word)))
            at = low.find(word, at + len(word))
    return hits


def step(key, index, count, height):
    """The movement keys shared by every TEHarness list, or None."""
    if count < 1:
        return None
    index = max(0, min(count - 1, index))
    page = max(3, height - 18)
    return {"UP": (index - 1) % count, "DOWN": (index + 1) % count,
            "PAGEUP": max(0, index - page), "PAGEDOWN": min(count - 1, index + page),
            "HOME": 0, "END": count - 1,
            "WHEEL_UP": max(0, index - 1), "WHEEL_DOWN": min(count - 1, index + 1)}.get(key)


@dataclass(frozen=True)
class Frame:
    """Where TEHarness puts a menu of this size."""
    left: int
    top: int
    width: int
    inner: int
    room: int
    pad: int
    info: bool

    @classmethod
    def fit(cls, w, h, count, fixed, info):
        width = min(w - 2, max(40, min(w - 6, 70)))
        show, keys = h >= 22, 2
        extra = info if show else 0
        clear, compact = h - 10 - fixed - keys - extra, max(4, h - 3) - fixed
        if count <= clear:
            room = max(1, clear)
        elif count <= compact - keys - extra:
            room = compact - keys - extra
        else:
            show, room = False, max(1, compact - keys)
        body, extra = fixed + max(1, min(count, room)), info if show else 0
        if body + keys + extra > max(4, h - 3):
            show, extra = False, 0
        pad = 0 if body + keys + extra + 4 > h - 6 else 1
        height = body + keys + extra + 2 + 2 * pad
        free = h - 5
        top = max(1, (free - height) // 2 + 1) if height <= free else max(1, (h - height) // 2)
        return cls(max(1, (w - width) // 2), top, width, width - 4, room, pad, show)


class ModelWindow:
    """The open window: filter text, chosen row and layout. It never changes the chat."""

    def __init__(self, source, name="This chat"):
        self.source, self.name = source, name    # source() returns (seen, here)
        self.query, self.index, self.chosen = "", 0, None
        self.moved = False
        self.message = ""
        self.confirm = ""
        self.hits, self.box, self.height = {}, None, 24

    def state(self):
        seen, here = self.source()
        rows, groups = build(seen, here)
        shown = matching(rows, self.query)
        keys = [row.key for row in shown]
        if not self.moved and not self.query:
            first = next((i for i, row in enumerate(shown) if row.current), None)
            if first is None:
                first = next((i for i, row in enumerate(shown)
                              if here.kind == "agent" and row.vendor == here.vendor), 0)
            self.index = first
        elif self.chosen in keys:
            self.index = keys.index(self.chosen)
        self.index = max(0, min(len(shown) - 1, self.index))
        self.chosen = keys[self.index] if keys else None
        return seen, here, rows, groups, shown

    def select(self, shown, index):
        self.index, self.chosen, self.moved = index, shown[index].key, True
        self.message = self.confirm = ""

    def type(self, text):
        self.query, self.index, self.chosen, self.moved = text, 0, None, True
        self.message = self.confirm = ""

    def key(self, key):
        """("close",), ("choose", row) or None while the window stays."""
        _, _, _, groups, shown = self.state()
        moved = step(key, self.index, len(shown), self.height)
        if moved is not None:
            self.select(shown, moved)
        elif key in ("LEFT", "RIGHT", "TAB", "SHIFT_TAB"):
            back = key in ("LEFT", "SHIFT_TAB")
            if not self.query and shown:
                at = shown[self.index].group + (-1 if back else 1)
                self.select(shown, groups[at % len(groups)].start)
            elif shown and key in ("TAB", "SHIFT_TAB"):
                self.select(shown, (self.index + (-1 if back else 1)) % len(shown))
        elif key == "CTRL_U":
            self.type("")
        elif key == "BACKSPACE":
            self.type(self.query[:cursor_step(self.query, len(self.query), -1)])
        elif key == "ESC" and self.query:
            self.type("")
        elif key in ("ESC", "ALT_M", "CTRL_C"):
            return ("close",)
        elif key == "ENTER":
            if shown:
                return self.choose(shown[self.index])
        elif input_char(key):
            self.type(self.query + key)

    def choose(self, row):
        """A row that cannot be used says why and leaves the window open."""
        if row.current and row.target != ("manager",):
            return ("close",)
        if row.note and not (row.again and self.confirm == row.key):
            self.chosen, self.moved = row.key, True
            self.message, self.confirm = row.reason, row.key if row.again else ""
            return None
        return ("choose", row)

    def pointer(self, button, x, y):
        if button in (64, 65):
            _, _, _, _, shown = self.state()
            if shown:
                self.select(shown, step("WHEEL_UP" if button == 64 else "WHEEL_DOWN",
                                        self.index, len(shown), self.height))
        elif button == 0:
            row = self.hits.get(y - 1)
            left, top, width, height = self.box or (0, 0, 0, 0)
            inside = left < x <= left + width and top < y <= top + height
            if row is not None and left + 2 < x <= left + width - 2:
                return self.choose(row)
            if not inside:
                return ("close",)
        return None

    # -- drawing -----------------------------------------------------------
    def heading(self, here, groups, tail, inner, shade):
        group = next((g for g in groups if here.kind == "agent" and g.vendor == here.vendor), None)
        line = Line(shade["modal"]).add("Lead: ", shade["sub"])
        line.add(cut(self.name, max(12, inner - 34)), shade["white"], bold=True).add("  ", shade["sub"])
        line.add("● " + (group.short if group else "API"), shade.get(here.vendor, shade["white"]), bold=True)
        if line.width + cell_len(tail) <= inner:
            line.add(tail, shade["muted"])
        return line

    def item(self, row, chosen, inner, shade):
        back = shade["chosen"] if chosen else shade["modal"]
        line = Line(back)
        if chosen:
            line.add(" ▸ ", shade["pointer_ink"], shade["pointer"], True)
        else:
            line.add("   ", shade["text"])
        dot = {"custom-cli": "▸", "api-key": "◆"}.get(row.kind, "●")
        line.add(f"{dot} {row.badge:<4}", shade.get(row.vendor, shade["white"]), bold=True)
        line.add(" ", shade["text"])
        wide = inner >= 52
        width = max(16, min(26, inner - 34)) if wide else max(10, min(26, inner - 20))
        tag = "✓ Active" if row.current else row.note
        if tag and not row.current:
            # The reason stays readable. TEHarness has no such column.
            used = line.width + width + 1 + (16 if wide else 0)
            width = max(10, width - max(0, used + cell_len(tag) - inner))
        self._words(line, row.label, width, shade["white"] if chosen else shade["text"], back, chosen, shade)
        line.add(" ", shade["text"])
        if wide:
            line.add(" ", shade["sub"], shade["pill"])
            self._words(line, row.short, 13, shade["white"] if chosen else shade["sub"], shade["pill"], False, shade)
            line.add(" ", shade["sub"], shade["pill"]).add(" ", shade["text"])
        if row.current:
            line.add(tag, shade["mint"], bold=True)
        elif tag:
            line.add(tag, shade["muted"])
        return line

    def _words(self, line, text, width, ink, back, bold, shade):
        text = cut(text, width)
        text += " " * max(0, width - size_of(text))
        hits, at = marked(text, self.query), 0
        while at < len(text):
            end = at + 1
            while end < len(text) and (end in hits) == (at in hits):
                end += 1
            if at in hits:
                line.add(text[at:end], shade["match"], shade["match_back"], True)
            else:
                line.add(text[at:end], ink, back, bold)
            at = end

    def title(self, seen, shown, rows, inner, shade):
        line = Line(shade["head"]).add(cut("◈ SWITCH LEAD MODEL", inner), shade["white"], bold=True)
        right = f"{len(shown)}/{len(rows)} matched" if self.query else (
            f"{self.index+1}/{len(shown)}" if shown else "")
        for text in (("reading… · " if seen.reading else "") + right, right):
            gap = inner - line.width - cell_len(text)
            if text and gap >= 2:
                line.add(" " * gap, shade["sub"]).add(text, shade["sub"])
                break
        return line.fitted(inner)

    def field(self, inner, shade):
        width = max(16, inner - 12)
        line = Line(shade["modal"]).add("⌕ ", shade["cyan"]).add("Filter ", shade["sub"])
        box = Line(shade["field"])
        if self.query:
            box.add(cut(self.query, width - 1), shade["white"], bold=True).add("▏", shade["cyan"], bold=True)
        else:
            box.add(cut("Type to filter models or vendors…", width), shade["muted"])
        return line.add(" ", shade["text"], shade["field"]).join(box.fitted(width))

    def draw(self, behind, w, h, theme):
        """Rows of the whole screen: the window over the dimmed chat."""
        shade = tones(theme)
        self.height = h
        seen, here, rows, groups, shown = self.state()
        self.hits = {}
        missing = " · ".join(seen.missing)
        if h < 14 or w < 34:
            return self.compact(w, h, seen, shown, rows, shade)
        frame = Frame.fit(w, h, len(shown), 6, 2 if missing else 1)
        inner = frame.inner
        rule = Line(shade["modal"]).add("─" * inner, shade["rule"])
        note = Line(shade["modal"]).add(cut(self.message or HANDOFF, inner),
                                        shade["amber" if self.message else "muted"])
        if self.message and not frame.info:
            head = note
        else:
            head = self.heading(here, groups, " · " + missing if missing and not frame.info
                                else " → cross-vendor handoff", inner, shade)
        pills = Line(shade["modal"])
        for number, group in enumerate(groups):
            if number:
                pills.add(" ", shade["muted"])
            if shown and shown[self.index].group == number:
                pills.add(f" ● {group.short} ", shade.get(group.vendor, shade["white"]),
                          shade.get(group.vendor + "_back", shade["chip"]), True)
            else:
                pills.add(f" {group.short} ", shade["muted"], shade["pill_low"])
        body = [self.title(seen, shown, rows, inner, shade), rule, head, pills, self.field(inner, shade), rule]
        size = max(1, min(len(shown), frame.room))
        start = max(0, min(len(shown) - size, self.index - size // 2))
        first = frame.top + 1 + frame.pad + len(body)
        if shown:
            for at, row in enumerate(shown[start:start + size]):
                body.append(self.item(row, start + at == self.index, inner, shade))
                self.hits[first + at] = row
        else:
            body.append(Line(shade["modal"]).add(
                f'  No matching models for "{cut(self.query, max(10, inner - 32))}" (Esc clears filter)', shade["muted"]))
        listed = len(body)
        body.append(rule)
        if frame.info:
            body.append(note)
            if missing:
                body.append(Line(shade["modal"]).add(cut(missing, inner), shade["muted"]))
        body.append(key_bar([*KEYS, ("Esc", "clear filter" if self.query else "close")], inner, shade))
        thumb = self.thumb(listed - 2, len(shown), start, size)
        box = [Line(shade["modal"]).add("╭━", shade["cyan"], bold=True).add("─" * (frame.width - 4), shade["edge"])
               .add("━╮", shade["cyan"], bold=True)]
        blank = Line(shade["modal"]).add("│" + " " * (frame.width - 2) + "│", shade["edge"])
        box += [blank] * frame.pad
        for at, line in enumerate(body):
            side = Line(shade["modal"]).add("│ ", shade["edge"]).join(line.fitted(inner, line.back))
            side.add(" ", shade["edge"])
            if at - 2 in thumb:
                side.add("│", shade["thumb"], shade["thumb_back"], True)
            else:
                side.add("│", shade["edge"])
            box.append(side)
        box += [blank] * frame.pad
        box.append(Line(shade["modal"]).add("╰" + "─" * (frame.width - 2) + "╯", shade["edge"]))
        self.box = (frame.left, frame.top, frame.width, len(box))
        return self.place(behind, box, frame, w, h, shade)

    @staticmethod
    def thumb(track, total, start, size):
        """Rows of the right border that carry the scroll mark."""
        track = max(1, track)
        if total <= size:
            return ()
        length = max(1, min(track, int(size / total * track + .5)))
        at = int(max(0, min(1, start / max(1, total - size))) * (track - length) + .5)
        return range(at, at + length)

    @staticmethod
    def place(behind, box, frame, w, h, shade):
        texts = [row.text for row in behind[:h]] + [""] * (h - len(behind))
        side = max(0, min(2, w - frame.left - frame.width))
        out = []
        for y, text in enumerate(texts):
            line = Line(shade["backdrop"])
            at = y - frame.top
            if 0 <= at < len(box):
                line.add(cells(text, 0, frame.left), shade["faded"]).join(box[at])
                line.add(" " * side, shade["faded"], shade["shadow"])
                after = frame.left + frame.width + side
                line.add(cells(text, after, w - after), shade["faded"])
            elif at == len(box):
                start = min(w, frame.left + 2)
                end = min(w, start + frame.width)
                line.add(cells(text, 0, start), shade["faded"]).add(" " * (end - start), shade["faded"], shade["shadow"])
                line.add(cells(text, end, w - end), shade["faded"])
            else:
                line.add(cells(text, 0, w), shade["faded"])
            out.append(line.row())
        return out

    def compact(self, w, h, seen, shown, rows, shade):
        """A very small terminal keeps the filter and the list."""
        inner = max(1, w)
        out = [self.title(seen, shown, rows, inner, shade)] if h > 2 else []
        if h > 3:
            out.append(Line(shade["modal"]).add("⌕ ", shade["cyan"]).add(
                cut(self.query or "Type to filter", max(1, inner - 3)), shade["white" if self.query else "muted"]))
        foot = [Line(shade["modal"]).add(cut(self.message, inner), shade["amber"])] if self.message and h > 5 else []
        if h > 6:
            foot.append(key_bar((("↑↓", "choose"), ("Enter", "switch"), ("Esc", "close")), inner, shade))
        size = max(1, h - len(out) - len(foot))
        start = max(0, min(len(shown) - size, self.index - size // 2))
        for at, row in enumerate(shown[start:start + size]):
            self.hits[len(out)] = row
            out.append(self.item(row, start + at == self.index, inner, shade))
        self.box = (0, 0, w, h)
        blank = Line(shade["modal"])
        out += [blank] * (h - len(out) - len(foot)) + foot
        return [line.fitted(inner, line.back).row() for line in out[:h]]

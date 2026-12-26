"""Keyboard-first TESolo J-Lens. Render the same rows in a PTY and in plain text tests."""
from __future__ import annotations

import json
import math
import os
import re
import shutil
import sys
try:
    import termios
except ImportError:
    termios = None
import time
try:
    import tty
except ImportError:
    tty = None
from dataclasses import dataclass, field
from pathlib import Path

from tesolo_cells import cell_len, chop_cells, cursor_step, input_char, set_cell_size, tail_cells

from tesolo_lens_help import ACTIONS, PAGES, TOPICS
from tesolo_lens_controls import RECIPES, SCOPES, HOOK_PHASES, recipe_action
from tesolo_lens_live import LiveSession, Snapshot, identity, matches, observed, phase_name


def _load_design():
    import runpy
    packaged=Path(__file__).resolve().with_name("tesolo_design.py")
    if packaged.is_file():
        return runpy.run_path(str(packaged))
    path = Path(__file__).resolve().parents[1] / "te-commands-unified/core/terminal_design.py"
    if not path.is_file():
        path = Path(__file__).resolve().with_name("tesolo_design.py")
    return runpy.run_path(str(path))


def _roles(colors):
    roles = dict(bg="base", card="panel", bar="raised", focus="focus", accent="blue",
                 text="ink", muted="dim", good="good", warn="warn", bad="bad", tag="pink",
                 pill="button", ink="button_ink")
    out = {k: colors[v].lstrip("#") for k,v in roles.items()}
    out["user_bg"] = colors.get("user_bg", colors["focus"]).lstrip("#")
    out["chat_bg"] = colors.get("chat_bg", colors["panel"]).lstrip("#")
    return out


_design = _load_design()
DARK, LIGHT, TOKYO_NIGHT = (
    _roles(_design["DARK"]),
    _roles(_design["LIGHT"]),
    _roles(_design["TOKYO_NIGHT"]),
)


# Each field has a title, parser prefix, example, and short in-context instruction.
FIELDS = {
    "gap": ("Set a minimum J score gap", "gap ", "ocean forest 1 5%", "Enter A, B, a minimum A − B score and a cap as a fraction of the residual norm."),
    "edit": ("Edit concepts", "edit ", "+ocean -forest 5%", "Use + to boost, − to suppress. Default strength is 5%."),
    "watch": ("Pin words", "pin ", "ocean forest  or  #271", "Replace manual pins. Submit an empty list to clear."),
    "steer": ("Contrast examples", "steer ", "clear // vague 5%", "Separate prompts with //. Up to 64 tokens each."),
    "jump": ("Layer number", "layer ", "16", "Use a zero-based index. Clear active edits first."),
    "probe": ("Separate prompt", "inspect ", "A quiet stretch of coast", "Measure a separate prompt on a spare slot."),
    "command": ("Vector command", "", "scale ID 3%  or  preset save NAME", "Run a live command without the /jlens prefix."),
    "trigger": ("After an accepted token", "", "check  or  #271", "Use one exact token. Clear with Ctrl+U for an immediate start."),
    "hookgap": ("Set the J score target", "", "ocean forest 1", "Enter A, B and minimum score A − B. The strength limits each correction."),
    "save": ("Save preset", "preset save ", "balanced", "Save this bank for this chat, checkpoint and layer."),
    "scale": ("Set strength", "", "3%  or  0.03", "Enter a percentage or fraction of the pre-edit norm."),
}
SHORTCUTS = {"e": "edit", "p": "watch", "s": "steer", "l": "jump", "i": "probe", "v": "command", "k":"gap",
             "f": "fit", "c": "clear", "g": "presets", "u": "undo", "a": "compare", "z":"depth", "b":"hooks"}
PAGE_NAMES = [p.lower() for p in PAGES]
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]")


def safe(value):
    return CONTROL.sub(" ", str(value))


def spell(token,tid=None):
    if tid is not None and "\ufffd" in str(token):
        return f"#{tid}"
    return safe(str(token).replace(" ", "·").replace("\n", "↵").replace("\t", "⇥").replace("\r", "␍")) or "∅"


def fit(text, width):
    text = safe(text)
    if width <= 0:
        return ""
    return text if cell_len(text) <= width else set_cell_size(text, width - 1) + "…"


def padded(text, width):
    return set_cell_size(fit(text, width), max(0, width))


def wrap(text, width):
    width = max(2, width)
    result, line = [], ""
    for word in safe(text).split():
        if line and cell_len(line) + cell_len(word) + 1 > width:
            result.append(line)
            line = ""
        if cell_len(word) > width:
            parts = chop_cells(word, width)
            result.extend(parts[:-1])
            word = parts[-1]
        line = line + " " + word if line else word
    return result + [line]


def first_fit(width, *texts):
    return next((s for s in texts if cell_len(s) <= width), fit(texts[-1], width))


def compact(parts, width, join="  ·  "):
    text = ""
    for part in filter(None, parts):
        trial = text + (join if text else "") + part
        if cell_len(trial) <= width:
            text = trial
    return text


def amount(x, digits=1):
    if x is None:
        return "—"
    return f"{x * 100:.{digits}f}".rstrip("0").rstrip(".") + "%" if digits else f"{x:.0%}"


def delta(value):
    return f"{value:+.3f}" if value is not None else "—"


def mass_text(value):
    if value is None:
        return "—"
    if value == 0:
        return "0%"
    if abs(value) < .00001:
        return f"{value*100:.1e}%".replace("e-0", "e-")
    return f"{value*100:.3g}%"


def gap_line(result,w):
    state = "cap reached" if result["limited"] else "already met" if not result["fraction"] else "adjusted"
    return compact([f"J gap {delta(result['before'])} → {delta(result['after'])}",state,
                    "target "+delta(result["target"]),f"used {amount(result['fraction'],2)} of norm"],w)


def head_lines(report):
    r = report["test"]
    yield f"Added {report['added']} clean decisions to a baseline of {report['previous']}."
    yield f"Checked on {r['contexts']} separate contexts and {r['probes']} directions."
    yield f"Relative Jacobian error    {amount(r['old_jacobian'],2)} → {amount(r['new_jacobian'],2)}"
    yield f"Relative logit error    {amount(r['old_logits'],2)} → {amount(r['new_logits'],2)}"
    yield "These results describe the calibration run. Clean decisions continue to update the lens."


def intervention_lines(report):
    yield (f"Signed edits moved {report['positive']} of {report['n']} pairs in the intended direction. "
           f"{report['beats']} beat the size of a random control.")
    yield (f"Median gap change    {delta(report['median'])} logits   ·   "
           f"median absolute control {report['median_control']:.3f}")
    if "increasing" in report:
        yield f"Gap increased at every step for {report['increasing']}/{report['n']} pairs at 0%, 5%, 10% and 20%."
    yield (f"Measured at ±5% on {report['min_tokens']}–{report['max_tokens']} token contexts. "
           "Each control used the same activation and length along a random perpendicular direction.")


def recall_lines(report):
    yield (f"Readout for “{report['target']}” on {report['pairs']} matched prompt pairs. Each pair changes only "
           "the word the model was asked to keep in mind.")
    yield (f"AUC    {report['auc']:.3f}   ·   95% paired bootstrap range "
           f"{report['lo']:.3f} to {report['hi']:.3f}")
    yield (f"Greater J mass within {amount(report['paired'])} of pairs   ·   "
           f"Top 10 on {report['top10']}/{report['pairs']} target prompts")
    yield f"Median J rank    target {report['median_rank']:,.1f}   ·   other word {report['foil_rank']:,.1f}"
    yield ("AUC compares target mass on a random target prompt and a random foil prompt. "
           "0.5 is chance. This tests one word in these prompts. It cannot establish the model’s intent.")


def binding_lines(report):
    yield ("Both words stay in the same positions. Only “first” or “second” changes in the "
           "instruction to keep a word in mind. Does the relative score move toward that word?")
    yield (f"Lens    {report['positive']}/{report['pairs']} shifted correctly   ·   "
           f"{report['ties']} ties   ·   median shift {delta(report['median'])} logits")
    yield (f"Success with half credit for ties    {amount(report['fraction'])}   ·   "
           f"95% paired bootstrap range {amount(report['lo'])} to {amount(report['hi'])}")
    native = report['native']
    yield (f"Reconstructed model output    {native['positive']}/{native['pairs']} shifted correctly   ·   "
           f"median shift {delta(native['median'])} logits")
    yield "The score is the first word’s logit minus the second’s. A shift need not change the top token."


def validation_lines(report):
    using_prior = report.get("estimator") == "head_prior_v1"
    if report.get("provisional"):
        yield "Weak signal. Shrinkage reduced error, but this layer failed the prediction checks."
    yield ("Regularized with clean head observations" if using_prior else "Measured columns only")
    yield (f"Paired probes    {report['train_pairs']} training   ·   "
           f"{report['dev_pairs']} tuning   ·   {report['test_pairs']} held out")
    yield (f"Direction cosine    {delta(report.get('cosine'))} overall   ·   "
           f"{delta(report.get('now_cosine'))} now   ·   {delta(report.get('future_cosine'))} later")
    yield (f"Relative logit error    {amount(report.get('logit_error'),2)}"
           f"   ·   columns alone {amount(report.get('raw_logit_error'),2)}")
    if "now_logit_error" in report:
        yield (f"Logit error by position    {amount(report.get('now_logit_error'),2)} now   ·   "
               f"{amount(report.get('future_logit_error'),2)} later")
        if (report.get("future_logit_error") or 0.)>=1:
            yield "Later decisions are weak. Predicting no change matched or beat these scores."
    if using_prior:
        yield f"Head scale    {report['scale']:.4f}   ·   prior weight k = {report['penalty']:g}"
        if report.get("fit_method")=="layer_least_squares":
            yield "The scale was fitted on this layer’s tuning directions by least squares."
    yield "These are test results at calibration time. The estimates keep updating during use."


def dose_lines(report):
    yield (f"Added the “{report['target']}” direction at {report['n']} two-token decisions. "
           f"One dose is 5% of this layer’s mean activation norm ({report['unit']:.3f}).")
    for key,label in (("lens","J mass"),("output","Output mass")):
        r=report[key]
        path=" → ".join(mass_text(p) for p in r["target"]["mean"])
        yield f"{label} at 0%, 5%, 10% and 20%    {path}"
        yield (f"Strictly increasing at the three nonzero doses on {r['target']['strictly']}/{report['n']} prompts. "
               f"Beat an orthogonal control on {', '.join(str(i) for i in r['beats'])} prompts respectively.")
    yield ("The J score uses the linear map. Output mass uses the decoder’s measured downstream "
           "activation and the full output matrix, before sampling. This is a one-word test.")


def by_id(frame):
    indexed = {}
    for name in ("decoder_top","atoms","candidates","watched"):
        for entry in frame.get(name,()):
            indexed.setdefault(entry["id"],{}).update(entry)
    return indexed


def contrast_stats(frame, left, right):
    """Compute group contrasts only where each exact token was measured."""
    rows = by_id(frame)
    if not left or not right or any("score" not in rows.get(i,{}) for i in (*left,*right)):
        return {}
    def mean(ids, name):
        return sum(rows[i][name] for i in ids) / len(ids)
    def log_mean_exp(ids):
        peak = max(rows[i]["score"] for i in ids)
        return peak + math.log(sum(math.exp(rows[i]["score"]-peak) for i in ids) / len(ids))
    out = {"log_ratio": log_mean_exp(left) - log_mean_exp(right)}
    for name in ("lens_probability","logit_delta","predicted_delta","coefficient"):
        if all(name in rows[i] for i in (*left, *right)):
            out[name] = (mean(left,name) - mean(right,name)) * (len(left) if name=="lens_probability" else 1)
    return out


def choices(frame, mode):
    indexed = by_id(frame)
    if mode == 2:
        return [indexed[a["id"]] for a in frame.get("decoder_top", [])]
    if mode == 1:
        return sorted((a for a in indexed.values() if "score" in a and "coefficient" in a), key=lambda a: -a["score"])
    watched = [a["id"] for a in frame.get("watched", [])]
    positive = sorted((a for a in indexed.values() if a.get("coefficient", 0) > 0 and a["id"] not in watched),
                      key=lambda a: -a["coefficient"])
    return [indexed[i] for i in watched] + positive


def trend(recent, frame, tid, width):
    """A missing sample is a gap, never a zero."""
    data = [by_id(x).get(tid, {}).get("coefficient") for x in recent
            if x["completion"] == frame["completion"] and x["layer"] == frame["layer"]
            and x["position"] <= frame["position"]][-max(1, width):]
    peak = max([v for v in data if v is not None] + [1.e-9])
    return "".join("·" if v is None else "▁▂▃▄▅▆▇█"[min(7, round(7 * v / peak))] for v in data)


@dataclass
class Row:
    text: str = ""
    role: str = "text"
    target: str = ""
    value: object = None
    spans: tuple = ()


def shift_spans(spans, offset=0, limit=None):
    """Shift (start, end, spec) character spans by offset and clamp to [0, limit]."""
    if not spans:
        return ()
    out = []
    for start, end, spec in spans:
        a = start + offset
        b = end + offset
        if limit is not None:
            if a >= limit:
                continue
            b = min(b, limit)
        if a < 0:
            a = 0
        if b > a:
            out.append((a, b, spec))
    return tuple(out)


def keycap_spans(text):
    """Identify shortcut keycap tokens in hint strips without altering plain text."""
    if not text:
        return ()
    spans = []
    pat = re.compile(
        r"(?:^|(?<=  ))((?:Ctrl|Alt|Shift)\+[A-Za-z0-9]|PgUp|PgDn|Home|End|Esc|Enter|Tab|Space|F[1-9]|"
        r"↑↓|←→|↵|\+/−|/[a-z][a-z0-9._-]*|[A-Z0-9?])(?=(?:  | [A-Za-z/]))"
    )
    for m in pat.finditer(text):
        spans.append((m.start(1), m.end(1), "keycap"))
    return tuple(spans)


def _trend_spans(text, offset):
    """Color ▁▂▃▄▅▆▇█ trend bars by vertical intensity using theme-adaptive wake ramp."""
    levels = "▁▂▃▄▅▆▇█"
    spans = []
    for i, ch in enumerate(text):
        pos = levels.find(ch)
        if pos >= 0:
            spans.append((offset + i, offset + i + 1, ("grad", pos / 7.0, "wake")))
        elif ch == "·":
            spans.append((offset + i, offset + i + 1, "dim"))
    return spans


def _frac_bar_with_spans(ratio, width, offset, tone="cobalt"):
    """Build an 8-step fractional block bar with theme-adaptive gradient spans."""
    subs = _design["SUB_BLOCKS"]
    w = max(1, int(width))
    clamped = max(0.0, min(1.0, float(ratio or 0.0)))
    units = round(clamped * w * 8)
    full, rem = divmod(units, 8)
    chars = []
    spans = []
    for i in range(w):
        if i < full:
            chars.append("█")
            spans.append((offset + i, offset + i + 1, ("grad", 1.0 if w <= 1 else i / (w - 1), tone)))
        elif i == full and rem > 0:
            chars.append(subs[rem])
            spans.append((offset + i, offset + i + 1, ("grad", 1.0 if w <= 1 else i / (w - 1), tone)))
        else:
            chars.append("─")
            spans.append((offset + i, offset + i + 1, "track"))
    return "".join(chars), spans


def _braille_spark_with_spans(values, cols, offset, tone="cobalt", min_v=0.0, max_v=None):
    """Build a 2x4 Braille sparkline with theme-adaptive gradient spans."""
    w = max(1, int(cols))
    src = [float(v) for v in (values or ()) if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)]
    if not src:
        return "⣀" * w, [(offset, offset + w, "track")]
    samples = [src[min(len(src) - 1, (i * len(src)) // (w * 2))] for i in range(w * 2)]
    lo = float(min_v) if min_v is not None else min(samples)
    hi = float(max_v) if max_v is not None else max(samples)
    span = (hi - lo) if hi > lo else 1.0
    spark_l = _design["SPARK_L"]
    spark_r = _design["SPARK_R"]
    chars = []
    spans = []
    for c in range(w):
        lv, rv = samples[c * 2], samples[c * 2 + 1]
        nl = max(0.0, min(1.0, (lv - lo) / span))
        nr = max(0.0, min(1.0, (rv - lo) / span))
        il = -1 if nl <= 0.02 else min(3, int(nl * 3.999))
        ir = -1 if nr <= 0.02 else min(3, int(nr * 3.999))
        mask = 0
        for r in range(il + 1):
            mask |= spark_l[r]
        for r in range(ir + 1):
            mask |= spark_r[r]
        if mask == 0:
            chars.append("⣀")
            spans.append((offset + c, offset + c + 1, "track"))
        else:
            chars.append(chr(0x2800 + mask))
            spans.append((offset + c, offset + c + 1, ("grad", max(nl, nr), tone)))
    return "".join(chars), spans


@dataclass
class View:
    kind: str
    data: dict = field(default_factory=dict)
    index: int = 0
    offset: int = 0


@dataclass
class Pane:
    heading: str
    hint: str = ""
    short: str = ""
    header: list = field(default_factory=list)
    rows: list = field(default_factory=list)
    foot: str = ""
    scroll: bool = False

    def add(self, label, action="", value=None, role="text", spans=()):
        self.rows.append(Row(label, role, action, value, tuple(spans)))

    def para(self, text, width, role="text"):
        self.rows.extend(Row(line, role) for line in wrap(text, width))


FINDER=(
    ("Current decision","validation","now_cosine","Higher cosine means better direction agreement on held-out decisions."),
    ("Later decisions","validation","future_cosine","Higher cosine means better agreement on offsets 1–3. Zero has no alignment."),
    ("Steering wins","steering","beats","Fraction of signed edits beating matched controls. Small test sets can tie."),
    ("Role selection","binding","fraction","First vs second word. Ties count as half. Chance is 50%."),
    ("Held word","recall","auc","AUC for the word “ocean” against a foil. Chance is 0.5."),
    ("Logit error","validation","logit_error","Lower is better. At 100%, predicting zero change does just as well."),
)


class Menu:
    def __init__(self, session, parse, route="Local", page="live"):
        self.session = session
        self.parse = parse
        self.route = safe(route)
        self.stack = [View(page if page in PAGE_NAMES else "live")]
        self.mode = {"rank":1, "decoder":2}.get(page, 0)
        if page in ("compare","depth","quick","learning","dose","finder","presets"):
            self.push(page)
        if page in ("once","loops","hooks","track"):
            self.push("hooks",editing=page!="hooks",repeat=page!="once",tracking=page=="track")
        if page=="tune":
            self.push("tune")
        if page == "tests":
            self.go("layers")
            self.view.data["tests"]=True
        self.vector_id = None
        self.step = .05
        self.groups = {}
        self.state = Snapshot({})
        self.pane = None
        self.links = []
        self.width, self.height = 78, 24
        self.closed = False

    @property
    def view(self):
        return self.stack[-1]

    @property
    def page(self):
        return self.stack[0].kind

    @property
    def frame(self):
        return self.state.current

    def go(self, kind):
        self.stack = [View(kind)]

    def push(self, kind, **data):
        if kind=="field" and not data["frame"].get("completion") and self.state.step:
            data["first_step"]=self.state.step
        self.stack.append(View(kind, data))

    def back(self):
        if len(self.stack) > 1:
            self.stack.pop()
        elif self.view.data.get("held"):
            self.go(self.page)
        elif self.page != "live":
            self.go("live")
        else:
            self.closed = True

    def selected_vector(self):
        items = self.frame.get("vectors", [])
        return next((v for v in items if v["id"] == self.vector_id), items[0] if items else None)

    def status(self, w):
        cur = self.frame
        if observed(cur):
            pos, layer = cur["position"], cur["layer"]
            if cur.get("refreshing"):
                age=max(0,time.monotonic()-cur["_at"])
                return Row(f"Refreshing · last pos {pos:,} · {age:.1f}s ago · L{layer}","warn")
            token = spell(cur.get("token_text", "#" + str(cur["token_id"])),cur["token_id"])
            behind = max(0, cur.get("decode_position", pos) - pos)
            parts = [f"L{layer}  ·  pos {pos:,}", fit(token, min(18, w // 4))]
            if cur.get("loop"):
                s=cur["loop"]
                parts.append(f"B {s['state']} · {s['hits']} applied")
            elif cur.get("applied"):
                parts.append(f"r{cur['revision']} applied")
            elif cur.get("edit_phase","all") not in ("all",cur.get("phase")) and any(v.get("enabled") for v in cur.get("vectors",())):
                parts.append(f"r{cur['revision']} armed")
            elif cur.get("refit_result") or cur.get("gap_result"):
                parts.append(f"r{cur['revision']} armed · zero change")
            elif cur.get("revision"):
                parts.append(f"r{cur['revision']} clean"+(" now" if cur.get("edited_prefix") else ""))
            else:
                parts.append("clean")
            if cur.get("edit_phase","all")!="all":
                parts.append(cur["edit_phase"]+" only")
            if cur.get("edited_prefix") and not cur.get("applied"):
                parts.append("edited prefix")
            if "capture_age_ms" in cur:
                parts.append(f"{cur['capture_age_ms']} ms at read")
            elif "read_ms" in cur:
                parts.append(f"{cur['read_ms']} ms")
            if behind:
                parts.append(f"+{behind} positions")
            line=compact(parts,w)
            if parts[2] not in line or (cur.get("edited_prefix") and not cur.get("applied") and "edited prefix" not in line):
                line=compact([f"L{layer}",f"pos {pos:,}",parts[2],"edited prefix" if cur.get("edited_prefix") and not cur.get("applied") else "",token],w," ")
            st_spans = []
            ltok = f"L{layer}"
            if line.startswith(ltok):
                st_spans.append((0, len(ltok), "bold:teal"))
            for key_s, sp in (("applied", "pill:good"), ("armed", "pill:warn"), ("clean", "bold:teal"), ("edited prefix", "warn")):
                idx = line.find(key_s)
                if idx >= 0:
                    st_spans.append((idx, idx + len(key_s), sp))
            return Row(line, "good" if cur.get("applied") else "muted", spans=tuple(st_spans))
        if self.state.queued or cur.get("deferred"):
            return Row("Queued for this generation  ·  Backspace cancels", "warn")
        if cur.get("state") == "waiting":
            return Row("Waiting for a decision token in this generation.", "warn")
        if self.state.paused:
            return Row("Call ended  ·  4 Trace  ·  Q Chat" if self.state.recent else "No model call active  ·  Q Chat","muted")
        if not cur:
            return Row("Connecting to this chat’s decoder…", "muted")
        return Row(cur.get("error") or "Waiting for this chat to enter model inference", "warn")

    def waiting(self):
        panel = Pane("While you wait", "↑↓ Choose   Enter Open   / Find   ? Guide   Q Close", "↑↓ Choose  ↵ Open  / Find")
        panel.add("How to read the current J-space", "topic", 1)
        panel.add("Choose a steering action", "page1")
        panel.add("Preview a preset   G", "presets")
        panel.add("Learn how calibration works", "topic", 7)
        panel.add("Look through the field guide", "page5")
        if self.state.recent:
            panel.add("Review the last captured decisions", "page3")
        panel.foot = "No live sample yet. Navigation leaves the chat running."
        if self.frame.get("state") == "waiting" and self.frame.get("revision"):
            panel.heading = f"Revision {self.frame['revision']} accepted  ·  awaiting a new sample"
            panel.foot = "The decoder will confirm the change on a subsequent decision."
        elif self.frame.get("state") == "waiting":
            panel.header.append(Row("E can queue an edit for this generation. Backspace cancels.", "accent"))
        elif self.state.recent:
            panel.foot = "The last reading is in Trace. New edits require a live decision."
        return panel

    def quick(self,w):
        p=Pane("Quick menu","↑↓ Pick   Enter Open   / Search everything   Esc Back","↑↓ Pick  ↵ Open  / Find")
        f=self.frame
        if observed(f):
            p.header.append(Row(compact([f"L{f['layer']} of 0–{f['n_layer']-1}",f"{len(f.get('pins',()))} pins",
                f"{len(f.get('vectors',()))} edits", f.get("checkpoint","")],w),"muted"))
        items=(
            ("Read","1","Current coefficients","sparse"),
            ("","J","Rank tokens by J score","rank"),
            ("","","Compare decoder and J mass","decoder"),
            ("","Z","See this decision across layers","depth"),
            ("","4","Inspect recent decisions","page3"),
            ("Steer","P","Pin words or exact IDs","watch"),
            ("","A","Compare pins and draft an edit","compare"),
            ("","E","Boost or suppress concepts","edit"),
            ("","2 W","When to steer","phases"),
            ("","B","Hooks and loops","hooks"),
            (("","B T","Adjust the active tracker","tune")
             if (f.get("loop") or {}).get("warm") and f["loop"].get("state")!="done" and f.get("tune_version")==1
             else ("","B T","Track an activation with feedback","track")),
            ("","K","Maintain a minimum J score gap","gap"),
            ("","2","Manage edits and refits","page1"),
            ("","G","Preview presets or save vectors","presets"),
            ("Check","O","Watch the lens learn","learning"),
            ("","R","Find a layer by test result","finder"),
            ("","3","Browse layers and choose one","page2"),
            ("","3 J","Compare validation tests","tests"),
            ("","Y","Compare dose and response","dose"),
            ("","5","Inspect this model and decision","page4"),
            ("","?","Field guide and formulas","page5"))
        for section,shortcut,label,action in items:
            prefix=f"{section:<6}" if w>=44 else ""
            row_text = f"{prefix}{shortcut:>3}   {label}"
            q_spans = []
            if prefix and section:
                q_spans.append((0, len(section), "bold:blue"))
            if shortcut.strip():
                s_idx = len(prefix) + (3 - len(shortcut))
                q_spans.append((s_idx, s_idx + len(shortcut), "keycap"))
            p.add(row_text, action, role="accent" if section else "text", spans=tuple(q_spans))
        if self.height>=25:
            p.foot="Enter opens a view or editor. The agent keeps working."
        return p

    def finder(self,w):
        view=self.view
        metric=view.data.get("metric",0)
        title,kind,name,help_text=FINDER[metric]
        f=self.frame
        if not observed(f) and self.state.recent:f=self.state.recent[-1]
        p=Pane(first_fit(w-5,f"Layer finder   /   {title}",f"R  {title}"),
               "Tab Change test   ↑↓ Browse   ↵ Evidence   Esc Back","Tab Test  ↑↓ Pick  ↵ Data")
        if not observed(f):
            p.para("Start a response to inspect tests for its model and active adapters.",w)
            return p
        rows=[]
        for s in f.get("layer_stats",()):
            item=s.get(kind,{})
            score=item.get(name)
            if score is None or not math.isfinite(score):continue
            layer=s["layer"]
            if kind=="steering":
                if not item.get("n"):continue
                label=f"{score}/{item['n']}"
                score/=item["n"]
            elif name in ("fraction","logit_error"):label=amount(score,2)
            else:label=f"{score:+.4f}" if kind=="validation" else f"{score:.4f}"
            total=item.get("n",item.get("pairs",item.get("test_pairs")))
            support=f"{total} "+("held out" if kind=="validation" else "pairs") if total else ""
            held=s.get("validation",{})
            method="head" if layer==f["n_layer"]-1 else "weak" if held.get("provisional") else "tested" if held else "partial"
            rows.append((score if name=="logit_error" else -score,-layer,label,support,method))
        rows.sort()
        bound=(f["completion"],f.get("checkpoint"),metric)
        if view.data.get("bound")!=bound:
            view.data["bound"]=bound
            view.index=view.offset=0
        if not self.state.current.get("completion"):
            p.header.append(Row("Last observed model. Read only.","warn"))
        p.header.extend(Row(t,"muted") for t in wrap(help_text,w))
        if not rows:
            p.para("No matching tests for this model and adapter mix. Tab changes the test.",w,"warn")
            p.add("See coverage for every layer","page2")
        else:
            p.header.append(Row("    LAYER     SCORE   FIT      "+("TEST SET" if w>=44 else ""),"accent"))
            for _,idx,label,support,method in rows:
                layer=-idx
                mark="●" if layer==f["layer"] else " "
                line=f"{mark} L{layer:<3} {label:>10}   {method:<8}"
                if w>=44:line+=" "+support
                p.add(line,"layerproof",(f,layer),"warn" if method=="weak" else "good" if mark=="●" else "text")
        p.foot=first_fit(w,"Earlier calibration tests. Weak fits failed prediction checks. Enter reviews evidence.",
                         "Prior tests · Enter reviews evidence.","Tab changes test")
        return p

    def dose(self,w):
        p=Pane("Dose response  /  prior experiments","↑↓ Layer   ↵ Evidence   D Method   J All tests   Esc Back",
               "↑↓ Layer  ↵ Data  D Help  Esc Back")
        f=self.frame
        if not observed(f) and self.state.recent:
            f=self.state.recent[-1]
            p.header.append(Row("Showing the last observed model in this viewer.","warn"))
        items=sorted((s["dose"] for s in f.get("layer_stats",[]) if s.get("dose")),
                     key=lambda item:-item["layer"])
        if not items:
            p.header.extend(Row(s,"muted") for s in wrap(
                "No dose test for this checkpoint and adapter yet." if observed(f) else
                "Start a response to see dose tests for the model actually serving this chat.",w))
            p.add("How this test works","topic",16)
            p.add("Compare other layer checks","tests")
            return p
        view=self.view
        if view.data.get("bound")!=f.get("checkpoint"):
            view.data["bound"]=f.get("checkpoint")
            view.index=next((i for i,s in enumerate(items) if s["layer"]==f["layer"]),0)
        chosen=items[min(view.index,len(items)-1)]
        p.header.append(Row(compact([f"L{chosen['layer']}  “{chosen['target']}”",f"{chosen['n']} prompts",
            "Mean probability before sampling"],w),"accent"))
        # One row for each dose makes the two probability curves readable side by side.
        wide=w>=60
        p.header.append(Row("   DOSE      J MASS     OUTPUT"+("   CONTROL J    CONTROL OUT" if wide else ""),"muted"))
        for i,dose in enumerate(chosen["doses"]):
            vals=[chosen[k][a]["mean"][i] for a in ("target","control") for k in ("lens","output")]
            line=f"{dose*5:>6}% "+mass_text(vals[0]).rjust(11)+mass_text(vals[1]).rjust(11)
            if wide:
                line+=mass_text(vals[2]).rjust(12)+mass_text(vals[3]).rjust(15)
            p.header.append(Row(line))
        p.header.append(Row(first_fit(w,"    LAYER   RISING J   RISING OUT    OUTPUT WINS AT 5%, 10%, 20%",
                                      "    LAYER   RISING J   RISING OUT","    L    J    OUT"),"muted"))
        for row in items:
            n=row["n"]
            a,b=(f"{row[k]['target']['strictly']}/{n}" for k in ("lens","output"))
            wins="   ".join(f"{x}/{n}" for x in row["output"]["beats"])
            line=f"L{row['layer']:<3} {a:>12} {b:>12}" if w>=34 else f"L{row['layer']}  {a}  {b}"
            if w>=64:
                line+="     "+wins
            p.add(line,"layerproof",(f,row["layer"]))
        p.foot=first_fit(w,"Rising counts prompts. Controls use equal-length random directions.",
                         "Rising counts prompts. D explains.")
        return p

    def learning(self,w):
        f=self.frame
        p=Pane("How the lens is learning","↑↓ Scroll   3 Layers   J Tests   F Prioritize   D Evidence   Esc Back",
               "↑↓ Scroll  3 Map  J Tests  D Data",scroll=True)
        if not observed(f):
            p.para("Waiting for a decision. The live readout and learner share the active checkpoint and adapter mix.",w)
            p.para("O returns here during decoding. Use 3 for coverage or ? for the field guide.",w)
            return p
        state=f.get("learning",{})
        p.add("This generation",role="accent")
        p.para(f"{state.get('accepted',0)} accepted updates   ·   {state.get('rejected',0)} rejected   ·   "
               f"{state.get('waits',0)} waits for capacity",w)
        p.para(f.get("optimizer","Waiting for a paired probe"),w,"muted")
        if state.get("retry"):
            p.para("The next attempt will use a shorter suffix when possible. Rejected pairs never update the lens.",w,"warn")
        if state.get("last"):
            s=state["last"]
            p.add("Last accepted step",role="accent")
            p.para(f"L{s['layer']}   ·   coordinate {s['axis']}   ·   {s['length']} tokens   ·   offset {s['offset']}",w)
            p.para(f"Update weight {s['rate']:.2%}   ·   observation {s['count']} on this coordinate",w)
            p.para(f"Squared error on this pair    {s['loss']:.3g} → {s['after_loss']:.3g}",w)
        stats=f.get("layer_stats",())
        total=(f["n_layer"]-1)*f["n_embd"]
        done=sum(x.get("coverage",0) for x in stats if x["layer"]<f["n_layer"]-1)
        count=sum(x.get("pairs",0) for x in stats)
        p.add("Checkpoint measurements",role="accent")
        p.para(f"Earlier layers    {done:,} / {total:,} coordinates   ·   {count:,} pairs",w)
        p.para(f"Output head    {f.get('head_count',f.get('head_samples',0)):,} clean decisions",w)
        if f.get("portable"):
            p.para(f["portable"]["message"],w,"muted")
        if state.get("recent"):
            p.add("Recent updates, newest first",role="accent")
            p.add(" LAYER     AXIS   OFFSET   COUNT     WEIGHT    ERROR BEFORE","muted")
            for s in reversed(state["recent"]):
                p.add(f" L{s['layer']:<4} {s['axis']:>8} {s['offset']:>8} {s['count']:>7} {s['rate']:>10.1%} {s['loss']:>15.4g}")
        p.add("What changes",role="accent")
        for t in ("The optimizer adjusts the lens only. Manual edits change the running activation. Model weights stay fixed.",
                  "A clean output decision updates the mean analytic head Jacobian. Earlier layers use two separate runs on a short suffix with opposite perturbations.",
                  "For coordinate i, compare the measured change y with its current column c. With n observations including this one, c ← c + (y − c) / n.",
                  "The displayed error is mean squared error on that one pair before applying any prior. A new coordinate fits its first pair exactly. Use J for held-out checks.",
                  "Offset zero tests the current output. Offsets 1–3 test how an earlier activation affects a later output. Live reads still use the full chat context."):
            p.para(t,w)
        p.foot="3 then F gives an earlier layer priority on spare capacity."
        return p

    def live(self, w):
        data = self.view.data
        history = self.view.kind == "review"
        frame = data.get("held", self.frame)
        if not observed(frame):
            return self.waiting()
        mode = data.get("mode", self.mode)
        atoms = choices(frame, mode)
        watched = {a["id"] for a in frame.get("watched", [])}
        pins = set(frame.get("pin_ids", ()))
        title = ("Sparse fit", "J ranking", "Decoder top 16")[mode]
        if "held" in data:
            title = ("History" if history else "Held") + f"  L{frame['layer']} · {frame['position']:,}  /  " + title
            if phase_name(frame):
                title += "  ·  " + phase_name(frame)
        if mode == 2:
            inf = ["native logits before sampling"]
        else:
            size = frame.get("dictionary_size", 0)
            inf = ([f"{amount(frame['fit_energy'])} energy"] if "fit_energy" in frame else [])
            if size:
                inf.append(f"{size:,} " + ("full" if frame.get("full_vocabulary") else "observed"))
        if "coverage" in frame:
            mode_name = ("Weak" if frame.get("validation",{}).get("provisional") else
                         "prior + measured" if "prior_scale" in frame else
                         "measured" if frame["coverage"]==frame["n_embd"] else "partial")
            inf.insert(0, f"{mode_name} {frame['coverage']}/{frame['n_embd']}")
        elif "head_samples" in frame:
            inf.append(f"{frame['head_samples']:,} clean")
        panel = Pane(compact([title, *inf], w - 7), "↑↓ Select   Enter Inspect   J Order   E Edit   P Pin   H Hold",
                     "↑↓ Pick  ↵ Inspect  E Edit  P Pin")
        if frame.get("depth_version")==1:
            panel.hint = "↑↓ Pick   ↵ Inspect   B Hooks   G Presets   J Order   E Edit   P Pin   Z Depth"
        if history:
            panel.hint, panel.short = "↑↓ Select   Enter Inspect   J Order   Esc Trace", "↑↓ Pick  ↵ Inspect  Esc Back"
        elif "held" in data:
            panel.hint, panel.short = "↑↓ Select   Enter Inspect   W Pin   H Follow live   Esc Back", "↑↓ Pick  ↵ Inspect  H Follow"
        if not atoms:
            panel.heading = f"L{frame['layer']}  ·  {frame.get('lens_kind', 'Waiting for fit')}"
            reason = frame.get("calibration") or "No positive coefficients at this decision."
            panel.header.extend(Row(line, "warn") for line in wrap(reason, w)[:3])
            if not history:
                panel.add("Check measured coordinates", "page2")
                panel.add("Prioritize this layer", "fit")
                panel.add("Show native decoder tokens", "decoder")
                panel.add("Return to the output layer", "output")
                panel.add("Inspect diagnostics", "page4")
            panel.foot = frame.get("optimizer", "")
            return panel

        # Keep label, coefficient and the most informative live metric on narrow terminals.
        edited = any("logit_delta" in a for a in atoms)
        raw = mode==2 and any("decoder_probability" in a for a in atoms)
        peak = max([a.get("coefficient", 0) for a in atoms] + [1.e-9])
        columns = []
        if mode == 2:
            columns.append(("NEXT", 4, lambda a, i: str(i + 1), "rank"))
            if raw:
                columns.append(("RAW MASS", 9, lambda a,i: mass_text(a.get("decoder_probability")), "teal"))
                if w>=44:
                    columns.append(("LOGIT", 8, lambda a,i: f"{a['decoder_logit']:+.2f}" if "decoder_logit" in a else "—", "signed"))
        if w >= 72 and mode != 2:
            columns.append(("", 9, lambda a, i: _frac_bar_with_spans((a.get("coefficient", 0) or 0) / peak, 9, 0, "cobalt")[0], "bar"))
        if not raw or w>=60:
            columns.append(("COEF", 7, lambda a, i: f"{a['coefficient']:.3f}" if "coefficient" in a else "—", "coef"))
        if not raw and (w >= 44 or (not edited and w >= 36)):
            columns.append(("J SCORE", 8, lambda a, i: f"{a['score']:+.2f}" if "score" in a else "—", "signed"))
        if w >= (70 if raw else 57 if edited else 48):
            columns.append(("J RANK", 7, lambda a, i: f"{a['rank']:,}" if "rank" in a else "—", "dim"))
        if w >= (77 if edited else 65) and (mode != 2 or raw) and any("lens_probability" in a for a in atoms):
            columns.append(("J MASS", 9, lambda a, i: mass_text(a.get("lens_probability")), "teal"))
        if edited and w >= (93 if raw else 33):
            columns.append(("ΔLOGIT", 7, lambda a, i: f"{a['logit_delta']:+.2f}" if "logit_delta" in a else "—", "signed_bold"))
        if w >= 100:
            columns.append(("TREND", 14, lambda a, i: trend(self.state.recent, frame, a["id"], 14), "trend"))
        available = w - 4 - sum(n + 2 for _, n, _, _ in columns)
        if frame.get("gap_result"):
            panel.header.append(Row(gap_line(frame["gap_result"],w),"tag"))
        if w >= 66 and mode != 2 and len(atoms) >= 3:
            coefs = [float(a.get("coefficient") or 0.0) for a in atoms[:16]]
            scores = [abs(float(a.get("score") or 0.0)) for a in atoms[:16]]
            if w >= 112 and self.height >= 26 and any(scores):
                sp_cols = 16
                (t_txt, t_sp), (b_txt, b_sp) = _design["dual_braille_chart_spans"](
                    coefs, scores, cols=sp_cols, offset=0, top_tone="cobalt", bot_tone="thermal", top_max=peak,
                )
                l1 = f"  ↑ Coef   {t_txt}  peak {peak:.3f}"
                l1_sp = [(2, 8, "bold:teal"), *shift_spans(t_sp, 9), (len(l1) - len(f"peak {peak:.3f}"), len(l1), "teal")]
                max_sc = max(scores)
                l2 = f"  ↓ |J|    {b_txt}  max  {max_sc:.2f}"
                l2_sp = [(2, 8, "bold:warn"), *shift_spans(b_sp, 9), (len(l2) - len(f"max  {max_sc:.2f}"), len(l2), "warn")]
                left_col = max(len(l1), len(l2)) + 2
                # Pair with compact Top-Activated Directions summary on the right!
                top_atoms = sorted(atoms, key=lambda a: -abs(float(a.get("coefficient") or 0.0)))[:4]
                r_lines = []
                for chunk_i in (0, 2):
                    seg = ""
                    seg_sp = []
                    for rank_i, atom_r in enumerate(top_atoms[chunk_i:chunk_i + 2], chunk_i + 1):
                        if seg:
                            seg += "   "
                        o = len(seg)
                        rk = f"#{rank_i}"
                        nm = fit(spell(atom_r["token"], atom_r["id"]), 10)
                        sc = atom_r.get("score")
                        sc_s = f" {sc:+.2f} " if sc is not None else f" {atom_r.get('coefficient', 0):.2f} "
                        bar_s, bar_sp = _frac_bar_with_spans((atom_r.get("coefficient") or 0.0) / peak, 5, o + len(rk) + 1 + len(nm) + 1, "cobalt")
                        piece = f"{rk} {nm} {bar_s} {sc_s}"
                        seg += piece
                        seg_sp.append((o, o + len(rk), "bold:blue"))
                        seg_sp.append((o + len(rk) + 1, o + len(rk) + 1 + len(nm), "bold:ink"))
                        seg_sp.extend(bar_sp)
                        sc_o = o + len(piece) - len(sc_s)
                        sc_role = "pill:good" if (sc is None or sc >= 0) else "pill:bad"
                        seg_sp.append((sc_o, sc_o + len(sc_s), sc_role))
                    r_lines.append((seg, seg_sp))
                for (lt, ls), (rt, rs) in (( (l1, l1_sp), r_lines[0] if len(r_lines) > 0 else ("", []) ),
                                           ( (l2, l2_sp), r_lines[1] if len(r_lines) > 1 else ("", []) )):
                    if rt and left_col + 3 + cell_len(rt) <= w:
                        pad_l = set_cell_size(fit(lt, left_col), left_col)
                        div_off = len(pad_l)
                        full_l = pad_l + " │ " + rt
                        comb_sp = [*shift_spans(ls, 0, len(pad_l)), (div_off + 1, div_off + 2, "dim"), *shift_spans(rs, div_off + 3, len(full_l))]
                        panel.header.append(Row(full_l, "muted", spans=tuple(comb_sp)))
                    elif cell_len(lt) <= w:
                        panel.header.append(Row(lt, "muted", spans=tuple(ls)))
            else:
                sp_cols = min(12, max(6, len(coefs) // 2))
                sp_txt, sp_spans = _braille_spark_with_spans(coefs, sp_cols, len("  Activation profile  "), "wake", 0.0, peak)
                prof_txt = f"  Activation profile  {sp_txt}  peak {peak:.3f}"
                p_spans = [(2, 20, "bold:teal"), *sp_spans]
                pk_idx = prof_txt.find("peak ")
                p_spans.append((pk_idx, len(prof_txt), "teal"))
                top0 = atoms[0]
                sc0 = top0.get("score")
                if sc0 is not None:
                    top_badge = f"  #1 {fit(spell(top0['token'], top0['id']), 10)} {sc0:+.2f}"
                    if cell_len(prof_txt + top_badge) <= w:
                        tb_o = len(prof_txt) + 2
                        prof_txt += top_badge
                        p_spans.append((tb_o, tb_o + 2, "bold:blue"))
                        sc_t = f"{sc0:+.2f}"
                        p_spans.append((len(prof_txt) - len(sc_t), len(prof_txt), "bold:good" if sc0 >= 0 else "bold:bad"))
                if cell_len(prof_txt) <= w:
                    panel.header.append(Row(prof_txt, "muted", spans=tuple(p_spans)))
        panel.header.append(Row("    " + padded("TOKEN", available) + "".join(
            "  " + label.rjust(n) for label, n, _, _ in columns), "muted"))
        for i, a in enumerate(atoms):
            marker = "◆" if a["id"] in pins else "◇" if a["id"] in watched else " "
            label = marker + " " + padded(spell(a["token"],a["id"]), available)
            row_spans = []
            if marker == "◆":
                row_spans.append((0, 1, "bold:pink"))
            elif marker == "◇":
                row_spans.append((0, 1, "bold:purple"))
            for _, n, value, kind in columns:
                col_start = len(label) + 2
                cell_str = fit(value(a, i), n).rjust(n)
                label += "  " + cell_str
                if kind == "bar":
                    _, bar_sp = _frac_bar_with_spans((a.get("coefficient", 0) or 0) / peak, n, col_start, "cobalt")
                    row_spans.extend(bar_sp)
                elif kind == "trend":
                    row_spans.extend(_trend_spans(cell_str, col_start))
                elif kind == "coef" and "coefficient" in a:
                    row_spans.append((col_start, col_start + len(cell_str), "bold:ink"))
                elif kind in ("signed", "signed_bold"):
                    stripped = cell_str.strip()
                    if stripped.startswith("+"):
                        row_spans.append((col_start, col_start + len(cell_str), "bold:good" if kind == "signed_bold" else "good"))
                    elif stripped.startswith("-"):
                        row_spans.append((col_start, col_start + len(cell_str), "bold:bad" if kind == "signed_bold" else "bad"))
                    else:
                        row_spans.append((col_start, col_start + len(cell_str), "dim"))
                elif kind == "teal":
                    row_spans.append((col_start, col_start + len(cell_str), "teal"))
                elif kind == "dim":
                    row_spans.append((col_start, col_start + len(cell_str), "dim"))
            panel.add(label, "token", (frame, a, history), "tag" if a["id"] in watched else "text", spans=tuple(row_spans))
        selected = self.selected_vector()
        if history:
            panel.foot = f"Read-only  ·  revision {frame['revision']}  ·  snapshots never apply edits"
        elif raw:
            panel.foot = "Raw mass uses native logits before temperature, sampling and constraints."
        elif selected:
            count = len(frame.get("vectors", []))
            panel.foot = compact([f"{count} vector{'s' if count > 1 else ''}", fit(selected["name"], 26),
                                  amount(selected["strength"]), "on" if selected["enabled"] else "off",
                                  "Tab select", "2 controls"], w)
        elif watched:
            panel.foot = "◆ Pinned    ◇ Tracked by an edit    A Compare pins    · space"
        elif frame.get("decoder_top") and mode != 2:
            top = "   ".join(f"{i+1} {fit(spell(a['token'],a['id']),12)}" +
                             (f" {mass_text(a['decoder_probability'])}" if "decoder_probability" in a else "")
                             for i,a in enumerate(frame["decoder_top"][:3]))
            panel.foot = "Decoder   " + top
        else:
            panel.foot = "· space    ↵ newline    — unmeasured"
        return panel


    def token(self, w):
        data = self.view.data
        frame, atom, historical = data["item"]
        tid = atom["id"]
        same = matches(self.frame, identity(frame))
        pinned = tid in frame.get("pin_ids", ())
        amount_text = amount(self.step)
        title = f"#{tid}  {json.dumps(atom['token'], ensure_ascii=False)}"
        panel = Pane(title, "↑↓ Choose   Enter Run   +/− Amount   Esc Back",
                     "↑↓ Pick  ↵ Run  ± Amount")
        panel.header.append(Row(compact([f"Held at {frame['position']:,}", f"L{frame['layer']}",
                                         f"revision {frame['revision']}", "Pinned" if pinned else ""], w), "muted"))
        if "decoder_probability" in atom:
            panel.header.append(Row(compact(["Raw mass "+mass_text(atom["decoder_probability"]),
                                             "native logit "+delta(atom["decoder_logit"]),"before sampling"],w)))
        if "coefficient" in atom:
            metrics = [f"Coef {atom['coefficient']:.4f}", f"J score {atom['score']:+.3f}"]
            if "rank" in atom:
                metrics.append(f"Rank {atom['rank']:,} of {frame['dictionary_size']:,}")
            if "lens_probability" in atom:
                metrics.append("J mass " + mass_text(atom["lens_probability"]))
            panel.header.append(Row(compact(metrics, w)))
            history = trend(self.state.recent, frame, tid, min(36, w - 10))
            if len(history) > 1:
                panel.header.append(Row("Trend   " + history, "accent"))
            if "predicted_delta" in atom:
                panel.header.append(Row(compact(["Edit Δ", f"lens {delta(atom['predicted_delta'])}",
                                                 *([f"local {delta(atom['local_delta'])}"] if "local_delta" in atom else []),
                                                 f"head {delta(atom.get('logit_delta'))}"], w), "good"))
            if "removal_delta" in atom:
                panel.header.append(Row(f"Removal preview   {delta(atom['removal_delta'])} raw logit", "tag"))
        else:
            if "score" in atom:
                panel.header.append(Row(compact([f"J score {atom['score']:+.3f}",f"Rank {atom['rank']:,}",
                                                 "J mass " + mass_text(atom.get("lens_probability"))],w)))
            panel.header.append(Row("Outside this fit. Pin to measure its coefficient.", "warn"))
        if not historical and same:
            panel.add("W   Unpin this ID" if pinned else "W   Pin this exact token", "toggle-pin", (frame, atom), "tag")
            panel.add(f"B   Boost by {amount_text}", "boost", (frame, atom))
            panel.add(f"D   Suppress by {amount_text}", "suppress", (frame, atom))
            if atom.get("coefficient", 0) > 0 and frame.get("pre_norm", frame["residual_norm"]) > 0:
                ratio = atom["coefficient"] / frame.get("pre_norm", frame["residual_norm"])
                panel.add(f"R   Suppress at fitted size  ·  {amount(ratio, 2)}", "subtract", (frame, atom, ratio))
            if frame.get("refit_version")==1 and atom.get("gradient_norm",0)>0:
                panel.add("N   Refit and remove at every decision…", "refit", (frame,[tid]))
                panel.add("How live removal works", "topic", 13)
            if frame.get("depth_version")==1:
                panel.add("Z   Follow this token across layers", "depth", tid)
        else:
            panel.header.append(Row("Read-only history" if historical else "Selection changed. Reopen Live to edit.", "warn"))
            panel.hint, panel.short = "Enter Measurements   Esc Back   1 Live", "↵ Details   Esc Back"
        panel.add("All token measurements", "metrics", (frame, atom))
        panel.add("Explain rank and coefficient", "topic", 2)
        panel.add("Explain the removal preview", "topic", 6)
        panel.foot = ("Snapshot only. Press 1 to return to Live." if historical or not same
                      else "Boost and suppress affect subsequent decisions in the current generation.")
        return panel

    def metrics(self, w):
        frame, a = self.view.data["item"]
        p = Pane(f"Token #{a['id']}  /  decision {frame['position']:,}", "↑↓ Scroll   PgUp PgDn   Esc Back",
                 "↑↓ Scroll  Esc Back", scroll=True)
        p.para("Spelling  " + json.dumps(a["token"], ensure_ascii=False), w)
        p.add(f"Layer {frame['layer']}   ·   revision {frame['revision']}", role="muted")
        output_rank = next((i + 1 for i, b in enumerate(frame.get("decoder_top", ())) if b["id"] == a["id"]), None)
        if frame.get("decoder_top"):
            p.add("Native decoder rank   " + (str(output_rank) if output_rank else "outside top 16"))
        if "decoder_probability" in a:
            p.add("Native decoder logit    "+delta(a["decoder_logit"]))
            p.add("Raw mass                "+mass_text(a["decoder_probability"]))
        if "score" not in a:
            p.para("Outside the J shortlist. Pin its exact ID to include it in the next fit.", w, "warn")
            return p
        p.add("Sparse fit", role="accent")
        if "rank" in a:
            p.para(f"J rank {a['rank']:,} of {frame['dictionary_size']:,} searched rows", w)
        p.add(f"J score                 {a['score']:+.5f}")
        if "lens_probability" in a:
            p.add("J mass                  " + mass_text(a["lens_probability"]))
            p.para("Softmax of J scores over the whole vocabulary. The decoder uses its own logits to sample.", w, "muted")
        else:
            p.para("J mass needs a full vocabulary scan.", w, "muted")
        if "coefficient" not in a:
            p.para("This token was scored separately from the sparse fit. Pin its ID for a coefficient.", w, "muted")
            return p
        p.add(f"Coefficient             {a['coefficient']:.5f}")
        if "gradient_norm" in a:
            p.add(f"Direction norm          {a['gradient_norm']:.5f}")
            if a["gradient_norm"]:
                p.add(f"Projection on unit row  {a['score'] / a['gradient_norm']:+.5f}")
        p.add("Same-position estimates", role="accent")
        if "pre_coefficient" in a:
            p.para(f"Refit before → after   {a['pre_coefficient']:.5f} → {a['coefficient']:.5f}", w)
            p.add(f"Predicted logit Δ       {delta(a.get('predicted_delta'))}")
            if "calibrated_delta" in a:
                p.add(f"Calibrated logit Δ      {delta(a['calibrated_delta'])}")
            if "local_delta" in a:
                p.add(f"Local derivative Δ      {delta(a['local_delta'])}")
            p.add(f"Reconstructed head Δ    {delta(a.get('logit_delta'))}")
        for check in frame.get("refit_result",()):
            if check["id"]==a["id"]:
                p.para(f"Decoder refit before steering   {check['coefficient']:.5f}   ·   removed {check['removed']:.5f}",w,"tag")
        if "removal_delta" in a:
            p.add(f"Removal preview Δ       {delta(a['removal_delta'])}")
            p.para("Subtract the fitted contribution from the captured lanes and recompute the output head. No sampler runs.", w, "muted")
        else:
            p.para("Removal preview requires a positive fit at the output layer.", w, "muted")
        p.add("Recent samples at this layer", role="accent")
        p.add("Position   rev    coefficient    J score")
        for x in reversed(self.state.recent):
            if x["layer"] != frame["layer"] or x["completion"] != frame["completion"] or x["position"] > frame["position"]:
                continue
            item = by_id(x).get(a["id"], {})
            if "coefficient" in item:
                p.add(f"{x['position']:8}  {x['revision']:4}  {item['coefficient']:13.4f}  {item['score']:+9.3f}")
            else:
                p.add(f"{x['position']:8}  {x['revision']:4}              —          —", role="muted")
        return p

    def hookactions(self,w):
        p=Pane("What should the hook do?", "↑↓ Choose   Enter Select   Esc Back","↑↓ Pick  ↵ Select")
        d=self.stack[-2].data
        for name in (*RECIPES,"current","gap"):
            mark="● " if d["name"]==name else "  "
            if name=="current":
                label="current   Keep this layer’s vectors"
            elif name=="gap":
                label="gap       Correct a J score gap as needed"
            else:
                spec,phase=RECIPES[name]
                label=f"{name:<9} {phase:<9} {spec}"
            p.add(mark+label,"hookchoose",name)
        p.foot="Preset directions come from this layer’s current lens."
        return p

    def hooks(self,w):
        d=self.view.data
        f=self.frame
        p=Pane("Hooks and loops", "↑↓ Choose   ± Adjust   Enter Select   W Phase   Esc Back",
               "↑↓ Pick  ± Adjust  ↵ Select")
        if not d.get("frame",{}).get("completion") and not d.get("first_step") and (f.get("completion") or self.state.step):
            d["frame"]=f
            if not f.get("completion"):
                d["first_step"]=self.state.step
        if d.get("first_step") and self.state.step==d["first_step"] and observed(f):
            d["frame"]=f
            d.pop("first_step")
        source=d.get("frame",{})
        # Reopening B before our own tune returned should follow that acknowledgement.
        if (not d.get("editing") and self.state.acknowledged and
                self.state.acknowledged[3]=="loop-tune" and not d.get("awaiting")):
            d["awaiting"]="loop-tune"
        if d.get("awaiting"):
            receipt=(source.get("completion"),source.get("layer"),source.get("revision"),d["awaiting"],f.get("revision"))
            if self.state.acknowledged==receipt and f.get("completion")==source.get("completion"):
                if not observed(f):
                    p.para("Refreshing the hook…",w,"muted")
                    p.add("Back","back")
                    return p
                if f.get("layer")==source.get("layer") and f.get("checkpoint")==source.get("checkpoint"):
                    source=d["frame"]=f
                    d.pop("awaiting")
        if not observed(source) and observed(f) and matches(f,identity(source)):
            source=d["frame"]=f
        if ((source.get("completion") and not matches(f,identity(source))) or
                (d.get("first_step") and self.state.step!=d["first_step"])):
            p.para("The generation or steering changed. Reopen B for the current controls.",w,"warn")
            p.add("Back","back")
            return p
        if observed(f) and f.get("loop_version")!=1:
            p.para("This decoder does not support hooks. No edit sent.",w,"warn")
            p.add("Back","back")
            return p
        if observed(f) and d.get("tracking") and f.get("track_version")!=1:
            p.para("Feedback needs a newer decoder. No edit sent.",w,"warn")
            p.add("Back","back")
            return p
        s=f.get("loop")
        if s:
            part="block" if s.get("warm") else "burst"
            p.header.append(Row(f"{s['state'].upper()}   ·   {s['hits']} applied   ·   {part} {s['cycle']}/{s['times'] or '∞'}","good"))
            if s.get("warm"):
                p.header.append(Row(f"{f['edit_phase']}   ·   ≤{s['on']} per {s['every']}   ·   target {s['target']:+g}σ"))
                if s["state"]=="flat" or s.get("flat"):
                    p.header.append(Row("Baseline has too little variation. Restart to measure again.","warn"))
                elif s["scored"]:
                    p.header.append(Row(f"Last projection   {s['z']:+.2f}σ → {s['after_z']:+.2f}σ   ·   drift {s['drift']:+.2f}","accent"))
                    p.header.append(Row(f"{s['below']}/{s['scored']} below target   ·   {s['limited']} capped","muted"))
                else:
                    p.header.append(Row(f"Measuring baseline   {s['samples']}/{s['warm']}   ·   steering off","accent"))
            else:
                p.header.append(Row(f"{f['edit_phase']}   ·   {s['on']} on every {s['every']}   ·   {s['ticks']} counted"))
            if s["state"]=="token":
                p.header.append(Row(f"Waiting for token #{s['after']}","accent"))
            elif s["state"] in ("delay","on","rest"):
                p.header.append(Row(f"{s['remaining']} decisions left in {s['state']}","muted"))
            if s["last"]>=0:
                p.header.append(Row(f"Last change at position {s['last']}","muted"))
            if not d.get("editing"):
                active=[v for v in f.get("vectors",[]) if v.get("enabled") and v.get("strength")]
                if s.get("warm") and f.get("track_cap"):
                    p.header.append(Row(f"Current edit {amount(f.get('net_strength'),3)} of norm   ·   cap {amount(f['track_cap'],3)}   ·   memory {s['memory']}","accent"))
                elif active:
                    title=active[0]["name"]
                    more=f"   +{len(active)-1} more" if len(active)>1 else ""
                    p.header.append(Row(f"{amount(active[0]['strength'])}   {title}{more}","accent"))
                elif f.get("vectors"):
                    p.header.append(Row("No enabled vectors. Open 2 to turn one on.","warn"))
                p.hint="↑↓ Choose   Enter Select   Space Pause or resume   Esc Back"
                p.short="↑↓ Pick  ↵ Select  Space Pause"
                if s["state"]=="done":
                    p.add("Finished   ·   steering is off",role="muted")
                else:
                    paused=s["state"]=="paused"
                    p.add("Resume steering" if paused else "Pause steering","hookcontrol","resume" if paused else "pause")
                p.add("Restart from the beginning","hookcontrol","restart")
                p.add("Stop and clear vectors","hookcontrol","stop","warn")
                p.add("Save vectors and timing…","save")
                p.add("Change timing…","retime",s)
                if s.get("warm") and f.get("tune_version")==1 and s["state"]!="done":
                    p.add("Adjust target, memory or cap   T","tune")
                if s.get("warm"):
                    p.add("Inspect feedback measurements","feedback")
                p.add("Start a different hook…","newhook")
                p.foot="Chat keeps going. U undoes a change. Q closes the menu."
                return p
        if "name" not in d:
            d["name"]="current" if f.get("vectors") else "verify"
        d.setdefault("repeat",True)
        d.setdefault("scope",RECIPES[d["name"]][1] if d["name"] in RECIPES else f.get("edit_phase","all"))
        for k,v in dict(percent=2,on=8,every=32,times=4,wait=0,after="",gap="ocean forest 1",
                        target=.5,warm=16,memory=8,tracking=False).items():
            d.setdefault(k,v)
        name=d["name"]
        track=d["tracking"]
        if track:
            p.heading="Track an activation"
            p.hint="↑↓ Choose   ± Adjust   Enter Select   T Fixed timing   Esc Back"
        elif name!="gap":
            p.hint="↑↓ Choose   ± Adjust   Enter Select   T Feedback   W Phase   Esc Back"
        if name in RECIPES:
            p.header.append(Row(RECIPES[name][0],"accent"))
        elif name=="gap":
            p.header.append(Row("Recompute the minimum correction on each active decision.","accent"))
        else:
            p.header.append(Row("Keep this layer’s vectors and strengths.","accent"))
        keep=name=="current"
        brief=(f"   ·   {d['on']}/{d['every']} × {d['times'] or '∞'}" if d["repeat"] else f"   ·   {d['on']} decisions")
        p.add(("Start tracking" if track else "Start loop" if d["repeat"] else "Arm once")+("   ·   keep vectors" if keep else "   ·   replace vectors")+brief,"armhook",role="good")
        p.add(f"Action      {name}","hookpick","name")
        if name=="gap":
            p.add("A B target  "+d["gap"],"hookfield","gap")
        p.add("Mode        "+("Feedback" if track else "Repeat" if d["repeat"] else "Once"),"hookpick","repeat")
        p.add("Phase       "+d["scope"],"hookpick","scope")
        if not keep:
            p.add(("Cap         " if track or name=="gap" else "Strength    ")+str(d["percent"])+"%","hookpick","percent")
        if track:
            p.add(f"Target      {d['target']:+g}σ from baseline","hookpick","target")
            p.add(f"Baseline    {d['warm']} unsteered decisions","hookpick","warm")
            p.add(f"Memory      {d['memory']} decisions","hookpick","memory")
        p.add("After       "+(d["after"] or "Start immediately"),"hookfield","after")
        p.add(f"Wait        {d['wait']} decisions","hookpick","wait")
        p.add((f"Budget      ≤{d['on']} changes" if track else f"On          {d['on']} decisions"),"hookpick","on")
        if d["repeat"]:
            p.add(f"Every       {d['every']} decisions","hookpick","every")
            p.add(("Blocks      " if track else "Bursts      ")+(str(d["times"]) if d["times"] else "Until call ends"),"hookpick","times")
        p.add("Edit as a command…","hookcommand")
        p.foot=("Uses recent drift. Only acts below target. A score cannot guarantee behavior." if track else
                "Counts accepted decisions in this phase. Each model call starts clean.")
        return p

    def tune(self,w):
        d=self.view.data
        f=self.frame
        p=Pane("Tune live feedback","↑↓ Choose   ± Adjust   Enter Select   Esc Cancel","↑↓ Pick  ± Adjust  ↵ Select")
        if "step" not in d:
            d["step"]=self.state.step
        if self.state.busy and "frame" not in d and observed(f):
            d["pending"]=f
            p.add("Waiting for the previous edit…","back")
            return p
        if "pending" in d:
            source=d["pending"]
            receipt=(source.get("completion"),source.get("layer"),source.get("revision"),"loop-tune",f.get("revision"))
            if (self.state.acknowledged==receipt and self.state.step==d["step"]
                    and f.get("completion")==source.get("completion")):
                if not observed(f):
                    p.add("Refreshing feedback…","back")
                    return p
                source=dict(source,revision=f["revision"])
            if not matches(f,identity(source)):
                p.add("Model call or steering changed. Reopen B.","back")
                return p
            d.pop("pending")
        if self.state.step!=d["step"] or ("frame" in d and not matches(f,identity(d["frame"]))):
            p.add("Model call or steering changed. Reopen B.","back")
            return p
        if not observed(f):
            p.add("Waiting for an active tracker…","back")
            return p
        s=f.get("loop") or {}
        if not s.get("warm") or s.get("state")=="done":
            p.add("Set up a new tracker…","track")
            return p
        if f.get("tune_version")!=1 or not f.get("track_cap"):
            p.add("Update the decoder to adjust live feedback.","back")
            return p
        if "frame" not in d:
            d["frame"]=f
            d["base"]=dict(target=s["target"],memory=s["memory"],cap=round(f["track_cap"],8))
            d.update(d["base"])
        p.header.append(Row(f"{s['state'].upper()}   ·   {s['scored']} evaluated   ·   {s['hits']} edits","good"))
        p.header.append(Row(f"Baseline {s['samples']}/{s['warm']}   ·   {s['used']}/{s['on']} spent this block","muted"))
        p.add("Apply and keep baseline","applytune",role="good")
        for k,label in (("target","Target"),("memory","Memory"),("cap","Cap")):
            def fmt(v):
                return f"{v:+g}σ" if k=="target" else amount(v,3) if k=="cap" else f"{v} decisions"
            line=fmt(d["base"][k])
            if d[k]!=d["base"][k]:line+=" → "+fmt(d[k])
            p.add(f"{label:<11} {line}","hookpick",k)
        p.para("Changing the target resets accumulated error. The direction, baseline, progress and remaining budget stay in place.",w,"muted")
        p.foot="U undoes the adjustment without repeating any decisions."
        return p

    def feedback(self,w):
        p=Pane("Feedback measurements","↑↓ Scroll   Esc Back   Q Close","↑↓ Scroll  Esc Back",scroll=True)
        s=self.frame.get("loop",{})
        if not s.get("warm") or not matches(self.frame,identity(self.view.data["frame"])):
            p.add("Call or steering changed. Reopen B.","back")
            return p
        p.header.append(Row(f"{s['samples']} baseline decisions   ·   mean {s['mean']:.5g}   ·   σ {s['sigma']:.5g}","accent"))
        p.add(f"{s['scored']} evaluated   ·   {s['below']} below target")
        p.add(f"{s['hits']} changes   ·   {s['limited']} hit the strength cap")
        if s["shortfall"]>0:
            pct=100*(1-s["residual_shortfall"]/s["shortfall"])
            p.add(f"{pct:.1f}% of total projection shortfall corrected",role="good")
        if s.get("history"):
            recent=s["history"][-max(1,w-5):]
            history=recent.replace(".","·").replace("-","−")
            p.add(f"  {history}","",role="accent")
            p.para("Latest on right   · met   − skipped   + corrected   ! capped",w,"muted")
            p.para(f"Last {len(recent)} decisions   {recent.count('.')} met   {recent.count('-')} skipped   "
                   f"{recent.count('+')} corrected   {recent.count('!')} capped",w)
        if self.frame.get("track_cap"):
            p.para(f"Current edit {amount(self.frame.get('net_strength'),3)} of the residual norm. "
                   f"Cap {amount(self.frame['track_cap'],3)}. Counts include earlier settings.",w)
        p.para("Each score projects the current activation onto the signed edit direction. σ measures variation during the baseline. Drift averages recent misses above and below the target.",w)
        p.para("Shortfall compares the same activation before and after each edit. It does not measure answer quality or later behavior.",w,"muted")
        return p

    @staticmethod
    def hook_line(d):
        command="track" if d.get("tracking") else "loop" if d["repeat"] else "hook"
        name=d["name"]
        text=f"{command} {name}"
        if name=="gap": text+=" "+d["gap"]
        if name!="current": text+=f" {d['percent']}%"
        text+=f" {d['scope']} on={d['on']} wait={d['wait']}"
        if d["repeat"]: text+=f" every={d['every']} times={d['times']}"
        if d.get("tracking"):text+=f" warm={d['warm']} memory={d['memory']} target={d['target']:g}"
        if d["after"]: text+=f" after={d['after']}"
        return text

    def adjust_hook(self,k,step):
        d=self.view.data
        if k=="repeat":
            modes=[(True,False),(False,False)]
            if d["name"]!="gap":modes.append((True,True))
            d[k],d["tracking"]=modes[(modes.index((d[k],d["tracking"]))+step)%len(modes)]
            return
        options=dict(name=tuple(RECIPES)+("current","gap"),scope=HOOK_PHASES,percent=range(1,11),
                     cap=(.001,.0025,.005,.0075,.01,.015,.02,.025,.03,.04,.05,.06,.07,.08,.09,.10),
                     warm=(4,8,16,24,32,48,64,128,256),memory=(1,2,4,8,12,16,24,32,64),
                     target=(-3,-2,-1,-.5,0,.25,.5,.75,1,1.5,2,2.5,3),
                     on=(1,2,4,8,12,16,24,32,64,128),every=(1,2,4,8,12,16,24,32,48,64,96,128,256),
                     times=(1,2,3,4,5,8,12,16,32,64,0),wait=(0,1,2,4,8,16,32,64,128,256))
        choices=list(options[k])
        if k=="every":
            choices=[v for v in choices if v>=d["on"]]
        if d[k] not in choices:
            choices.append(d[k])
            if k in ("target","memory","cap"):choices.sort()
        pos=choices.index(d[k])+step
        if self.view.kind=="tune":
            pos=max(0,min(pos,len(choices)-1))
        d[k]=choices[pos%len(choices)]
        if k=="on": d["every"]=max(d["on"],d["every"])
        if k=="name":
            if d[k]=="gap":d["tracking"]=False
            d["scope"]=RECIPES[d[k]][1] if d[k] in RECIPES else self.frame.get("edit_phase","all")

    def phases(self,w):
        f=self.view.data["frame"]
        p=Pane("When to steer","↑↓ Choose   Enter Apply   Esc Cancel","↑↓ Pick  ↵ Apply")
        p.header=[Row("Applies to all vectors in this generation.","muted")]
        phases=[("all","All decisions"),("thinking","Thinking only"),("answer","Answer only")]
        if f.get("loop_version")==1: phases.append(("tool","Tool calls only"))
        for scope,title in phases:
            label=("● " if f.get("edit_phase")==scope else "  ")+title
            p.add(label,"choosephase",scope)
        p.para("The decoder switches at the marker. Prior changes to the prefix can still affect later tokens.",w)
        p.foot="The next model call starts with no edits."
        return p

    def steer(self, w):
        frame = self.frame
        vectors = frame.get("vectors", [])
        title = compact(["Steer", "1 vector" if len(vectors) == 1 else f"{len(vectors)} vectors",
                         f"net {amount(frame.get('net_strength'), 2)}", f"revision {frame['revision']}" if "revision" in frame else ""], w - 6)
        panel = Pane(title, "↑↓ Choose   Enter Open   Tab Vector   U Undo   C Clear", "↑↓ Pick  ↵ Open  U Undo")
        if frame.get("phase_version")==1:
            panel.header.append(Row("W   When to steer  ·  "+frame["edit_phase"],"accent"))
        for v in vectors:
            state = "on " if v["enabled"] else "off"
            label = compact([state, amount(v["strength"]), fit(v["name"], max(10, w - 34)), v["id"]], w-2)
            panel.add(label, "vector", v, "good" if v["enabled"] else "muted")
        if vectors:
            panel.foot = first_fit(w, "Tab Select   +/− Scale   Space Toggle   X Remove   U Undo",
                                   "± Scale   Space Toggle   X Remove", "± Scale  X Remove")
        else:
            panel.foot = first_fit(w, "Changes last for this generation. Save a preset to use them again.", "Edits last one generation.")
        for label, key, target in (("Edit concepts", "E", "edit"), ("Contrast two examples", "S", "steer"),
                                   ("Pin words or token IDs", "P", "watch"), ("Compare pinned tokens", "A", "compare"),
                                   ("Presets", "G", "presets"),
                                   ("Separate prompt probe", "I", "probe"), ("Vector command", "V", "command")):
            panel.add(f"{key}   {label}", target)
        if frame.get("phase_version")==1:
            panel.add("W   When to steer","phases")
        if frame.get("loop_version")==1:
            panel.add("B   Hooks and loops","hooks")
        if frame.get("refit_version")==1 and frame.get("pin_ids") and frame.get("candidates"):
            panel.add("N   Refit and remove pinned tokens…", "refit", (frame,list(dict.fromkeys(frame["pin_ids"]))))
        if frame.get("gap_version")==1:
            panel.add("K   Maintain a minimum J score gap…","gap")
        if frame.get("gap_result"):
            panel.header.append(Row(gap_line(frame["gap_result"],w),"tag"))
        if frame.get("refit_result"):
            removed = sum(r["removed"] for r in frame["refit_result"])
            panel.header.append(Row(f"Refit at {frame['position']:,}    sum of coefficients removed {removed:.4f}", "tag"))
        if frame.get("undo"):
            panel.add("U   " + frame["undo"], "undo", role="accent")
        if vectors:
            panel.add("C   Clear this turn’s vectors", "clear", role="warn")
        return panel

    def compare(self, w):
        f = self.frame
        p = Pane("Compare pins  /  A vs B", "↑↓ Select   Space Switch side   E Draft edit   P Pins   Esc Back",
                 "↑↓ Pick  Space Swap  E Edit  P Pins")
        ids = tuple(dict.fromkeys(f.get("pin_ids", ())))
        if not observed(f) or len(ids)<2:
            p.header = [Row(s,"muted") for s in wrap("Pin at least two tokens to compare them while the model works.", w)]
            p.add("P   Set pins", "watch")
            p.add("How comparisons work", "topic", 12)
            return p
        bound = (f.get("checkpoint"), ids)
        if self.view.data.get("bound") != bound:
            self.view.index = self.view.offset = 0
            self.view.data["bound"] = bound
            self.groups.setdefault(bound, {ids[0]})
        group = self.groups[bound]
        a = [i for i in ids if i in group]
        b = [i for i in ids if i not in group]
        stats = contrast_stats(f, a, b)
        if not a or not b:
            p.header.append(Row("Put at least one token on each side.", "warn"))
        elif not stats:
            p.header.append(Row("Waiting for scores for both groups.", "warn"))
        else:
            value = stats.get("lens_probability")
            diff = ("+" if value > 0 else "") + mass_text(value) if value is not None else "needs full vocabulary"
            p.header.append(Row(compact(["J mass A − scaled B  " + diff,
                                         f"log ratio {delta(stats['log_ratio'])}"], w), "accent"))
            p.header.append(Row(compact(["Mean coef A − B  " + delta(stats.get("coefficient")),
                                         "Edit Δlogit  " + delta(stats.get("logit_delta"))], w)))
        rows = by_id(f)
        p.header.append(Row("    SIDE  TOKEN      " + (" " * (w-47) + "J MASS    J SCORE     COEF" if w>=52 else ""), "muted"))
        for i in ids:
            row = rows.get(i,{})
            name = spell(row.get("token","")) + f"  #{i}"
            prefix = "  A   " if i in group else "  B   "
            if w >= 52:
                name = (padded(name,w-37) + mass_text(row.get("lens_probability")).rjust(10)
                        + delta(row.get("score")).rjust(10) + delta(row.get("coefficient")).rjust(9))
            p.add(prefix+name, "side", (bound, i), "tag" if i in group else "text")
        if stats:
            p.add("E   Draft +A −B steering…", "group-edit", (f,a,b))
            if len(a)==len(b)==1 and f.get("gap_version")==1:
                p.hint="↑↓ Pick   Space Swap   E Fixed edit   K Target gap   P Pins   Esc Back"
                p.add("K   Keep A ahead by a target gap…","gap",(f,a[0],b[0]))
                p.add("How the live target works","topic",15)
        if f.get("gap_result"):
            g=f["gap_result"]
            if g["ids"]==a+b and len(a)==len(b)==1:
                p.header.insert(0,Row(gap_line(g,w),"tag"))
        p.add("How comparisons work", "topic", 12)
        p.foot = first_fit(w, "Each side uses exact pinned IDs. Switching sides leaves steering unchanged.",
                           "Space changes the comparison only.")
        return p

    def vector(self, w):
        frame, v = self.view.data["item"]
        p = Pane(f"Vector  /  {v['id']}", "↑↓ Select   Enter Run   Esc Back", "↑↓ Pick  ↵ Run  Esc Back")
        p.header.extend(Row(s, "muted") for s in wrap(v["name"], w))
        p.header.append(Row(compact([f"L{frame['layer']}", amount(v["strength"], 2),
                                     "enabled" if v["enabled"] else "disabled"], w), "good"))
        if v.get("kind")=="refit":
            p.header.extend(Row(s, "tag") for s in wrap(
                f"Refits {len(v['ids'])} candidate rows on every decision. Strength sets the fraction removed, from 0% to 100%.",w))
        if v.get("kind")=="gap":
            p.header.extend(Row(s,"tag") for s in wrap(
                f"Targets a gap of {v['target']:g} using at most {amount(v['strength'])} of the residual norm. Strength changes this cap.",w))
        for action, label in (("scale", "Set strength"), ("+", "Increase by 1%"), ("-", "Decrease by 1%"),
                              (" ", "Disable" if v["enabled"] else "Enable"), ("x", "Remove this vector")):
            p.add(label, "modify", action)
        p.foot = "U reverses the last vector change for this generation and layer."
        return p

    def presets(self, w):
        data=self.view.data
        step=data.setdefault("step",self.state.step)
        if step!=self.state.step:
            p=Pane("Presets","Esc Back","Esc Back")
            p.add("Model call changed. Reopen G.","back")
            return p
        if "frame" not in data and (observed(self.frame) or self.frame.get("completion")):
            data["frame"]=self.frame
        if "frame" in data and not observed(data["frame"]) and observed(self.frame) and matches(self.frame,identity(data["frame"])):
            data["frame"]=self.frame
        f=data.get("frame", self.frame)
        p = Pane(f"Presets  /  L{f.get('layer', '—')}", "↑↓ Choose   Enter Preview   Esc Back", "↑↓ Pick  ↵ Preview  Esc Back")
        if f.get("vectors"):
            p.add("Save current vectors…", "save", role="good")
        for name in f.get("presets", []):
            info=f.get("preset_info",{}).get(name,{})
            timing="   ·   timed" if info.get("loop") else ""
            p.add(f"Saved   {name}   ·   {info.get('scope','keeps phase')}"+timing, "preset", name)
        for name,(spec,scope) in RECIPES.items():
            p.add(first_fit(w-3, f"{name:<9} {scope:<9}  {spec}",f"{name:<9} {scope}"),"recipe",name)
        p.foot = first_fit(w,"Built-ins use this layer’s J. Saved vectors stay in this chat and checkpoint.",
                           "Choose a token edit to preview.")
        return p

    def recipe(self,w):
        data=self.view.data
        name=data["name"]
        f=data["frame"]
        if not observed(f) and observed(self.frame) and (
                matches(self.frame,identity(f)) or (data.get("first_step") and self.state.step==data["first_step"])):
            f=data["frame"]=self.frame
            data.pop("first_step",None)
            self.activate("readrecipe")
        spec=RECIPES[name][0]
        p=Pane(f"Preview  /  {name}   ·   L{f.get('layer','—')}",
               "± Strength   W Phase   V Refresh   Enter Apply   Esc Back","± Dose  W Phase  V Refresh  ↵ Apply")
        p.header.append(Row(spec,"accent"))
        p.header.append(Row(f"{data['percent']}% of residual norm   ·   {data['scope']}","good"))
        ticket=data.get("preview")
        if ticket:
            snap=ticket.result
            if not matches(self.frame,identity(f)):
                p.header.append(Row("Generation or revision changed. Reopen G.","warn"))
            elif snap is None:
                p.header.append(Row("Reading this decision…","muted"))
            elif not snap.get("ok"):
                p.header.append(Row(snap.get("error","Preview unavailable."),"warn"))
            else:
                table=snap["shifts"]
                cols=[("estimate","J Δ")]
                if "head" in table:
                    if "calibrated" in table:
                        if w>=51:
                            cols.append(("calibrated","Cal Δ"))
                        else:
                            cols=[("calibrated","Cal Δ")]
                    if w>=61 or (w>=51 and "calibrated" not in table):
                        cols.append(("local","Local Δ"))
                    cols.append(("head","Head Δ"))
                width=max(9,w-10*len(cols)-1)
                heading=f"At pos {snap['position']:,}"
                p.header.append(Row(padded(heading,width)+"".join(title.rjust(10) for _,title in cols),"muted"))
                for i,t in enumerate(snap["tokens"]):
                    label=("+" if t["sign"]>0 else "−")+spell(t["token"],t["id"])+f"  #{t['id']}"
                    p.header.append(Row(padded(label,width)+"".join(
                        delta(table[k][data["percent"]-1][i]).rjust(10) for k,_ in cols)))
        p.add("Apply and replace this layer’s vectors","applyrecipe",role="accent")
        p.add("Watch tokens without steering","watchrecipe")
        p.add("Run once or repeat   B","hooks")
        p.add("Change phase   W","recipephase")
        p.add("Increase strength   +","recipeplus")
        p.add("Decrease strength   −","recipeminus")
        p.para("Cal Δ adjusts J Δ for the activation at this position. Head Δ uses the nonlinear head. Future positions can differ. U undoes the change.",w,"muted")
        if not f.get("completion") and not data.get("first_step"):
            p.foot="Preview only. Start a turn and reopen G to apply."
        elif ticket and ticket.result and ticket.result.get("phase") and data["scope"] not in ("all",ticket.result["phase"]):
            p.foot=f"Preview during {ticket.result['phase']}. Armed for {data['scope']} if applied."
        elif f.get("vectors"):
            p.foot=f"Replaces {len(f['vectors'])} vector(s) and sets phase to {data['scope']}."
        else:
            p.foot="Applies to this generation. The agent keeps running."
        return p


    def layers(self, w):
        f = self.frame
        if not observed(f):
            p = Pane("Layer map", "Enter Guide   Esc Back", "↵ Guide  Esc Back")
            p.header = [Row("Waiting for a live model and its layer count.", "warn")]
            p.add("How the lens learns", "topic", 7)
            return p
        n, d = f["n_layer"], f["n_embd"]
        if "bound" not in self.view.data or self.view.data["bound"] != (f["completion"], f.get("checkpoint")):
            self.view.index = f["layer"]
            self.view.data["bound"] = f["completion"], f.get("checkpoint")
            self.view.offset = max(0, f["layer"] - 4)
        focus = f.get("focus", {})
        title = compact([f"{n} layers", f"sampling L{f['layer']}", f"width {d:,}",
                         f"L{focus['layer']} priority · {focus['remaining']} left" if focus else ""], w)
        panel = Pane(title, "↑↓ Browse   Enter Sample   D Evidence   F Prioritize   L Jump",
                     "↑↓ Pick  ↵ Tap  D Data  F Fit")
        if f.get("depth_version")==1:
            panel.hint = "↑↓ Browse   ↵ Sample   D Evidence   Z Depth   F Prioritize   L Jump"
        stats = {s["layer"]: s for s in f.get("layer_stats", [])}
        if "coverage" in f:
            stats.setdefault(f["layer"], {"coverage": f["coverage"]})
        if self.view.data.get("tests"):
            panel.heading = "Layer tests  /  D for evidence"
            panel.hint = "↑↓ Browse   R Finder   D Evidence   J Coverage   ↵ Sample   Z Depth   F Fit"
            panel.short = "↑↓ Pick  D Data  J Coverage  ↵ Tap"
            panel.header.append(Row("    LAYER   WINS    ROLE     AUC   PAIRED      NOW    LATER   LOGIT ERR   METHOD","muted"))
            for layer in range(n):
                entry = stats.get(layer,{})
                steering = entry.get("steering",{})
                recall = entry.get("recall",{})
                held = entry.get("validation",{})
                final = layer == n-1
                method = ("output" if final else "weak" if held.get("provisional") else "prior" if held.get("estimator")=="head_prior_v1"
                          else "measured" if entry.get("coverage")==f["n_embd"] else "partial" if entry.get("coverage") else "—")
                mark = "●" if layer==f["layer"] else "↑" if layer==focus.get("layer") else " "
                wins = f"{steering['beats']}/{steering['n']}" if steering else "—"
                binding = entry.get("binding",{})
                role = f"{binding['positive']}/{binding['pairs']}" if binding else "—"
                auc = f"{recall['auc']:.3f}" if recall else "—"
                pct = amount(recall["paired"],0) if recall else "—"
                err = amount(held.get("logit_error"),2)
                if final and f.get("head_evaluation"):
                    err = amount(f["head_evaluation"]["test"]["new_logits"],2)
                line = (f"{mark} L{layer:<3} {wins:>7} {role:>7} {auc:>7} {pct:>8} "
                        f"{delta(held.get('now_cosine')):>8} {delta(held.get('future_cosine')):>8} "
                        f"{err:>11}   {method}")
                panel.add(line, "setlayer",layer,"good" if mark=="●" else "text")
            panel.foot = "Wins vs controls · Role follows first/second · AUC for “ocean” · cosine now/later"
            return panel
        panel.hint = "↑↓ Pick  ↵ Sample  R Finder  J Tests  D Evidence  Z Depth  F Fit  L Jump"
        panel.short = "↑↓ Pick  J Tests  D Data  ↵ Tap"
        track = min(13, max(0, w - 80))
        headings = "    LAYER    COORDINATES"
        if w >= 42:
            headings += " " * (track + 2 if track else 0) + "   PAIRS  REPEATS"
        if w >= 61:
            headings += "      NOW   METHOD"
        if w >= 76:
            headings += "         WINS"
        panel.header.append(Row(headings,"muted"))
        for layer in range(n):
            entry = stats.get(layer, {})
            prefix = ("●" if layer == f["layer"] else " ") + f" L{layer:<3}  "
            l_spans = []
            if layer == f["layer"]:
                l_spans.append((0, 1, "bold:good"))
                l_spans.append((2, 6, "bold:teal"))
            else:
                l_spans.append((2, 6, "blue"))
            if layer == n - 1:
                count = f.get("head_count", f.get("head_samples", "—"))
                line = first_fit(w - 10, f"Output head    {count} clean observations", f"Output · {count} clean", "Output")
                l_spans.append((len(prefix), len(prefix) + len("Output"), "bold:purple"))
            elif "layer_stats" not in f and not entry:
                line = "No coverage report"
            else:
                axes = entry.get("coverage", 0)
                line = f"{axes:>5} / {d:<5}"
                if track:
                    bar_offset = len(prefix) + len(line) + 2
                    ratio = (axes / d) if d else 0.0
                    bar_str, bar_sp = _frac_bar_with_spans(ratio, track, bar_offset, "wake" if ratio >= 0.8 else "cobalt")
                    line += "  " + bar_str
                    l_spans.extend(bar_sp)
                if w >= 42:
                    line += f"  {entry.get('pairs', 0):>6}    {entry.get('repeated', 0):>6}"
                if w >= 61:
                    result = entry.get("validation", {})
                    method = ("weak" if result.get("provisional") else "prior + data" if result.get("estimator") == "head_prior_v1"
                              else "measured" if axes==f["n_embd"] else "partial" if axes else "waiting")
                    cos_s = f"{delta(result.get('now_cosine')):>7}"
                    m_start = len(prefix) + len(line) + 2 + len(cos_s) + 3
                    line += f"  {cos_s}   {method}"
                    m_tone = {"measured": "good", "prior + data": "teal", "partial": "warn", "weak": "bad"}.get(method, "dim")
                    l_spans.append((m_start, m_start + len(method), m_tone))
                if focus.get("layer") == layer:
                    prefix = "↑" + prefix[1:] if layer != f["layer"] else prefix
                    if layer != f["layer"]:
                        l_spans.append((0, 1, "bold:warn"))
            if w >= 76:
                checks = entry.get("steering")
                wins = f"{checks['beats']}/{checks['n']}" if checks else "—"
                line = padded(line,cell_len(headings)-cell_len(prefix)-8) + wins.rjust(6)
            panel.add(prefix + line, "setlayer", layer, "good" if layer == f["layer"] else "text", spans=tuple(l_spans))
        panel.foot = f.get("optimizer") or "● Current tap    F prioritizes a layer without moving the tap."
        return panel

    def depth(self, w):
        f, data = self.frame, self.view.data
        p = Pane("Depth  /  one decision across layers", "Z Capture   P Pins   Esc Back", "Z Capture  P Pins")
        if "ticket" not in data:
            if not observed(f):
                p.header = [Row("Waiting for this chat’s next decision.", "muted")]
            elif f.get("depth_version")!=1:
                p.header = [Row("The connected decoder needs the layer snapshot update.", "warn")]
            else:
                ids = list(data.get("ids",f.get("pin_ids",())))
                if "token" in data:
                    ids.insert(0,data["token"])
                if not ids:
                    ids = [a["id"] for a in f.get("candidates",())[:4]]
                if not ids:
                    ids = [a["id"] for a in f.get("decoder_top",())[:4]]
                ids = list(dict.fromkeys(ids))[:16]
                if ids:
                    data["source"] = f
                    data["ticket"] = self.session.read_depth(ids,identity(f))
                else:
                    p.header = [Row("No token directions yet. Press P to choose words.", "warn")]
            if "ticket" not in data:
                p.add("How layer snapshots work","topic",14)
                return p
        snapshot = data["ticket"].result
        if snapshot is None:
            p.header = [Row("Reading one decision across layers…", "accent")]
            p.foot = "You can leave this view and keep steering."
            return p
        if not snapshot.get("ok"):
            p.header = [Row(line,"warn") for line in wrap(snapshot.get("error") or "Capture failed.",w)]
            p.add("Capture again","depth")
            p.add("How layer snapshots work","topic",14)
            return p
        ids, labels = snapshot["ids"], snapshot["labels"]
        if not data.get("ready"):
            self.view.index = snapshot["layer"]
            data["ready"] = True
        index = data.get("column",0)%len(ids)
        values = "scores" if data.get("raw") else "alignment"
        current = matches(f,identity(snapshot))
        tag = "edited" if snapshot["applied"] else "clean"
        p.heading = compact([f"Depth  ·  pos {snapshot['position']:,}", f"{snapshot['captured']} layers",
                             f"r{snapshot['revision']} {tag}", "" if current else "history"],w-7)
        p.hint = "↑↓ Layer   ↵ Evidence   Tab Token   J Metric   Z Refresh   Esc Back"
        p.short = "↵ Data  Tab Token  J Mode  Z New"
        word = spell(labels[index])
        mode = "J score" if data.get("raw") else "Alignment"
        p.header.append(Row(compact([mode, f"{word}  #{ids[index]}",f"token {index+1}/{len(ids)}"],w),"accent"))
        source = data["source"]
        layers = snapshot["layers"]
        peak = max([abs(row[values][index]) for row in layers if row.get(values) and
                    row[values][index] is not None]+[1.e-9])
        # Signature 24-bit dual-row half-block ('▀') live activation heatmap + split-pane Dual Braille & Top Directions!
        if layers and ids and w >= 50 and self.height >= 22:
            all_vals = [abs(v) for row in layers for v in (row.get(values) or ()) if v is not None]
            hm_peak = max(all_vals + [1.e-9])
            use_split = (w >= 76 and len(layers) >= 2)
            if use_split:
                right_w = min(56, max(44, (w * 46) // 100)) if w >= 112 else max(36, w - 39)
                left_w = max(32, w - right_w - 3)
            else:
                left_w, right_w = w, 0
            hm_tokens = min(len(ids), max(2, (left_w - 11) // 5))
            hm_cols = [(index + i) % len(ids) for i in range(hm_tokens)]
            cell_rep = min(8, max(3, ((left_w - 11) // max(1, hm_tokens)) - 1))
            col_gap = " " if (11 + hm_tokens * (cell_rep + 1) <= left_w) else ""
            # Pack up to 12 layers into 6 half-block rows (sampling evenly when model has >12 layers).
            max_hm_layers = 12 if self.height >= 30 else 8
            if len(layers) <= max_hm_layers:
                sampled = list(range(len(layers)))
            else:
                sampled = [round(k * (len(layers) - 1) / (max_hm_layers - 1)) for k in range(max_hm_layers)]

            left_rows = []
            # Row 0: Heatmap header + diverging 24-bit swatch legend
            leg_l = "−1.0 "
            leg_n = 7
            leg_r = " +1.0"
            leg_plain = leg_l + ("▄" * leg_n) + leg_r
            hm_title = "  Heatmap  "
            hdr_line = hm_title + leg_plain
            hdr_spans = [(2, 9, "bold:teal")]
            leg_start = len(hm_title) + len(leg_l)
            for li in range(leg_n):
                lv = -1.0 + 2.0 * li / (leg_n - 1)
                hdr_spans.append((leg_start + li, leg_start + li + 1, ("heat_swatch", lv, True)))
            left_rows.append((hdr_line, hdr_spans, "muted"))
            # Row 1: Column token labels aligned directly over each heatmap column
            tok_hdr = "           " + col_gap.join(fit(spell(labels[ci]), cell_rep).center(cell_rep) for ci in hm_cols)
            if cell_len(tok_hdr) <= left_w:
                left_rows.append((tok_hdr, [(11, 11 + cell_rep, "bold:blue")], "muted"))
            # Rows 2..N: Half-block ('▀') layer pairs
            for pair_i in range(0, len(sampled), 2):
                r_top = layers[sampled[pair_i]]
                r_bot = layers[sampled[pair_i + 1]] if pair_i + 1 < len(sampled) else None
                t_lbl = f"L{r_top['layer']:02d}"
                b_lbl = f"{r_bot['layer']:02d}" if r_bot is not None else "  "
                prefix_hm = f"  {t_lbl}–{b_lbl}   " if r_bot is not None else f"  {t_lbl}      "
                row_txt = prefix_hm
                hm_spans = [(2, len(prefix_hm.rstrip()), "dim")]
                for col_pos, ci in enumerate(hm_cols):
                    if col_pos > 0 and col_gap:
                        row_txt += col_gap
                    t_nums = r_top.get(values, ())
                    b_nums = r_bot.get(values, ()) if r_bot is not None else ()
                    tv = (t_nums[ci] / hm_peak) if (ci < len(t_nums) and t_nums[ci] is not None) else None
                    bv = (b_nums[ci] / hm_peak) if (ci < len(b_nums) and b_nums[ci] is not None) else None
                    c_off = len(row_txt)
                    is_cur = (ci == index) and (
                        r_top["layer"] == snapshot["layer"]
                        or (r_bot is not None and r_bot["layer"] == snapshot["layer"])
                    )
                    if is_cur and cell_rep >= 3:
                        mid = cell_rep // 2
                        row_txt += ("▀" * mid) + "◈" + ("▀" * (cell_rep - mid - 1))
                        hm_spans.append((c_off, c_off + mid, ("heat2", tv, bv, True)))
                        hm_spans.append((c_off + mid, c_off + mid + 1, ("heat_cross", tv if r_top["layer"] == snapshot["layer"] else bv, True)))
                        hm_spans.append((c_off + mid + 1, c_off + cell_rep, ("heat2", tv, bv, True)))
                    else:
                        row_txt += "▀" * cell_rep
                        hm_spans.append((c_off, c_off + cell_rep, ("heat2", tv, bv, True)))
                left_rows.append((row_txt, hm_spans, "text"))

            if use_split:
                # Right Bento inspector pane: 2-row btop++ dual-series inverted Braille chart + Top-Activated Direction Cards!
                pos_vals = [max([0.0] + [v for v in (row.get(values) or ()) if v is not None and v > 0]) for row in layers]
                neg_raw = [max([0.0] + [-v for v in (row.get(values) or ()) if v is not None and v < 0]) for row in layers]
                has_neg = max(neg_raw, default=0.0) > 1e-9
                if has_neg:
                    bot_vals, bot_tag = neg_raw, "↓ Neg"
                else:
                    bot_vals = []
                    for row in layers:
                        nums = [abs(v) for v in (row.get(values) or ()) if v is not None]
                        bot_vals.append((max(nums) - (sum(nums) / len(nums))) if len(nums) >= 2 else 0.0)
                    bot_tag = "↓ Spd"
                max_pos = max(pos_vals, default=0.0)
                max_bot = max(bot_vals, default=0.0)
                pos_lbl = (f"+{max_pos:.2f}" if data.get("raw") else f"+{max_pos:.0%}")
                bot_lbl = (f"-{max_bot:.2f}" if (has_neg and data.get("raw")) else
                           f"-{max_bot:.0%}" if has_neg else
                           f"{max_bot:.2f}" if data.get("raw") else f"{max_bot:.0%}")
                chart_cols = min(22, max(10, right_w - 17))
                (top_b, top_sp), (bot_b, bot_sp) = _design["dual_braille_chart_spans"](
                    pos_vals, bot_vals, cols=chart_cols, offset=0, top_tone="cobalt", bot_tone="thermal",
                    top_max=hm_peak, bot_max=hm_peak if has_neg else None,
                )
                right_rows = []
                # Right row 0: Dual-chart title
                rt0 = "◈ Layer Profile  ↑ Pos / ↓ Neg" if (has_neg and right_w >= 34) else ("◈ Layer Profile · ↑Pos ↓Spd" if not has_neg else "◈ Energy · ↑Pos ↓Neg")
                rt0_sp = [(0, 1, "bold:teal"), (2, min(len(rt0), 15), "bold:ink")]
                if "↑" in rt0:
                    ui = rt0.find("↑")
                    rt0_sp.append((ui, ui + 5, "teal"))
                if "↓" in rt0:
                    di = rt0.find("↓")
                    rt0_sp.append((di, len(rt0), "warn"))
                right_rows.append((rt0, rt0_sp))
                # Right row 1 & 2: Upper upward Braille + Lower mirrored inverted Braille
                rb1 = f"↑ Pos  {top_b}  {pos_lbl}"
                rb1_sp = [(0, 5, "bold:teal"), *shift_spans(top_sp, 7), (len(rb1) - len(pos_lbl), len(rb1), "good")]
                rb2 = f"{bot_tag}  {bot_b}  {bot_lbl}"
                rb2_sp = [(0, len(bot_tag), "bold:warn"), *shift_spans(bot_sp, len(bot_tag) + 2), (len(rb2) - len(bot_lbl), len(rb2), "bad" if has_neg else "warn")]
                right_rows.append((rb1, rb1_sp))
                right_rows.append((rb2, rb2_sp))
                # Right row 3: Top-Activated Directions heading
                cur_layer_row = next((r for r in layers if r["layer"] == snapshot["layer"]), layers[-1])
                cur_nums = cur_layer_row.get(values, ())
                ranked = sorted(
                    ((ci, cur_nums[ci]) for ci in range(min(len(ids), len(cur_nums))) if cur_nums[ci] is not None),
                    key=lambda pair: -abs(pair[1]),
                )
                top_hdr = f"◈ Top Directions · L{cur_layer_row['layer']}"
                right_rows.append((top_hdr, [(0, 1, "bold:purple"), (2, len(top_hdr), "bold:purple")]))
                # Right rows 4..: Top-Activated Direction Cards (#1..#5)
                max_cards = min(5, max(2, len(left_rows) - 4), len(ranked))
                lbl_w = 11 if right_w >= 46 else 8
                val_w = 7 if data.get("raw") else 7
                bar_w = min(10, max(5, right_w - 4 - lbl_w - val_w - 5))
                for rk_i, (ci, rv) in enumerate(ranked[:max_cards], 1):
                    rk_s = f"#{rk_i}"
                    nm_s = padded(fit(spell(labels[ci]), lbl_w), lbl_w)
                    val_s = (f" {rv:+.2f} " if data.get("raw") else f" {rv:+.0%} ").rjust(val_w)
                    tone_b = "cobalt" if rv >= 0 else "thermal"
                    bar_o = len(rk_s) + 1 + len(nm_s) + 1
                    bar_s, bar_sp = _frac_bar_with_spans(abs(rv) / hm_peak, bar_w, bar_o, tone_b)
                    card_t = f"{rk_s} {nm_s} {bar_s} {val_s}"
                    v_off = len(card_t) - len(val_s)
                    v_role = "pill:good" if rv > 0 else "pill:bad" if rv < 0 else "dim"
                    card_sp = [
                        (0, len(rk_s), "bold:blue"),
                        (len(rk_s) + 1, len(rk_s) + 1 + len(nm_s), "bold:ink" if ci == index else "ink"),
                        *bar_sp,
                        (v_off, v_off + len(val_s), v_role),
                    ]
                    right_rows.append((card_t, card_sp))
                total_split_rows = max(len(left_rows), len(right_rows))
                for ri in range(total_split_rows):
                    lt, ls, lrole = left_rows[ri] if ri < len(left_rows) else ("", [], "text")
                    rt, rs = right_rows[ri] if ri < len(right_rows) else ("", [])
                    pad_l = set_cell_size(fit(lt, left_w), left_w)
                    div_o = len(pad_l)
                    if rt:
                        fit_r = fit(rt, right_w)
                        comb_t = pad_l + " │ " + fit_r
                        comb_sp = [
                            *shift_spans(ls, 0, len(pad_l)),
                            (div_o + 1, div_o + 2, "dim"),
                            *shift_spans(rs, div_o + 3, len(comb_t)),
                        ]
                        p.header.append(Row(comb_t, lrole, spans=tuple(comb_sp)))
                    else:
                        p.header.append(Row(pad_l, lrole, spans=tuple(shift_spans(ls, 0, len(pad_l)))))
            else:
                for lt, ls, lrole in left_rows:
                    p.header.append(Row(lt, lrole, spans=tuple(ls)))
        label_width = 10 if w>=60 else 9
        method_width = 13 if w>=48 else 0
        space = max(0, w-8-method_width)
        count = min(len(ids),max(1,(space-10)//label_width),5)
        bar_width = min(13,max(0,(space-count*label_width-3)//2))
        show = [(index+i)%len(ids) for i in range(count)]
        headings = "".join((" "*(label_width-cell_len(name))+name)
                           for i in show for name in (fit(spell(labels[i]),label_width-2),))
        if bar_width>=3:
            headings += "  " + ("−" + " "*max(0,bar_width*2-1) + "+")
        else:
            bar_width = 0
        p.header.append(Row("   L   "+("METHOD".ljust(method_width) if method_width else "")+headings,"muted"))
        def display(x):
            if x is None:
                return "—"
            return (f"{x:+.3f}" if data.get("raw") else f"{x:+.2%}")
        for layer in layers:
            numbers = layer.get(values,[None]*len(ids))
            x = numbers[index]
            method = {"regularized":"prior + data","provisional":"weak","missing":"unmeasured","measured":"measured",
                      "partial":"partial","head":"output"}[layer["method"]]
            line = f" L{layer['layer']:<3}"
            d_spans = [(1, 5, "bold:teal" if layer["layer"] == snapshot["layer"] else "blue")]
            if method_width:
                m_off = len(line)
                line += method.ljust(method_width)
                m_tone = {"measured": "good", "prior + data": "teal", "partial": "warn", "weak": "bad", "output": "purple"}.get(method, "dim")
                d_spans.append((m_off, m_off + len(method), m_tone))
            for i_tok in show:
                val = numbers[i_tok]
                cell_s = display(val).rjust(label_width)
                c_off = len(line)
                line += cell_s
                if val is not None:
                    d_spans.append((c_off, c_off + len(cell_s), ("heat_fg", max(-1.0, min(1.0, val / peak)), True)))
                else:
                    d_spans.append((c_off, c_off + len(cell_s), "dim"))
            if x is not None and bar_width:
                filled = round(bar_width*abs(x)/peak)
                neg_s = ("━"*(filled if x<0 else 0)).rjust(bar_width)
                pos_s = "━"*(filled if x>0 else 0)
                b_off = len(line) + 2
                line += "  " + neg_s + "│" + pos_s
                if x < 0 and filled:
                    d_spans.append((b_off + bar_width - filled, b_off + bar_width, "bold:bad"))
                d_spans.append((b_off + bar_width, b_off + bar_width + 1, "dim"))
                if x > 0 and filled:
                    d_spans.append((b_off + bar_width + 1, b_off + bar_width + 1 + filled, "bold:good"))
            p.add(line,"layerproof",(source,layer["layer"]),"muted" if method in ("partial","unmeasured") else "text", spans=tuple(d_spans))
        p.foot = ("Earlier revision. Press Z to sample the active decision." if not current else
                  "Bars show the first token. Partial layers have limited evidence. D explains." if w>=73 else
                  "D explains. Bars show the first token.")
        return p

    def evidence(self, w):
        f, layer = self.view.data["item"]
        panel = Pane(f"L{layer}  /  calibration evidence", "↑↓ Scroll   F Prioritize   Enter Sample   Esc Layers",
                     "↑↓ Scroll  F Fit  ↵ Tap", scroll=True)
        stats = next((s for s in f.get("layer_stats", ()) if s["layer"] == layer), {})
        if "steering" in stats:
            panel.add("Steering against matched controls", role="accent")
            for line in intervention_lines(stats["steering"]):
                panel.para(line, w)
        if "dose" in stats:
            panel.add("Response to increasing doses   ·   Y to compare",role="accent")
            for line in dose_lines(stats["dose"]):
                panel.para(line,w)
        if layer == f["n_layer"] - 1:
            panel.add("Output head", role="accent")
            panel.para(f"{f.get('head_count', '—')} clean observations on this checkpoint and adapter mix.", w)
            panel.para("The analytic Jacobian differentiates the actual output head as all lanes move together. Edited activations are excluded from updates.", w)
            if "head_relative_error" in f and layer == f["layer"]:
                panel.para(f"Relative head reconstruction error at position {f['position']:,}   {f['head_relative_error']:.4%}", w, "good")
            panel.para("Head reconstruction checks implementation agreement. It does not measure predictive accuracy on a new context.", w, "muted")
            if f.get("head_evaluation"):
                panel.add("Held-out head changes",role="accent")
                for line in head_lines(f["head_evaluation"]):
                    panel.para(line, w)
        else:
            axes = stats.get("coverage", 0)
            panel.add("Measured coordinates", role="accent")
            panel.para(f"{axes:,} / {f['n_embd']:,} coordinates ({axes/f['n_embd']:.2%})   ·   {stats.get('pairs', 0):,} pairs   ·   {stats.get('repeated', 0)} axes repeated", w)
            panel.add("Held-out interventions",role="accent")
            validation = stats.get("validation")
            if validation:
                for line in validation_lines(validation):
                    panel.para(line, w)
                panel.para("Cosine compares predicted and measured change directions. +1 points the same way, 0 has no alignment and −1 points the opposite way.",w,"muted")
                panel.para("Relative error compares changes across 192 output rows. A zero-change prediction scores 100%. Lower is better.", w, "muted")
            else:
                panel.para("No held-out evaluation for this layer yet. Counts measure coverage only.", w, "warn")
            panel.para("Each pair perturbs one coordinate in opposite directions. F prioritizes up to eight more matched probes on spare capacity.", w)
        if "binding" in stats:
            panel.add("Role selection",role="accent")
            for line in binding_lines(stats["binding"]):
                panel.para(line,w)
        if "recall" in stats:
            panel.add("Held-word readout",role="accent")
            for line in recall_lines(stats["recall"]):
                panel.para(line,w)
        panel.foot = f"At position {f['position']:,}   ·   {f.get('checkpoint','')}"
        return panel

    def trace(self, w):
        recent = self.view.data.get("held", self.state.recent)
        held = "held" in self.view.data
        title = f"Recent decisions  ·  {len(recent)}" + ("  /  held" if held else "  /  newest first")
        p = Pane(title, "↑↓ Browse   Enter Inspect   H Follow live   Esc Back", "↑↓ Pick  ↵ Inspect  H Follow")
        if not recent:
            p.header = [Row("No samples captured yet.", "warn")]
            p.add("How to read the trace", "topic", 8)
            return p
        phases = w >= 49 and any(phase_name(x) for x in recent)
        p.header = [Row(first_fit(w, "  POSITION   LAYER   REV    " +
                                 ("PHASE       " if phases else "") + "WATCHED OR LEADING FIT",
                                 "  POSITION   LAYER   REV    " + ("PHASE       " if phases else "") + "FIT",
                                 "  POS    L   REV  FIT"), "muted")]
        for x in reversed(recent):
            values = x.get("watched") or x.get("atoms") or []
            pairs = [fit(spell(a["token"],a["id"]), 12) + f" {a['coefficient']:.2f}" for a in values]
            if w < 40:
                prefix = f"{x['position']:5}  L{x['layer']:<2} {x['revision']:3}{'*' if x['applied'] else ' '} "
            else:
                prefix = f"{x['position']:8,}   L{x['layer']:<3}   {x['revision']:3}{'*' if x['applied'] else ' '}  "
            if phases:
                prefix += f"{phase_name(x) or '—':<12}"
            label = compact(pairs, w - len(prefix) - 2, "   ") if pairs else "calibrating"
            p.add(prefix + (label or (pairs[0] if pairs else "")), "review", x, "good" if x["applied"] else "text")
        p.foot = first_fit(w, "* Applied edit    One row per sampled decision    History is read-only",
                          "* Applied edit   ·   Read-only", "* Applied edit")
        return p

    def details(self, w):
        f = self.frame
        p = Pane("Measurements  /  current decision", "↑↓ Scroll   PgUp PgDn   ? Guide   Esc Back",
                 "↑↓ Scroll  ? Guide  Esc Back", scroll=True)

        def info(label, value, role="text"):
            p.para(label + "    " + str(value), w, role)

        if not observed(f):
            p.para(f.get("error", "Waiting for this chat’s decoder."), w, "warn")
            p.para("Live diagnostics start with the first decision token. Use Trace for earlier samples and ? for the guide.", w)
            return p
        if f.get("edit_check"):
            c=f["edit_check"]
            p.add(f"Edit check   ·   {c['rows']} tokens at position {f['position']:,}",role="accent")
            if "calibrated_error" in c:
                info("Prediction error",f"raw J {amount(c['average_error'],2)}   ·   calibrated {amount(c['calibrated_error'],2)}")
            else:
                info("Prediction error",f"{amount(c['average_error'],2)} relative to reconstructed head change")
            info("Nonlinearity",f"{amount(c['nonlinear_error'],2)} relative to local derivative")
            info("Direction cosine",f"average vs local {delta(c['average_local'])}   ·   average vs head {delta(c['average_head'])}")
            p.para("Compares the learned estimate and this position’s derivative with the nonlinear output head. Select a token on Live for its signed changes.",w,"muted")
        p.add("01   Source", role="accent")
        if phase_name(f):
            info("Decision phase", phase_name(f))
        info("Checkpoint", Path(f.get("model", "—")).name)
        info("Lens key", f.get("checkpoint", "—") + f"   ·   {f.get('adapter_count', '—')} active adapters")
        if "active_adapters" in f:
            info("Decoder mix", ", ".join(f"{a['name']} × {a['scale']:.3g}" for a in f["active_adapters"]) or "Base weights")
        if f.get("portable"):
            data=f["portable"]
            info("Base calibration",data["message"])
            if data.get("verified"):
                info("Experiment",f"{data['pairs']:,} earlier pairs   ·   {data['shards']} verified GGUF shards")
                info("Package SHA-256",data["checksum"])
        info("Run", f"{f['completion'][-10:]}   ·   {f.get('source', 'target_decode')}   ·   revision {f['revision']}")
        info("Activation", f"L{f['layer']} of 0–{f['n_layer'] - 1}   ·   width {f['n_embd']:,}   ·   {f.get('lanes', '—')} lanes")
        info("Input", f"#{f['token_id']}   " + json.dumps(f.get("token_text", ""), ensure_ascii=False))
        info("Capture", f"pos {f['position']:,}   ·   latest verified {f.get('decode_position', f['position']):,}   ·   {f.get('read_ms', '—')} ms read")
        if f.get("applied") and f["layer"]!=f["n_layer"]-1:
            p.para("Earlier layer. The displayed shifts are estimates. This decision has no paired output check.",w,"warn")
        p.add("02   Jacobian estimate", role="accent")
        p.para(f.get("lens_kind", "unfitted"), w)
        if "head_samples" in f:
            info("Clean samples", f"{f['head_samples']:,}")
            if "response_evaluation" in f:
                r=f["response_evaluation"]
                info("Edit calibration",f"{f['response_gain']:.3f}× at this decision" if "response_gain" in f else "Raw estimate")
                info("Held-out shift error",f"{amount(r['before'],2)} → {amount(r['after'],2)}   ·   {r['samples']} decisions, {r['tasks']} prompts")
                info("Paired GPU error",f"{amount(r['pair_before'],2)} → {amount(r['pair_after'],2)}   ·   {r['pairs']} short matched pairs")
                p.para("Relative RMSE at calibration. This scales the predicted logit change only. The activation dose and the sparse fit stay the same.",w,"muted")
            info("Head reconstruction", f"{f['head_relative_error']:.4%} relative error   ·   limit 2.5%")
            p.para("This checks the implementation against the decoder. Learned directions need separate validation.", w, "muted")
            if f.get("head_evaluation"):
                for line in head_lines(f["head_evaluation"]):
                    p.para(line, w)
        if f.get("calibration"):
            p.para(f["calibration"], w, "warn")
        if "validation" in f:
            v=f["validation"]
            if "probe_count" in f:
                info("At calibration",f"{v['train_pairs']:,} training pairs   ·   now {f['probe_count']:,}")
            if v.get("head_samples") and f.get("head_count"):
                info("Head samples",f"{v['head_samples']:,} at calibration   ·   now {f['head_count']:,}")
            for line in validation_lines(f["validation"]):
                p.para(line, w)
            if "data_weight" in f:
                info("Mean data weight on measured axes",amount(f["data_weight"], 2))
        if f.get("optimizer"):
            p.para(f["optimizer"], w, "muted")
        p.add("03   Sparse fit", role="accent")
        if "dictionary_size" in f:
            scope = "full vocabulary" if f.get("full_vocabulary") else "observed rows only"
            info("Dictionary", f"{f['dictionary_size']:,}  ·  {scope}")
            engine = {"cuda-q6":"Resident Q6_K on GPU","host":"Native CPU","local-fp32":"Mapped FP32 on CPU",
                      "observed":"Observed vocabulary rows"}.get(f.get("rank_engine"))
            if engine:
                info("Scoring",engine+(f"   ·   {f['rank_ms']:g} ms with row verification" if "rank_ms" in f else ""))
            if f.get("rank_fallback"):
                info("Fallback",f["rank_fallback"],"warn")
            info("Active directions", f"{f.get('active_atoms', '—')} / {len(f.get('candidates', []))} candidates")
        info("Residual norm", f"{f['residual_norm']:.5f}")
        if "fitted_norm" in f:
            info("Fitted norm", f"{f['fitted_norm']:.5f}   ·   unexplained {f['unexplained_norm']:.5f}")
            info("Fit energy", amount(f.get("fit_energy"), 2) + "  ·  1 − ‖h − fitted‖² / ‖h‖²")
            p.para("A fit measures how much of this activation the selected token directions reconstruct. A high fit alone cannot establish correctness.", w, "muted")
        p.add("04   Intervention", role="accent")
        info("State", "Applied at this position" if f["applied"] else "No vector applied at this position")
        if f.get("edited_prefix"):
            p.para("Earlier edited tokens can still affect this decision. This context is excluded from learning.",w,"warn")
        info("Combined strength", amount(f.get("net_strength"), 3))
        if f.get("gap_result"):
            g=f["gap_result"]
            p.add("Per-decision gap control",role="tag")
            p.para(gap_line(g,200),w)
            p.para(f"#{g['ids'][0]} − #{g['ids'][1]}   ·   cap {amount(g['cap'],2)} of residual norm",w)
            p.para("Measured on the frozen J direction after other edits. This target concerns the lens score, not the sampled output.",w,"muted")
        if f.get("refit_result"):
            p.add("Per-decision removal", role="tag")
            for result in f["refit_result"]:
                info(f"#{result['id']}", f"coefficient {result['coefficient']:.5f}   ·   removed {result['removed']:.5f}")
        if "pre_norm" in f:
            info("Original norm", f"{f['pre_norm']:.5f}   ·   applied length {f['dose']:.5f}")
        info("Manual pins", ", ".join(f.get("pins", [])) or "none")
        for v in f.get("vectors", []):
            info(v["id"], f"{'on' if v['enabled'] else 'off'}  {amount(v['strength'], 2)}  {v['name']}")
        info("Presets", ", ".join(f.get("presets", [])) or "none")
        stats = next((s for s in f.get("layer_stats", ()) if s["layer"] == f["layer"]), {})
        if "steering" in stats:
            p.add("05   Independent steering tests", role="accent")
            for line in intervention_lines(stats["steering"]):
                p.para(line,w)
        return p


    def guide(self, w):
        p = Pane("Field guide", "↑↓ Choose   Enter Read   / Find a topic   Esc Back", "↑↓ Pick  ↵ Read  / Find")
        for i, (name, *_) in enumerate(TOPICS):
            p.add(f"{i + 1:02}   " + name, "topic", i)
        p.foot = first_fit(w, "Every topic links to its control. Press / to search by keyword.", "/ Search the guide")
        return p

    def topic(self, w):
        title, target, jump, paragraphs = TOPICS[self.view.data["index"]]
        p = Pane(title, "↑↓ Scroll   Enter " + jump + "   Esc Back", "↵ " + jump, scroll=True)
        for text in paragraphs:
            if p.rows:
                p.add("")
            p.para(text, w)
        p.foot = "↵  " + jump
        return p

    def search(self, w):
        value = self.view.data["value"]
        p = Pane("Find an action or topic", "Type to filter   ↑↓ Choose   Enter Open   Esc Cancel",
                 "↑↓ Pick  ↵ Open  Esc Back")
        p.header = [Row(self.input_line("/ ", value, w), "accent")]
        terms = value.casefold().split()
        entries = [(label, key, target, None, words) for target, label, key, words in ACTIONS]
        entries.extend((title, "Guide", "topic", i, " ".join(body)) for i, (title, _, _, body) in enumerate(TOPICS))
        matches = []
        for label, key, target, arg, words in entries:
            whole = (label + " " + words).casefold()
            if all(t in whole for t in terms):
                rank = sum(t not in label.casefold() for t in terms)
                matches.append((rank, label, key, target, arg))
        for _, label, key, target, arg in sorted(matches, key=lambda x: x[0]):
            p.add(padded(label, w - 10) + key.rjust(7), target, arg, "muted" if key == "Guide" else "text")
        if not matches:
            p.header.append(Row("No matches. Try rank, undo, pin or fit.", "warn"))
        p.foot = "Search actions and explanations    Ctrl+U clears the query"
        return p

    @staticmethod
    def input_line(prefix, value, w):
        return prefix + tail_cells(value, w - cell_len(prefix) - 1) + "▏"

    def field(self, w):
        data = self.view.data
        field = data["field"]
        title, _, example, note = FIELDS[field]
        frame = data["frame"]
        p = Pane(title, "Enter Submit   Ctrl+U Clear   Esc Cancel", "↵ Submit  Esc Cancel")
        if field == "jump" and "n_layer" in frame:
            note = f"Choose 0–{frame['n_layer']-1}. Clear active edits first."
        if field == "scale" and data.get("refit"):
            note = "Set 0% to 100% of the coefficient to remove at each decision."
        if field == "scale" and data.get("gap"):
            note = "Set the maximum length of each gap correction, up to 100% of the original residual norm."
        p.header = [Row(self.input_line("› ", data["value"], w), "accent")]
        p.para(note, w)
        p.para("Example   " + example, w, "muted")
        if field == "watch":
            p.para("Current   " + (", ".join(frame.get("pins", [])) or "none"), w, "tag")
        if field == "command":
            for label in ("scale ID 3%     toggle ID     remove ID", "preset list     preset save NAME     preset load NAME"):
                p.para(label, w, "muted")
            for v in frame.get("vectors", []):
                p.para(v["id"] + "   " + v["name"], w)
        if field == "edit":
            p.para("Exact token   +#271 0.05", w, "muted")
        if field=="gap":
            p.hint="Enter Review   Ctrl+U Clear   Esc Back"
            if data.get("names"):
                p.para(data["names"],w,"tag")
            p.para("Each decision gets only the correction it needs up to your cap. When the goal is met, the correction is zero.",w)
            p.para("A larger J score can influence generation. It cannot guarantee the next word.",w,"muted")
        p.foot = "Applies only to the displayed generation." if field in ("steer", "edit", "scale","gap") else ""
        return p

    def confirm(self, w):
        data = self.view.data
        p = Pane(data["title"], "↑↓ Choose   Enter Confirm selection   Esc Cancel", "↑↓ Pick  ↵ Choose  Esc Back")
        p.header = [Row(line, "warn") for line in wrap(data["note"], w)]
        p.add("Cancel", "back")
        p.add(data["label"], "accept", role="warn")
        return p

    def preset(self, w):
        name = self.view.data["name"]
        f=self.view.data["frame"]
        info=f.get("preset_info",{}).get(name,{})
        p = Pane(f"Preset  /  {name}", "↑↓ Choose   Enter Select   Esc Back", "↑↓ Pick  ↵ Choose  Esc Back")
        if info:
            p.header.append(Row(f"{info['enabled']}/{info['count']} on   ·   {info['scope']}   ·   L{f['layer']}","accent"))
        if info.get("loop"):
            s=info["loop"]
            if s.get("warm"):
                p.header.append(Row(f"New baseline {s['warm']}   ·   target {s['target']:+g}σ   ·   ≤{s['on']} per {s['every']}","warn"))
            else:
                p.header.append(Row(f"Restarts {s['on']} on every {s['every']} × {s['times'] or '∞'}   ·   wait {s['wait']}","warn"))
            if s["after"]>=0:
                p.header.append(Row(f"Trigger after token #{s['after']}","warn"))
        p.add("Load and replace this generation’s vectors", "preset-load")
        if info.get("rebuild"):
            p.add("Rebuild directions using the current J", "preset-rebuild")
        p.add("Delete saved preset…", "preset-delete", role="warn")
        for v in info.get("directions",()):
            p.add(f"{amount(v['strength'],2) if v['enabled'] else 'off'}   {v['label']}")
        p.foot="Load restores the saved vectors and phase. U undoes." if info else "Legacy preset. Load keeps the current phase."
        return p

    def nav(self, w):
        self.links = []
        active = PAGE_NAMES.index(self.page)
        for names, gap in ((["1 Live", "2 Steer", "3 Layers", "4 Trace", "5 Details", "? Guide"], "   "),
                           (["1 Live", "2 Steer", "3 Layers", "4 Trace", "5 Details", "? Help"], " "),
                           (["1 Live", "2 Edit", "3 Map", "4 Log", "5 Info", "? Help"], " "),
                           (["Live", "Edit", "Map", "Log", "Info", "?"], " "),
                           (["1", "2", "3", "4", "5", "?"], " ")):
            text = gap.join(" " + s + " " for s in names)
            if cell_len(text) <= w:
                break
        start = 0
        for i, name in enumerate(names):
            self.links.append((start, start + len(name) + 2, i))
            start += len(name) + len(gap) + 2
        if len(names[0]) == 1:
            text += "   " + PAGES[active]
        a, b, _ = self.links[active]
        return Row(text, "nav", value=(a, b))

    def draw(self, state, width, height):
        self.state = state
        self.width, self.height = width, height
        self.margin = int(width >= 38)
        w = max(1, width - self.margin * 2)
        view = self.view
        panel = self.live(w) if view.kind == "review" else getattr(self, view.kind)(w)
        self.pane = panel
        if view.kind == "steer" and panel.rows:
            cur = panel.rows[min(view.index, len(panel.rows) - 1)]
            if cur.target == "vector":
                self.vector_id = cur.value["id"]
        current = self.frame
        live = observed(current)
        label = "● Live" if live else "◌ Idle" if state.paused else "◌ Waiting"
        if phase_name(current):
            label = ("● " if live else "◌ ") + phase_name(current)
        if live and time.monotonic() - current.get("_at", time.monotonic()) > 3:
            label = "◌ Last sample"
        title = first_fit(w, f"◈ TESolo  /  Jacobian Lens     {self.route}   ·   {label}",
                          f"◈ TESolo  /  Jacobian Lens     {label}", f"TESolo  /  J-Lens   {label}", f"J-Lens  {label}", label)
        t_spans = []
        if "◈ TESolo" in title:
            i_b = title.index("◈ TESolo")
            t_spans.append((i_b, i_b + 1, "bold:teal"))
            t_spans.append((i_b + 2, i_b + 8, "bold:ink"))
        if label in title:
            i_l = title.rfind(label)
            t_spans.append((i_l, i_l + len(label), "bold:good" if live and "Last" not in label else "warn" if "Last" in label else "dim"))
        rows = [Row(title, "title", spans=tuple(t_spans)), self.nav(w), self.status(w)]
        if height < 13:
            rows = rows[1:]
        if height < 9:
            rows = rows[:1]
        self.nav_row = 1 if height >= 13 else 0
        hints = first_fit(w, panel.hint, panel.short, "↑↓  ↵ Open  Esc Back")
        bottom = [Row(hints, "accent", spans=keycap_spans(hints))]
        if height >= 11:
            base = "0 Menu   ←→ Pages   / Find   O Learning   ? Guide   Esc Back   Q Close"
            if view.kind in ("search", "field"):
                base = "You can keep typing while the agent works."
            b_txt = first_fit(w, base, "0 Menu   / Find   O Learning   ? Help   Q Close", "0 Menu  / Find  Q Close")
            bottom.append(Row(b_txt, "muted", spans=keycap_spans(b_txt) if view.kind not in ("search", "field") else ()))
        notice = state.notice
        if not notice and self.frame.get("deferred_message"):
            notice = self.frame["deferred_message"]
        if state.queued:
            notice = "Pending this generation’s first sample. Backspace cancels."
        if notice:
            role = "bad" if state.error or (not state.notice and self.frame.get("deferred_error")) else "warn" if state.queued else "good"
            limit = min(3, max(1, height // 10))
            bottom[0:0] = [Row(line, role) for line in wrap(notice, w)[:limit]]
        elif panel.foot and height >= 15:
            bottom.insert(0, Row(panel.foot, "muted"))
        count = len(panel.rows)
        if height >= 22 and count + len(panel.header) + len(rows) + len(bottom) + 2 < height:
            rows.append(Row("", "space"))
        header = panel.header[:max(0, height - len(rows) - len(bottom) - 2)]
        available = max(1, height - len(rows) - len(bottom) - len(header) - 1)
        view.index = max(0, min(view.index, count - 1))
        if not panel.scroll and count:
            if view.index < view.offset:
                view.offset = view.index
            elif view.index >= view.offset + available:
                view.offset = view.index - available + 1
        view.offset = max(0, min(view.offset, count - available))
        self.capacity = available
        counter = ""
        if count > available:
            counter = f"  {view.offset + 1}–{min(count,view.offset + available)}/{count}" if panel.scroll else f"  {view.index + 1}/{count}"
        sec_text = padded(panel.heading, w - len(counter)) + counter
        sec_spans = ((len(sec_text) - len(counter), len(sec_text), "teal"),) if counter else ()
        rows.append(Row(sec_text, "section", spans=sec_spans))
        rows.extend(header)
        self.first_row = len(rows)
        sb = _design["scrollbar_marks"](available, count, view.offset, available) if (count > available and w >= 24) else None
        body_w = w - 1 if sb else w
        visible_slice = panel.rows[view.offset:view.offset + available]
        for idx_vis, row in enumerate(visible_slice):
            i = view.offset + idx_vis
            if row.target:
                selected = i == view.index
                pref = "› " if selected else "  "
                txt = pref + row.text
                r_spans = list(shift_spans(row.spans, 2, len(txt)))
                if selected:
                    r_spans.insert(0, (0, 1, "bold:blue"))
                cur_row = Row(txt, "focus" if selected else row.role, spans=tuple(r_spans))
            else:
                cur_row = row
            if sb:
                fitted = fit(cur_row.text, body_w)
                pad_n = max(0, body_w - cell_len(fitted))
                ch_sb, is_thumb = sb[idx_vis]
                full_t = fitted + (" " * pad_n) + ch_sb
                clamped = list(shift_spans(cur_row.spans, 0, len(fitted)))
                clamped.append((len(full_t) - 1, len(full_t), "scroll_thumb" if is_thumb else "scroll_track"))
                rows.append(Row(full_t, cur_row.role, value=cur_row.value, spans=tuple(clamped)))
            else:
                rows.append(cur_row)
        rows.extend(Row("", "space") for _ in range(max(0, height - len(rows) - len(bottom))))
        rows.extend(bottom)
        final_rows = []
        for row in rows[:height]:
            ft = fit(row.text, w)
            txt = " " * self.margin + ft
            final_rows.append(Row(txt, row.role, value=row.value, spans=shift_spans(row.spans, self.margin, len(txt))))
        return final_rows


    def send(self, command, source, return_to=None):
        if self.session.submit(command, identity(source)):
            if return_to:
                self.go(return_to)
            return True
        return False

    def pin_token(self, frame, atom):
        tid = atom["id"]
        old = frame.get("pins", [])
        ids = frame.get("pin_ids", [])
        if len(old) != len(ids):
            self.session.inform("Cannot verify existing pins. Use P to replace the list.", True)
            return
        if tid in ids:
            terms = [word for word, i in zip(old, ids) if i != tid]
        else:
            terms = old + [f"#{tid}"]
        self.send({"action": "pin", "terms": terms, "expected_pins": old}, frame, "live")

    def modify(self, key, frame, item):
        if not item:
            self.session.inform("No vector selected. Add an edit with E.", True)
            return
        vid = item["id"]
        if key == "scale":
            self.push("field", field="scale", value="", frame=frame, vid=vid, refit=item.get("kind")=="refit",gap=item.get("kind")=="gap")
            return
        if key in (" ", "x"):
            command = {"action": "toggle" if key == " " else "remove", "id": vid}
        else:
            change = -.01 if key == "-" else .01
            command = {"action": "scale", "id": vid, "strength": round(item["strength"] + change, 7)}
        self.send(command, frame, "steer" if self.view.kind == "vector" else None)

    def accept_field(self):
        data = self.view.data
        key, value, source = data["field"], data["value"].strip(), data["frame"]
        try:
            if key in ("trigger","hookgap"):
                d=self.stack[-2].data
                if key=="trigger":
                    if any(c.isspace() or c in "'\"\\=" for c in value):
                        raise ValueError("Choose a single word or #ID.")
                    d["after"]=value
                else:
                    parts=value.split()
                    if len(parts)!=3:
                        raise ValueError("Enter two tokens and a minimum score difference.")
                    self.parse("gap "+value+" 2%")
                    d["gap"]=value
                self.back()
                return
            if key == "save":
                if not value:
                    raise ValueError("Name the preset first.")
                cmd = {"action": "preset-save", "name": value}
                if "preset_info" in source or value not in source.get("presets",[]):
                    cmd["expected_preset"]=source.get("preset_info",{}).get(value,{}).get("version",
                                               "legacy" if value in source.get("presets",[]) else None)
                if value in source.get("presets", []):
                    self.push("confirm", frame=source, command=cmd, title="Replace saved preset?",
                              note=f"Replace the saved directions in {value}.", label="Replace preset", page="steer")
                    return
            else:
                prefix = FIELDS[key][1] if key != "scale" else f"scale {data['vid']} "
                if key != "watch" and not value:
                    raise ValueError("Enter a value or press Esc to go back.")
                cmd = self.parse(prefix + value)
                if key=="gap":
                    a,b=cmd["terms"]
                    replace="Replace this turn’s previous gap target. " if any(v.get("kind")=="gap" for v in source.get("vectors",())) else ""
                    note=(replace+f"Aim for {a} minus {b} ≥ {cmd['target']:g} on L{source['layer']}. "
                          f"Use at most {amount(cmd['strength'],2)} of the residual norm on each decision. "
                          "This runs after other edits until this generation ends or you clear it.")
                    self.push("confirm",title="Start adaptive steering?",frame=source,page="live",note=note,
                              label="Apply score target",command=cmd)
                    return
                if key == "watch" and "pins" in source:
                    cmd["expected_pins"] = source["pins"]
        except ValueError as exc:
            self.session.inform(str(exc), True)
            return
        if data.get("first_step"):
            if self.session.first_decision(cmd,data["first_step"]):
                self.go("live")
        else:
            self.send(cmd, source, "steer" if key in ("save", "scale") else "live")

    def activate(self, target, item=None):
        view, cur = self.view, self.frame
        if view.kind in ("search","quick"):
            self.stack.pop()
            view = self.view
        if target.startswith("page"):
            self.go(PAGE_NAMES[int(target[-1])])
        elif target in ("quick","learning","dose","finder"):
            if self.view.kind!=target:
                self.push(target)
        elif target=="tests":
            self.go("layers")
            self.view.data["tests"]=True
        elif target=="track":
            self.push("hooks",editing=True,repeat=True,tracking=True,frame=cur)
        elif target=="tune":
            self.push("tune",step=self.state.step)
        elif target=="applytune":
            d=view.data
            fields={k:d[k] for k,v in d["base"].items() if d[k]!=v}
            if not fields:
                self.session.inform("Adjust a setting first or press Esc to leave it unchanged.")
                return
            self.send(dict(action="loop-tune",tuning=fields),d["frame"],"live")
        elif target=="feedback":
            self.push("feedback",frame=cur)
        elif target=="hooks":
            if view.kind=="hooks":
                self.back()
            elif view.kind=="recipe":
                self.push("hooks",editing=True,**{k:v for k,v in view.data.items()
                          if k in ("name","scope","percent","frame","first_step")})
            else:
                self.push("hooks")
        elif target=="hookpick" and item=="name":
            self.push("hookactions")
            self.view.index=(*RECIPES,"current","gap").index(view.data["name"])
        elif target=="hookchoose":
            self.back()
            d=self.view.data
            if item!=d["name"]:
                d["name"]=item
                if item=="gap":d["tracking"]=False
                d["scope"]=RECIPES[item][1] if item in RECIPES else cur.get("edit_phase","all")
        elif target=="hookpick":
            self.adjust_hook(item,1)
        elif target in ("retime","newhook"):
            d=dict(editing=True,frame=cur,name="verify")
            if target=="retime":
                d.update(name="current",scope=cur["edit_phase"],repeat=item["times"]!=1,
                         after="" if item["after"]<0 else "#"+str(item["after"]),
                         **{k:item[k] for k in ("on","every","times","wait")})
                if item.get("warm"):
                    d.update(tracking=True,repeat=True,**{k:item[k] for k in ("warm","target","memory")})
            self.push("hooks",**d)
        elif target=="hookcontrol":
            self.send({"action":"loop-"+item},cur,"live")
        elif target in ("hookfield","hookcommand","armhook"):
            d=view.data
            source=d.get("frame",cur)
            if target=="hookfield":
                self.push("field",field="trigger" if item=="after" else "hookgap",value=d[item],frame=source)
                return
            line=self.hook_line(d)
            if target=="hookcommand":
                self.push("field",field="command",frame=source,value=line)
                return
            try:
                cmd=self.parse(line)
            except ValueError as exc:
                self.session.inform(str(exc),True)
                return
            if d["name"]=="current" and not source.get("vectors"):
                self.session.inform("Add a vector first or choose a preset.",True)
                return
            note=("Keep the current vectors. " if d["name"]=="current" else "Replace this layer’s vectors. ")
            label="Start tracking" if d.get("tracking") else "Start loop" if d["repeat"] else "Arm hook"
            self.push("confirm",title="Start live steering?",note=note+line,label=label,
                      frame=source,command=cmd,page="live",first_step=d.get("first_step"))
        elif target=="phases":
            if cur.get("phase_version")!=1:
                self.session.inform("Open this control during a supported generation.",True)
                return
            self.push("phases",frame=cur)
            self.view.index=("all","thinking","answer","tool").index(cur["edit_phase"])
        elif target=="choosephase":
            self.send(dict(action="scope",scope=item),view.data["frame"],"steer")
        elif target == "back":
            self.back()
        elif target == "topic":
            self.push("topic", index=item)
        elif target == "review":
            self.push("review", held=item, mode=0)
        elif target == "token":
            self.push("token", item=item)
        elif target == "metrics":
            self.push("metrics", item=item)
        elif target == "depth":
            follow = {}
            if view.kind == "token":
                frame, atom, historical = view.data["item"]
                if historical or not matches(cur,identity(frame)):
                    self.session.inform("This token is from an earlier decision. Select it again on Live.",True)
                    return
                item=atom["id"]
            if view.kind == "depth":
                if view.data.get("ticket") and view.data["ticket"].result is None:
                    return
                source = view.data.get("source",{})
                prior = view.data.get("ticket")
                if (prior and prior.result.get("ok") and source.get("checkpoint")==cur.get("checkpoint")
                        and source.get("pin_ids")==cur.get("pin_ids")):
                    follow = dict(ids=prior.result["ids"],column=view.data.get("column",0),raw=view.data.get("raw",False))
                self.stack.pop()
            self.push("depth", **({"token":item} if item is not None else follow))
        elif target == "layerproof":
            self.push("evidence", item=item)
        elif target == "toggle-pin":
            self.pin_token(*item)
        elif target == "compare":
            if view.kind != "compare":
                self.push("compare")
        elif target == "side":
            bound, tid = item
            self.groups[bound].symmetric_difference_update({tid})
        elif target == "group-edit":
            f, a, b = item
            terms = [*("+#"+str(i) for i in a), *("-#"+str(i) for i in b), amount(self.step, 2)]
            self.push("field",field="edit",frame=f,value=" ".join(terms))
        elif target in ("boost", "suppress"):
            frame, atom = item
            sign = "+" if target == "boost" else "-"
            self.send({"edit": f"{sign}#{atom['id']} {self.step:.5f}"}, frame, "live")
        elif target == "subtract":
            frame, atom, ratio = item
            self.push("confirm", title="Use a fixed suppression?", frame=frame, page="live",
                      note=f"Subtract {amount(ratio, 3)} of each next residual norm along #{atom['id']}. "
                           f"This size comes from position {frame['position']:,}. It stays fixed as activations change.",
                      label="Apply suppression", command={"edit": f"-#{atom['id']} {ratio:.9g}"})
        elif target == "refit":
            frame, targets = item
            ids = [r["id"] for r in frame.get("candidates",())]
            if not ids or not set(targets).issubset(ids):
                self.session.inform("Waiting for all selected tokens in the current fit.",True)
                return
            replace = any(v.get("kind")=="refit" for v in frame.get("vectors",()))
            names = " ".join(f"#{tid}" for tid in targets)
            note = (f"Refit these {len(ids)} directions before each decision. Remove the current contribution of {names}. "
                    "Fixed edits stay active. U undoes the change.")
            if replace:
                note = "Replace the previous refit. " + note
            self.push("confirm", title="Start per-decision removal?", frame=frame, page="live",
                      note=note, label="Refit and remove",command={"action":"refit","ids":ids,"targets":targets})
        elif target == "refit-pins":
            self.go("steer")
            if cur.get("refit_version")!=1:
                self.session.inform("Per-decision removal requires a supported live decoder.",True)
            elif not cur.get("pin_ids"):
                self.session.inform("Pin exact tokens with P, then press N on Steer.")
            else:
                self.activate("refit",(cur,list(dict.fromkeys(cur["pin_ids"]))))
        elif target == "accept":
            if view.data.get("first_step"):
                if self.session.first_decision(view.data["command"],view.data["first_step"]):
                    self.go(view.data["page"])
            else:
                self.send(view.data["command"], view.data["frame"], view.data["page"])
        elif target in ("rank", "sparse", "decoder"):
            self.mode = {"rank": 1, "sparse": 0, "decoder": 2}[target]
            self.go("live")
        elif target=="gap":
            if not observed(cur) or cur.get("gap_version")!=1:
                self.session.inform("This control needs an active decoder with gap support.",True)
                return
            owner=cur
            ids=list(dict.fromkeys(cur.get("pin_ids",())))
            if item is not None:
                owner,a,b=item
                ids=[a,b]
            elif len(ids)==2:
                group=self.groups.get((cur.get("checkpoint"),tuple(ids)),{ids[0]})
                ids.sort(key=lambda tid:tid not in group)
            text=names=""
            if len(ids)==2:
                text=f"#{ids[0]} #{ids[1]} 1 {amount(self.step,2)}"
                words=by_id(owner)
                names="   ".join(f"{side}  #{tid}  "+spell(words.get(tid,{}).get("token","")) for side,tid in zip("AB",ids))
            self.push("field",field="gap",frame=owner,value=text,names=names)
        elif target in FIELDS:
            owner = view.data["frame"] if target == "save" else cur
            self.push("field", field=target, frame=owner, value="")
        elif target == "presets":
            if view.kind=="presets":
                self.back()
            else:
                self.push("presets")
        elif target=="recipe":
            owner=view.data.get("frame",cur)
            if (view.data.get("step",self.state.step)!=self.state.step or
                    (owner.get("completion") and not matches(cur,identity(owner)))):
                self.session.inform("The model call changed. Reopen G.",True)
                return
            self.push("recipe",name=item,frame=owner,percent=2,scope=RECIPES[item][1],
                      first_step=self.state.step if not owner.get("completion") else None)
            if observed(self.view.data["frame"]):
                self.activate("readrecipe")
        elif target=="readrecipe":
            data=view.data
            data["preview"]=self.session.preview_recipe(RECIPES[data["name"]][0],identity(data["frame"]))
        elif target in ("recipephase","recipeplus","recipeminus"):
            data=view.data
            if target=="recipephase":
                data["scope"]=SCOPES[(SCOPES.index(data["scope"])+1)%len(SCOPES)]
            else:
                data["percent"]=min(10,max(1,data["percent"]+(1 if target=="recipeplus" else -1)))
        elif target in ("applyrecipe","watchrecipe"):
            data=view.data
            f=data["frame"]
            cmd=recipe_action(data["name"], data["percent"]/100, data["scope"])
            if target=="watchrecipe":
                if not observed(f):
                    self.session.inform("Wait for a decision and reopen the preview to add pins.",True)
                    return
                old=f.get("pins",[])
                terms=list(dict.fromkeys(old+[word[1:] for word in RECIPES[data["name"]][0].split()]))
                cmd=dict(action="pin",terms=terms,expected_pins=old)
            if data.get("first_step"):
                if self.session.first_decision(cmd,data["first_step"]):
                    self.go("live")
            else:
                self.send(cmd,f,"live")
        elif target == "preset":
            self.push("preset", frame=view.data["frame"], name=item)
        elif target in ("preset-load", "preset-delete","preset-rebuild"):
            name = view.data["name"]
            cmd = {"action": target, "name": name}
            if "preset_info" in view.data["frame"]:
                cmd["expected_preset"]=view.data["frame"]["preset_info"][name].get("version","legacy")
            if target == "preset-delete":
                self.push("confirm", frame=view.data["frame"], command=cmd, title="Delete saved preset?",
                          note=f"Remove {name} on this layer. Live vectors stay unchanged.", label="Delete preset", page="steer")
            else:
                self.send(cmd, view.data["frame"], "steer")
        elif target == "vector":
            self.push("vector", item=(cur, item))
        elif target == "modify":
            frame, v = view.data["item"]
            self.modify(item, frame, v)
        elif target in ("setlayer", "output"):
            layer = cur["n_layer"] - 1 if target == "output" else item
            self.send({"layer": layer}, cur, "live")
        elif target == "fit":
            cmd = {"action": "fit"}
            if view.kind == "layers" and observed(cur):
                cmd["focus_layer"] = view.index
            self.send(cmd, cur)
        elif target in ("undo", "clear"):
            self.send({"action": target}, cur, "steer" if self.page == "steer" else "live")

    def pick(self):
        if self.pane.rows and self.view.index < len(self.pane.rows):
            return self.pane.rows[self.view.index]
        return Row()

    def hold(self):
        v = self.view
        if v.kind == "live" and observed(self.frame):
            v.data.setdefault("held", self.frame)
        elif v.kind == "trace" and self.state.recent:
            v.data.setdefault("held", self.state.recent)

    def move(self, key):
        v = self.view
        if not self.pane.rows:
            return
        self.hold()
        n = len(self.pane.rows)
        change = {"DOWN": 1, "UP": -1, "PAGEDOWN": self.capacity, "PAGEUP": -self.capacity,
                  "HOME": -n, "END": n}[key]
        if self.pane.scroll:
            v.offset = max(0, v.offset + change)
        else:
            v.index = max(0, min(n - 1, v.index + change))

    def mouse(self, key):
        _, button, x, y = key.split(",")
        button, x, y = int(button), int(x) - self.margin - 1, int(y) - 1
        if button in (64, 65):
            self.move("UP" if button == 64 else "DOWN")
        elif button == 0 and y == self.nav_row:
            for a, b, i in self.links:
                if a <= x < b:
                    self.go(PAGE_NAMES[i])
        elif button == 0 and 0 <= y - self.first_row < self.capacity:
            index = y - self.first_row + self.view.offset
            if index < len(self.pane.rows) and self.pane.rows[index].target:
                self.hold()
                self.view.index = index
                picked = self.pick()
                # Navigation can be clicked. Steering always needs a deliberate keypress.
                if picked.target in ("token", "review", "topic", "vector", "metrics"):
                    self.activate(picked.target, picked.value)

    def key(self, key):
        view = self.view
        lower = key.lower()
        if key in ("EOF", "CTRL_C"):
            self.closed = True
        elif key == "ESC":
            self.back()
        elif key.startswith("MOUSE,"):
            self.mouse(key)
        elif key in ("UP", "DOWN", "PAGEUP", "PAGEDOWN", "HOME", "END"):
            self.move(key)
        elif key == "ENTER":
            if view.kind == "field":
                self.accept_field()
            elif view.kind == "evidence":
                f, layer = view.data["item"]
                self.send({"layer":layer}, f, "live")
            elif view.kind == "topic":
                self.activate(TOPICS[view.data["index"]][1])
            else:
                row = self.pick()
                if row.target:
                    self.activate(row.target, row.value)
        elif view.kind in ("field", "search"):
            data = view.data
            if key == "BACKSPACE":
                value = data["value"]
                data["value"] = value[:cursor_step(value, len(value), -1)]
            elif key == "CTRL_U":
                data["value"] = ""
            elif input_char(key):
                data["value"] += key
            view.index = view.offset = 0
        elif lower == "q":
            self.closed = True
        elif view.kind=="tune" and lower in ("+","-","=","left","right"):
            if self.pick().target=="hookpick":
                self.adjust_hook(self.pick().value,-1 if lower in ("-","left") else 1)
        elif view.kind=="hooks" and lower=="t":
            targets={row.target for row in self.pane.rows}
            if "tune" in targets:
                self.activate("tune")
            elif "newhook" in targets:
                if any(v["enabled"] and v.get("kind") in ("gap","refit") for v in self.frame.get("vectors",())):
                    self.session.inform("This hook uses a gap or refit. Choose a fixed preset to track.",True)
                else:
                    self.activate("track")
            elif "armhook" not in targets:
                if view.data.get("tracking") and self.frame.get("track_version")!=1:
                    view.data["tracking"]=False
            elif view.data["name"]=="gap":
                self.session.inform("Gap already adjusts each decision. Choose a fixed direction to track.",True)
            else:
                view.data.update(tracking=not view.data["tracking"],repeat=True)
                view.index=view.offset=0
        elif view.kind=="hooks" and lower==" ":
            button=next((r for r in self.pane.rows if r.target=="hookcontrol" and r.value in ("pause","resume")),None)
            if button:
                op="loop-"+button.value
                if self.send({"action":op},self.frame):
                    view.data["awaiting"]=op
        elif view.kind=="hooks" and lower in ("+","-","=","w","left","right"):
            row=self.pick()
            if lower=="w" and "scope" in view.data:
                self.adjust_hook("scope",1)
            elif row.target=="hookpick":
                self.adjust_hook(row.value,-1 if lower in ("-","left") else 1)
        elif view.kind=="recipe" and lower in ("+","-","=","w"):
            self.activate({"w":"recipephase","-":"recipeminus"}.get(lower,"recipeplus"))
        elif view.kind=="recipe" and lower=="v":
            self.activate("readrecipe")
        elif lower in ("0","o","y") or (lower=="r" and view.kind!="token"):
            target={"0":"quick","o":"learning","y":"dose","r":"finder"}[lower]
            if view.kind==target:
                self.back()
            else:
                self.activate(target)
        elif key == "BACKSPACE":
            if not self.session.cancel() and len(self.stack) > 1:
                self.back()
        elif key in ("1", "2", "3", "4", "5", "6"):
            self.go(PAGE_NAMES[int(key) - 1])
        elif lower == "?" or lower == "t":
            target = "guide" if lower == "?" else "trace"
            self.go("live" if self.page == target and len(self.stack) == 1 else target)
        elif lower in ("/", "m"):
            self.push("search", value="")
        elif key in ("LEFT", "RIGHT"):
            self.go(PAGE_NAMES[(PAGE_NAMES.index(self.page) + (1 if key == "RIGHT" else -1)) % len(PAGES)])
        elif lower == "h" and view.kind in ("live", "trace"):
            if view.data.get("held"):
                self.go(view.kind)
            else:
                self.hold()
        elif view.kind=="finder" and key in ("TAB","SHIFT_TAB"):
            view.data["metric"]=(view.data.get("metric",0)+(1 if key=="TAB" else -1))%len(FINDER)
        elif view.kind=="finder" and lower in ("d","f"):
            row=self.pick()
            if row.target=="layerproof":
                if lower=="d":self.activate(row.target,row.value)
                else:self.send({"action":"fit","focus_layer":row.value[1]},row.value[0])
        elif view.kind == "depth" and key in ("TAB","SHIFT_TAB"):
            view.data["column"] = view.data.get("column",0)+(1 if key=="TAB" else -1)
        elif view.kind == "depth" and lower == "d":
            self.push("topic",index=14)
        elif view.kind == "depth" and lower == "j":
            view.data["raw"]=not view.data.get("raw")
        elif view.kind == "layers" and lower == "j":
            view.data["tests"]=not view.data.get("tests")
        elif view.kind=="dose" and lower=="d":
            self.push("topic",index=16)
        elif view.kind in ("learning","dose") and lower=="j":
            self.activate("tests")
        elif lower=="d" and view.kind=="learning" and observed(self.frame):
            self.push("evidence",item=(self.frame,self.frame["layer"]))
        elif lower == "j" and view.kind in ("live", "review"):
            if view.kind == "live":
                self.mode = (self.mode + 1) % 3
            else:
                view.data["mode"] = (view.data["mode"] + 1) % 3
            view.index = view.offset = 0
        elif lower == "d" and view.kind == "layers" and observed(self.frame):
            self.push("evidence", item=(self.frame, view.index))
        elif lower == "f" and view.kind == "evidence":
            frame, layer = view.data["item"]
            self.send({"action":"fit","focus_layer":layer}, frame)
        elif view.kind=="steer" and lower=="w":
            self.activate("phases")
        elif view.kind == "steer" and lower == "n":
            self.activate("refit-pins")
        elif view.kind == "token" and lower in ("b", "d", "w", "r", "n", "+", "-", "="):
            frame, atom, historical = view.data["item"]
            if historical or not matches(self.frame, identity(frame)):
                self.session.inform("This sample is read-only. Return to Live to edit.", True)
            elif lower in ("+", "-", "="):
                self.step = max(.01, round(self.step + (-.01 if lower == "-" else .01), 6))
            else:
                name = {"b": "boost", "d": "suppress", "w": "toggle-pin", "r": "subtract", "n":"refit"}[lower]
                row = next((v for v in self.pane.rows if v.target == name), None)
                if row:
                    self.activate(name, row.value)
                elif lower=="n":
                    self.session.inform("Select a fitted direction on a decoder with per-decision refits.", True)
                else:
                    self.session.inform("No positive fitted contribution for this token.", True)
        elif lower == "w" and view.kind == "live" and self.pick().target == "token":
            self.pin_token(*self.pick().value[:2])
        elif view.kind == "compare" and lower == " " and self.pick().target == "side":
            self.activate("side", self.pick().value)
        elif view.kind == "compare" and lower == "e":
            draft = next((row for row in self.pane.rows if row.target == "group-edit"), None)
            if draft:
                self.activate(draft.target,draft.value)
            else:
                self.session.inform("Choose measured pins for both sides before drafting a contrast.", True)
        elif view.kind=="compare" and lower=="k":
            draft=next((row for row in self.pane.rows if row.target=="gap"),None)
            if draft:
                self.activate(draft.target,draft.value)
            else:
                self.session.inform("K needs one measured token on each side and a decoder with gap support.",True)
        elif lower in SHORTCUTS and any(v.kind == "review" for v in self.stack):
            self.session.inform("History is read-only. Press 1 to return to Live.")
        elif lower in SHORTCUTS and view.kind != "confirm":
            self.activate(SHORTCUTS[lower])
        elif key in ("TAB", "SHIFT_TAB"):
            items = self.frame.get("vectors", [])
            if not items:
                self.go("steer")
                return
            index = items.index(self.selected_vector())
            target = (index + (-1 if key == "SHIFT_TAB" else 1)) % len(items)
            self.vector_id = items[target]["id"]
            if self.page == "steer" or view.kind != "live":
                self.go("steer")
                self.view.index = target
        elif lower in (" ", "x", "+", "-", "=") and view.kind in ("live", "steer", "vector"):
            if view.kind == "vector":
                self.modify(lower, *view.data["item"])
            else:
                self.modify(lower, self.frame, self.selected_vector())



def palette(home):
    mode = _design["preference"](home)
    if mode == "tokyo-night":
        return TOKYO_NIGHT
    return LIGHT if mode == "light" or mode == "auto" and _design["detect_light"]() else DARK


def appearance_mode(home, value=""):
    """Use the shared, atomic preference writer for the desktop and standalone clients."""
    cleaned = " ".join(str(value or "").strip().lower().split())
    if cleaned and cleaned != "status":
        canonical = _design["normalize_mode"](cleaned)
        if not canonical:
            raise ValueError("Use /theme light, /theme dark, /theme tokyo night or /theme auto.")
        _design["save"](home, canonical)
    mode = _design["preference"](home)
    if mode == "auto":
        active = "light" if palette(home) is LIGHT else "dark"
        return f"Auto · {active}"
    return _design["THEME_LABELS"].get(mode, mode.capitalize())


def ansi_styles(colors):
    def rgb(key):
        c = colors[key]
        return ";".join(str(int(c[i:i+2], 16)) for i in range(0, 6, 2))

    def rgb_hex(hex_str):
        c = hex_str.lstrip("#")
        return ";".join(str(int(c[i:i+2], 16)) for i in range(0, 6, 2))

    def style(fg, bg, bold=False):
        return f"\033[0;{1 if bold else 22};38;2;{rgb(fg)};48;2;{rgb(bg)}m"

    def style_bg_hex(fg, bg_hex, bold=False):
        return f"\033[0;{1 if bold else 22};38;2;{rgb(fg)};48;2;{rgb_hex(bg_hex)}m"

    theme_name = "light" if colors.get("bg", "").lower() == "f1f5f9" else (
        "tokyo-night" if colors.get("bg", "").lower() == "1a1b26" else "dark")
    ext = _design["theme_ext"](theme_name)
    return {**{k: style(k, "card", k in ("accent", "warn", "bad")) for k in
               ("text", "muted", "accent", "good", "warn", "tag", "bad")},
            "title": style("text", "bg", True), "nav": style("muted", "bar"),
            "pill": style("ink", "pill", True), "section": style("accent", "bar", True),
            "space": style("text", "bg"), "focus": style("text", "focus", True),
            "user_head": style("accent", "user_bg", True), "user_text": style("text", "user_bg"),
            "chat_head": style("good", "chat_bg", True), "chat_text": style("text", "chat_bg"),
            "chat_muted": style("muted", "chat_bg"),
            "think_head": style_bg_hex("tag", ext["think_bg"], True),
            "think_text": style_bg_hex("muted", ext["think_bg"]),
            "quote_text": style_bg_hex("text", ext["quote_bg"])}


def _detect_theme_from_style(style):
    space = style.get("space", "")
    if "48;2;241;245;249" in space:
        return "light"
    if "48;2;26;27;38" in space:
        return "tokyo-night"
    return "dark"


def _resolve_span_ansi(spec, theme, style):
    """Resolve a semantic, gradient, heatmap, chip, or RGB span into a 24-bit ANSI sequence."""
    pal = _design["PALETTES"].get(theme, _design["DARK"])
    ext = _design["theme_ext"](theme)
    rgb_fg = _design["rgb_fg"]
    rgb_bg = _design["rgb_bg"]
    hex_rgb = _design["hex_rgb"]

    if isinstance(spec, tuple) and spec:
        kind = spec[0]
        if kind == "fg":
            _, rgb, bold = spec
            return ("\033[1m" if bold else "\033[22m") + rgb_fg(*rgb)
        if kind == "bg":
            return rgb_bg(*spec[1])
        if kind == "fgbg":
            _, frgb, brgb, bold = spec
            return ("\033[1m" if bold else "\033[22m") + rgb_fg(*frgb) + rgb_bg(*brgb)
        if kind == "grad":
            _, ratio, tone = spec
            stops = ext.get("grad_" + tone, ext["grad_cobalt"])
            rgb = _design["sample_ramp"](stops, ratio)
            return rgb_fg(*rgb)
        if kind == "hero_grad":
            _, ratio, tone = spec
            stops = ext.get("grad_" + tone, ext["grad_cobalt"])
            rgb = _design["sample_ramp"](stops, ratio)
            return "\033[1m" + rgb_fg(*rgb) + rgb_bg(*hex_rgb(pal["panel"]))
        if kind == "heat_swatch":
            _, val, signed = spec
            rgb = _design["heatmap_rgb"](val, theme=theme, signed=signed)
            return rgb_fg(*rgb)
        if kind == "heat_fg":
            _, val, signed = spec
            if val is None or (signed and abs(float(val)) < 0.18):
                return "\033[22m" + rgb_fg(*hex_rgb(pal["dim"]))
            if signed:
                mag = min(1.0, (abs(float(val)) - 0.18) / 0.82)
                if float(val) > 0:
                    rgb = _design["lerp_rgb"](hex_rgb(pal["blue"]), hex_rgb(pal["good"]), mag)
                else:
                    rgb = _design["lerp_rgb"](hex_rgb(pal["warn"]), hex_rgb(pal["bad"]), mag)
                return ("\033[1m" if mag >= 0.45 else "\033[22m") + rgb_fg(*rgb)
            rgb = _design["heatmap_rgb"](val, theme=theme, signed=False)
            return "\033[1m" + rgb_fg(*rgb)
        if kind == "heat_cross":
            _, val, signed = spec
            bg_rgb = _design["heatmap_rgb"](val, theme=theme, signed=signed)
            fg_rgb = hex_rgb(pal["ink"] if theme != "light" else "#FFFFFF")
            return "\033[1m" + rgb_fg(*fg_rgb) + rgb_bg(*bg_rgb)
        if kind == "heat2":
            _, top_v, bot_v, signed = spec
            t_rgb = _design["heatmap_rgb"](top_v, theme=theme, signed=signed)
            b_rgb = _design["heatmap_rgb"](bot_v, theme=theme, signed=signed) if bot_v is not None else hex_rgb(pal["panel"])
            return "\033[22m" + rgb_fg(*t_rgb) + rgb_bg(*b_rgb)
        if kind == "lang":
            _, lang = spec
            _, l_rgb = _design["lang_meta"](lang, theme=theme)
            return "\033[1m" + rgb_fg(*l_rgb)
        return ""

    if not isinstance(spec, str):
        return ""
    if spec == "keycap":
        return "\033[1m" + rgb_fg(*hex_rgb(ext["keycap_fg"])) + rgb_bg(*hex_rgb(ext["keycap_bg"]))
    if spec == "match":
        return "\033[1m" + rgb_fg(*hex_rgb(ext["match_fg"])) + rgb_bg(*hex_rgb(ext["match_bg"]))
    if spec == "track":
        return "\033[22m" + rgb_fg(*hex_rgb(ext["track_fg"]))
    if spec == "scroll_track":
        return "\033[22m" + rgb_fg(*hex_rgb(ext["scroll_track"]))
    if spec == "scroll_thumb":
        return "\033[1m" + rgb_fg(*hex_rgb(ext["scroll_thumb"]))
    if spec == "code":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["teal"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_bg":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["body"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_kw":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["purple"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_type":
        return "\033[22m" + rgb_fg(*hex_rgb(ext["syn_type"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_attr":
        return "\033[22m" + rgb_fg(*hex_rgb(ext["syn_attr"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_key":
        return "\033[1m" + rgb_fg(*hex_rgb(ext["syn_key"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_var":
        return "\033[22m" + rgb_fg(*hex_rgb(ext["syn_var"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_str":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["good"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_num":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["warn"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_cmt":
        return "\033[3m" + rgb_fg(*hex_rgb(pal["dim"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "code_diff_hdr":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["ink"])) + rgb_bg(*hex_rgb(ext["code_hdr_bg"]))
    if spec == "code_diff_hunk":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["teal"])) + rgb_bg(*hex_rgb(ext["code_hdr_bg"]))
    if spec == "code_hdr":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["ink"])) + rgb_bg(*hex_rgb(ext["code_hdr_bg"]))
    if spec == "code_border":
        return "\033[22m" + rgb_fg(*hex_rgb(ext["code_border"])) + rgb_bg(*hex_rgb(ext["code_bg"]))
    if spec == "hero_border":
        return "\033[22m" + rgb_fg(*hex_rgb(ext["code_border"]))
    if spec == "hero_accent":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["blue"]))
    if spec == "hero_card":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["body"])) + rgb_bg(*hex_rgb(pal["panel"]))
    if spec == "hero_card_ink":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["ink"])) + rgb_bg(*hex_rgb(pal["panel"]))
    if spec == "hero_card_dim":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["dim"])) + rgb_bg(*hex_rgb(pal["panel"]))
    if spec == "hero_card_teal":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["teal"])) + rgb_bg(*hex_rgb(pal["panel"]))
    if spec == "hero_card_blue":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["blue"])) + rgb_bg(*hex_rgb(pal["panel"]))
    if spec == "hero_card_good":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["good"])) + rgb_bg(*hex_rgb(pal["panel"]))
    if spec == "hero_card_purple":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["purple"])) + rgb_bg(*hex_rgb(pal["panel"]))
    if spec == "tbl_border":
        return "\033[22m" + rgb_fg(*hex_rgb(ext["tbl_border"]))
    if spec == "tbl_head":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["ink"])) + rgb_bg(*hex_rgb(ext["tbl_head_bg"]))
    if spec == "tbl_even":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["body"])) + rgb_bg(*hex_rgb(ext["tbl_even_bg"]))
    if spec == "tbl_zebra":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["body"])) + rgb_bg(*hex_rgb(ext["tbl_zebra_bg"]))
    if spec.startswith("tbl_") and spec.endswith(("_e", "_z")):
        row_bg = ext["tbl_zebra_bg"] if spec.endswith("_z") else ext["tbl_even_bg"]
        kind_t = spec[4:-2]
        if kind_t == "good":
            return "\033[1m" + rgb_fg(*hex_rgb(pal["good"])) + rgb_bg(*hex_rgb(row_bg))
        if kind_t == "bad":
            return "\033[1m" + rgb_fg(*hex_rgb(pal["bad"])) + rgb_bg(*hex_rgb(row_bg))
        if kind_t == "warn":
            return "\033[1m" + rgb_fg(*hex_rgb(pal["warn"])) + rgb_bg(*hex_rgb(row_bg))
        if kind_t == "num":
            return "\033[22m" + rgb_fg(*hex_rgb(pal["ink"])) + rgb_bg(*hex_rgb(row_bg))
        if kind_t == "bold":
            return "\033[1m" + rgb_fg(*hex_rgb(pal["ink"])) + rgb_bg(*hex_rgb(row_bg))
        if kind_t == "code":
            return "\033[22m" + rgb_fg(*hex_rgb(pal["teal"])) + rgb_bg(*hex_rgb(row_bg))
    if spec == "quote_bg":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["body"])) + rgb_bg(*hex_rgb(ext["quote_bg"]))
    if spec == "think_bg":
        return "\033[3m" + rgb_fg(*hex_rgb(pal["dim"])) + rgb_bg(*hex_rgb(ext["think_bg"]))
    if spec == "tool_bg":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["body"])) + rgb_bg(*hex_rgb(ext["tool_bg"]))
    if spec == "diff_add":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["good"])) + rgb_bg(*hex_rgb(ext["diff_add_bg"]))
    if spec == "diff_add_emph":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["good"])) + rgb_bg(*hex_rgb(ext["diff_add_emph"]))
    if spec == "diff_del":
        return "\033[22m" + rgb_fg(*hex_rgb(pal["bad"])) + rgb_bg(*hex_rgb(ext["diff_del_bg"]))
    if spec == "diff_del_emph":
        return "\033[1m" + rgb_fg(*hex_rgb(pal["bad"])) + rgb_bg(*hex_rgb(ext["diff_del_emph"]))
    if spec.startswith("chip:"):
        cat = spec[5:]
        fg_h, bg_h = ext["chips"].get(cat, ext["chips"]["SYS"])
        return "\033[1m" + rgb_fg(*hex_rgb(fg_h)) + rgb_bg(*hex_rgb(bg_h))
    if spec.startswith("fchip:"):
        tag = spec[6:].upper()
        cat = _design["FILE_BADGE_CATS"].get(tag, "SYS")
        fg_h, bg_h = ext["chips"].get(cat, ext["chips"]["SYS"])
        return "\033[1m" + rgb_fg(*hex_rgb(fg_h)) + rgb_bg(*hex_rgb(bg_h))
    if spec.startswith("pill:"):
        tone = spec[5:]
        pill_map = {
            "good": (pal["good"], pal["good_bg"]),
            "warn": (pal["warn"], pal["warn_bg"]),
            "bad": (pal["bad"], pal["bad_bg"]),
            "blue": (pal["blue"], pal["focus"]),
            "teal": (pal["teal"], ext["chips"]["GPU"][1]),
            "purple": (pal["purple"], ext["chips"]["LENS"][1]),
            "pink": (pal["pink"], ext["chips"]["CHAT"][1]),
            "dim": (pal["dim"], pal["raised"]),
        }
        fg_h, bg_h = pill_map.get(tone, (pal["ink"], pal["focus"]))
        return "\033[1m" + rgb_fg(*hex_rgb(fg_h)) + rgb_bg(*hex_rgb(bg_h))
    if spec.startswith("bold:"):
        tone = spec[5:]
        fg_h = pal.get(tone, pal["ink"])
        return "\033[1m" + rgb_fg(*hex_rgb(fg_h))
    if spec.startswith("italic:"):
        tone = spec[7:]
        fg_h = pal.get(tone, pal["dim"])
        return "\033[3m" + rgb_fg(*hex_rgb(fg_h))
    if spec.startswith("strike:"):
        tone = spec[7:]
        fg_h = pal.get(tone, pal["dim"])
        return "\033[9m" + rgb_fg(*hex_rgb(fg_h))
    if spec.startswith("underline:"):
        tone = spec[10:]
        fg_h = pal.get(tone, pal["blue"])
        return "\033[4m" + rgb_fg(*hex_rgb(fg_h))
    alias = {"accent": "blue", "muted": "dim", "tag": "pink", "text": "ink"}.get(spec, spec)
    if alias in pal:
        return "\033[22m" + rgb_fg(*hex_rgb(pal[alias]))
    return style.get(spec, "")


def _render_spans(value, spans, base_color, theme, style):
    if not spans:
        return value
    n = len(value)
    ordered = sorted(((max(0, a), min(n, b), s) for a, b, s in spans if a < b and a < n and b > 0), key=lambda x: (x[0], -x[1]))
    if not ordered:
        return value
    out = []
    cursor = 0
    for start, end, spec in ordered:
        if start < cursor:
            if end <= cursor:
                continue
            start = cursor
        if start > cursor:
            out.append(value[cursor:start])
        seq = _resolve_span_ansi(spec, theme, style)
        if seq:
            out.append(seq + value[start:end] + base_color)
        else:
            out.append(value[start:end])
        cursor = end
    if cursor < n:
        out.append(value[cursor:])
    return "".join(out)


def paint(rows, previous, margin, style):
    output = []
    theme = _detect_theme_from_style(style)
    for i, row in enumerate(rows):
        if i < len(previous) and previous[i] == row:
            continue
        color = style[row.role]
        value = row.text
        if row.role == "nav":
            a, b = row.value
            a, b = a + margin, b + margin
            value = value[:a] + style["pill"] + value[a:b] + color + value[b:]
        elif row.spans:
            value = _render_spans(value, row.spans, color, theme, style)
        output.append(f"\033[{i+1};1H" + color + "\033[2K" + value + "\033[0m")
    return "".join(output)


def run(home, label, request, parse, read_key, auto_close_ms=0, page="live"):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        return {"ok": False, "error": "Use /jlens live for a text reading."}
    session = LiveSession(request)
    ui = Menu(session, parse, label, page)
    colors = palette(home)
    style = ansi_styles(colors)
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd) if termios else None
    deadline = time.monotonic() + auto_close_ms / 1000 if auto_close_ms else None
    previous, size, dirty, stamp = [], None, True, None
    try:
        if tty: tty.setraw(fd)
        sys.stdout.write("\033[?1049h\033[?25l\033[?1000h\033[?1006h")
        session.start()
        while not ui.closed and (not deadline or time.monotonic() < deadline):
            current = session.snapshot()
            # The PTY bridge exports the initial COLUMNS/LINES. Read the
            # live dimensions from the actual outer TTY after each resize.
            try:
                dimensions = os.get_terminal_size(fd)
            except OSError:
                dimensions = shutil.get_terminal_size()
            w, h = max(1, dimensions.columns - 1), max(1, dimensions.lines)
            old_sample = time.monotonic() - current.current.get("_at", time.monotonic()) > 3
            update = id(current.current), current.notice, current.queued, current.busy, current.error, old_sample
            latest = palette(home)
            if latest is not colors:
                colors = latest
                style = ansi_styles(colors)
                previous, dirty = [], True
            if dimensions != size:
                sys.stdout.write("\033[2J")
                previous, dirty, size = [], True, dimensions
            if dirty or stamp != update:
                rows = ui.draw(current, w, h)
                sys.stdout.write("\033[?2026h"+paint(rows, previous, ui.margin, style)+"\033[?2026l")
                sys.stdout.flush()
                previous, stamp, dirty = rows, update, False
            key = read_key(fd, .065)
            if key:
                ui.key(key)
                dirty = True
    except BaseException:
        session.close()
        raise
    finally:
        try:
            sys.stdout.write("\033[0m\033[?1006l\033[?1000l\033[?25h\033[?1049l")
            sys.stdout.flush()
        finally:
            if termios and old is not None: termios.tcsetattr(fd, termios.TCSADRAIN, old)
    receipt=session.finish_popup()
    if not receipt.get("ok"):return receipt
    state = session.snapshot()
    return {"ok": True, "action": "closed", "message":receipt.get("message"), "has_inspect": bool(state.recent),
            "available": bool(state.current.get("ok")), "window_label": label,
            "theme": "tokyo-night" if colors is TOKYO_NIGHT else "light" if colors is LIGHT else "dark"}


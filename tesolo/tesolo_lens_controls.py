"""Shared terminal keys and live steering syntax. No chat runtime imports."""
from __future__ import annotations

import math
import os
import re
import select
import shlex
from typing import Any

DEFAULT_STEER_LAYERS = [12, 28]
_LAYER_RE = re.compile(r"^[lL]?(\d{1,2})(?:(?:-|\.\.)[lL]?(\d{1,2}))?$")
_FLOAT_RE = re.compile(r"^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$")


def parse_layer_spec(spec: str, default: list[int] | None = None) -> list[int] | None:
    s = str(spec or "").strip()
    m = _LAYER_RE.match(s)
    if not m:
        return list(default) if default is not None else None
    lo = max(0, min(39, int(m.group(1))))
    hi = max(0, min(39, int(m.group(2)))) if m.group(2) is not None else lo
    if lo > hi:
        lo, hi = hi, lo
    return [lo, hi]


def _is_layer_token(tok: str) -> bool:
    s = tok.strip()
    if not s:
        return False
    # Require leading 'L'/'l' OR explicit range '-'/'..' so plain integers stay numbers/strengths
    if s[0] in ("l", "L") or "-" in s or ".." in s:
        return bool(_LAYER_RE.match(s))
    return False


def parse_steer_args(raw: str, *, parse_strength=True) -> dict[str, Any]:
    """Parse `/jlens steer "<prompt>" [strength] [L12-L28]` or `"<pos> // <neg>" [strength] [L12-L28]`."""
    text = str(raw or "").strip()
    if not text:
        return {"ok": False, "error": 'Usage: /jlens steer "<prompt>" [strength] [L12-L28]  or  "<pos> // <neg>" [strength]'}
    try:
        toks = shlex.split(text)
    except ValueError:
        toks = text.split()
    layers = list(DEFAULT_STEER_LAYERS)
    strength = 1.0
    name = ""
    # Extract trailing --name / layer spec / strength cleanly
    cleaned: list[str] = []
    i = 0
    while i < len(toks):
        if toks[i] == "--name" and i + 1 < len(toks):
            name = toks[i + 1].strip()
            i += 2
            continue
        cleaned.append(toks[i])
        i += 1
    took_strength=not parse_strength
    while cleaned:
        tail = cleaned[-1]
        if _is_layer_token(tail) and len(cleaned) >= 2:
            parsed_l = parse_layer_spec(tail)
            if parsed_l is not None:
                layers = parsed_l
                cleaned.pop()
                continue
        if not took_strength and _FLOAT_RE.match(tail) and len(cleaned) >= 2:
            took_strength=True
            strength = max(-5.0, min(5.0, float(tail)))
            cleaned.pop()
            continue
        break
    prompt_body = " ".join(cleaned).strip()
    if not prompt_body:
        return {"ok": False, "error": "Missing steering prompt text."}
    neg_prompt = None
    if "//" in prompt_body:
        pos_part, neg_part = prompt_body.split("//", 1)
        pos_prompt = pos_part.strip()
        neg_prompt = neg_part.strip() or None
    else:
        pos_prompt = prompt_body
    if not pos_prompt:
        return {"ok": False, "error": "Positive steering prompt cannot be empty."}
    return {
        "ok": True,
        "prompt": pos_prompt,
        "neg_prompt": neg_prompt,
        "strength": strength,
        "layers": layers,
        "name": name or (pos_prompt[:28].strip() + ("…" if len(pos_prompt) > 28 else "")),
    }


def read_key(fd: int, timeout_s: float = 0.12) -> str | None:
    import time
    control = getattr(read_key, "_control", {})
    queued = b""
    if fd in control:
        previous, stamp, data = control[fd]
        if os.path.samestat(previous, os.fstat(fd)) and (len(data) == 1 or time.monotonic() - stamp < 1):
            queued = data
        else:
            control.pop(fd)
    if len(queued) != 1 and not select.select([fd], [], [], timeout_s)[0]:
        return None
    control.pop(fd, None)
    def keep(data):
        control[fd] = (os.fstat(fd), time.monotonic(), data)
        read_key._control = control

    prefix = queued[1:]
    # A remote terminal can split a UTF-8 character across multiple reads.
    # Keep incomplete text per input descriptor without stalling the UI or
    # consuming a control key after a malformed sequence.
    pending = getattr(read_key, "_utf8", {})
    buf = pending.pop(fd, b"")
    while True:
        b = queued[:1] or os.read(fd, 1)
        queued = b""
        if not b:
            return "EOF"
        ch = b[0]
        if ch < 128:
            break
        if 0xC2 <= ch <= 0xF4:
            buf = b
        elif buf and 0x80 <= ch < 0xC0:
            buf += b
        else:
            return None
        total = 2 if buf[0] < 0xE0 else 3 if buf[0] < 0xF0 else 4
        if len(buf) == total:
            return buf.decode("utf-8",errors="ignore") or None
        if not select.select([fd], [], [], 0)[0]:
            pending[fd] = buf
            read_key._utf8 = pending
            return None
    if ch == 3:
        return "CTRL_C"
    if ch in (10, 13):
        return "ENTER"
    if ch == 9:
        return "TAB"
    if ch in (127, 8):
        return "BACKSPACE"
    if ch == 21:
        return "CTRL_U"
    if ch == 22:
        return "CTRL_V"
    if ch == 27:
        seq = prefix
        while True:
            r2, _, _ = select.select([fd], [], [], 0.03)
            if not r2:
                if seq:
                    # CSI/SS3 may straddle two reads, including the end-paste key.
                    keep(b"\x1b" + seq)
                    return None
                break
            nb = os.read(fd, 1)
            if not nb:
                return "EOF"
            if not seq and nb in (b"j",b"J",b"e",b"E",b"v",b"V",b"r",b"R",b"q",b"Q",b"m",b"M"):
                return "ALT_"+nb.decode("ascii").upper()
            if not seq and nb not in (b"[", b"O"):
                # Escape closed a menu. The next byte belongs to the user's draft.
                keep(nb)
                return "ESC"
            if seq and not 32 <= nb[0] <= 126:
                keep(nb)
                return "ESC_SEQ"
            seq += nb
            if len(seq) >= 40 or (len(seq) >= 2 and 64 <= nb[0] <= 126):
                break
        if not seq:
            return "ESC"
        s = seq.decode("latin1", errors="ignore")
        mouse = re.fullmatch(r"\[<(\d+);(\d+);(\d+)([Mm])", s)
        if mouse:
            prefix = "MOUSE_UP," if mouse.group(4) == "m" else "MOUSE,"
            return prefix + ",".join(mouse.groups()[:3])
        navigation = {"OQ":"F2","[12~":"F2","[200~":"PASTE","[201~":"PASTE_END",
                      "[H": "HOME", "[1~": "HOME", "OH": "HOME", "[F": "END",
                      "[4~": "END", "OF": "END", "[5~": "PAGEUP", "[6~": "PAGEDOWN",
                      "[1;3A": "ALT_UP", "[1;3B": "ALT_DOWN"}
        if s in navigation:
            return navigation[s]
        if s in ("[A", "OA"):
            return "UP"
        if s in ("[B", "OB"):
            return "DOWN"
        if s in ("[C", "OC"):
            return "RIGHT"
        if s in ("[D", "OD"):
            return "LEFT"
        if s == "[Z":
            return "SHIFT_TAB"
        if s == "[3~":
            return "DELETE"
        if s in ("[13u", "[13;1u"):
            return "ENTER"
        if s in ("[27u", "[27;1u"):
            return "ESC"
        # Kitty CSI-u and xterm modifyOtherKeys Alt+<letter> sequences (e.g. Alt+Q: [113;3u / [27;3;113~)
        m_csiu = re.fullmatch(r"\[(\d+)(?::\d+)?;(\d+)(?::\d+)?u", s)
        if m_csiu:
            code, mod = int(m_csiu.group(1)), int(m_csiu.group(2))
            if (mod - 1) & 2:  # Alt modifier bit
                ch_u = chr(code).upper() if 32 <= code <= 126 else ""
                if ch_u in ("J", "E", "V", "R", "Q", "M"):
                    return "ALT_" + ch_u
        m_mod = re.fullmatch(r"\[27;(\d+);(\d+)~", s)
        if m_mod:
            mod, code = int(m_mod.group(1)), int(m_mod.group(2))
            if (mod - 1) & 2:
                ch_u = chr(code).upper() if 32 <= code <= 126 else ""
                if ch_u in ("J", "E", "V", "R", "Q", "M"):
                    return "ALT_" + ch_u
        return "ESC_SEQ"
    return chr(ch)


# ---------------------------------------------------------------------------
# Interactive In-Terminal /jlens TUI Modal
# ---------------------------------------------------------------------------
def live_strength(value):
    value = str(value).strip()
    try:
        result = float(value[:-1])/100 if value.endswith("%") else float(value)
        if math.isfinite(result):
            return result
    except ValueError:
        pass
    raise ValueError("Use a percentage or fraction such as 5% or 0.05.")


# The decoder resolves these symbols against the selected model's vocabulary.
# Names describe token contrasts, not validated behavioural effects.
RECIPES = {
    "verify": ("+check +verify -guess", "thinking"),
    "proof": ("+proof +therefore -maybe", "thinking"),
    "test": ("+test +error -ignore", "thinking"),
    "brief": ("+summary +answer -also", "answer"),
    "explain": ("+example +because -brief", "answer"),
    "ocean": ("+ocean -forest", "all"),
    "first": ("+first -second", "all"),
}
SCOPES = ("thinking", "answer", "all")
HOOK_PHASES = SCOPES + ("tool",)


def hook_operation(kind,args):
    """Build a single decoder transaction. Times count bursts, not tokens."""
    if not args:
        return {"action":"loop-status"}
    name=args[0].lower()
    if name in ("status","pause","resume","restart","stop"):
        if len(args)!=1:
            raise ValueError("Use loop "+name+" by itself.")
        return {"action":"loop-"+name}
    data={}
    rest=[]
    phase=None
    for arg in args[1:]:
        if "=" in arg:
            k,_,v=arg.partition("=")
            if kind=="track" and k in ("target","warm","memory"):
                if k in data:
                    raise ValueError("Set each tracking option once.")
                if k=="target":
                    n=float(v)
                    if not math.isfinite(n) or abs(n)>3:
                        raise ValueError("Use a target between −3 and 3 standard deviations.")
                else:
                    if not re.fullmatch(r"[0-9]{1,4}",v) or not (4 if k=="warm" else 1)<=int(v)<=1024:
                        raise ValueError("Choose warm=4…1024 and memory=1…1024.")
                    n=int(v)
                data[k]=n
            elif k in data or k not in ("on","every","wait","times","after") or not v:
                raise ValueError("Use on=8 every=32 times=4 wait=0 after=word. Each option appears once.")
            elif k!="after":
                if not re.fullmatch(r"[0-9]{1,7}",v) or not (0 if k in ("wait","times") else 1)<=int(v)<=1000000:
                    raise ValueError("Invalid decision count for "+k)
                v=int(v)
                data[k]=v
            else:data[k]=v
        elif arg in HOOK_PHASES and (name!="gap" or len(rest)>=2):
            if phase:raise ValueError("Select one phase.")
            phase=arg
        else:rest.append(arg)
    if kind=="hook" and ("times" in data or "every" in data):
        raise ValueError("Use loop for a repeating hook.")
    after=data.pop("after",None)
    width=data.get("on",8)
    cfg=dict(on=width,every=data.get("every",width if kind=="hook" else max(width,32)),
             times=data.get("times",1 if kind=="hook" else 4),wait=data.get("wait",0))
    if width>cfg["every"]:
        raise ValueError("Every must cover the full on duration.")
    if kind=="track":
        if name=="gap":
            raise ValueError("Use track with fixed vectors, or loop gap for a two-token score target.")
        cfg.update(warm=data.get("warm",16),memory=data.get("memory",8),target=data.get("target",.5))
    if name=="current":
        if rest:raise ValueError("Use loop current with timing options. It keeps existing strengths.")
        cmd=dict(action="loop-current")
    elif name=="gap":
        if not 2<=len(rest)<=4:
            raise ValueError("Use loop gap ocean forest 1 2% on=8 every=32 times=4.")
        cmd=live_operation("gap "+shlex.join(rest))
        phase=phase or "all"
    else:
        if len(rest)>1:raise ValueError("Use loop verify 2% thinking on=8 every=32 times=4.")
        cmd=recipe_action(name,live_strength(rest[0]) if rest else .02)
    if phase:cmd["scope"]=phase
    if kind=="hook":cmd["_once"]=True
    cmd.update(action="loop-start",target_action=cmd["action"],schedule=cfg,after_token=after)
    return cmd


def tune_operation(args):
    """Adjust a running controller without resetting its baseline or budget."""
    values={}
    for arg in args:
        k,sep,v=arg.partition("=")
        if k in values or not sep or not v or k not in ("cap","memory","target"):
            raise ValueError("Use tune target=0.5 memory=8 cap=2%. Set each option once.")
        if k=="cap":
            value=live_strength(v)
            if not 0<value<=.10:
                raise ValueError("Choose a positive cap up to 10%.")
        elif k=="memory":
            if not re.fullmatch(r"[0-9]{1,4}",v) or not 1<=int(v)<=1024:
                raise ValueError("Choose memory from 1 to 1024.")
            value=int(v)
        else:
            try:value=float(v)
            except ValueError:value=math.nan
            if not -3<=value<=3:
                raise ValueError("Choose a target between −3 and 3 standard deviations.")
        values[k]=value
    if not values:raise ValueError("Use tune target=0.5 memory=8 cap=2%.")
    return dict(action="loop-tune",tuning=values)


def recipe_action(name, strength=.02, scope=None):
    name = name.lower()
    if name not in RECIPES:
        raise ValueError("Choose a preset from " + ", ".join(RECIPES))
    terms, default = RECIPES[name]
    if scope is None:
        scope = default
    if not 0 < strength <= .10 or scope not in SCOPES:
        raise ValueError("Choose up to 10% and thinking, answer or all.")
    return dict(action="preset-apply", name=name, spec=f"{terms} {strength}", scope=scope)


def live_operation(line):
    sub, _, rest = line.strip().partition(" ")
    sub = sub.lower()
    rest = rest.strip()
    if sub == "inspect" and rest:
        return {"action": "probe", "prompt": rest}
    args = shlex.split(rest)
    if sub=="tune":
        return tune_operation(args)
    if sub in ("hook","loop","track"):
        return hook_operation(sub,args)
    if sub=="scope":
        if rest not in HOOK_PHASES:
            raise ValueError("Choose thinking, answer, tool or all.")
        return dict(action="scope",scope=rest)
    if sub == "pin":
        return {"action": "pin", "terms": args}
    if sub == "gap":
        if not 2<=len(args)<=4 or args[0]==args[1]:
            raise ValueError("Use gap ocean forest 1 5% with two distinct tokens.")
        for token in args[:2]:
            if not token or any(c.isspace() for c in token):
                raise ValueError("Use two single tokens or exact IDs.")
            if token.startswith("#") and (not re.fullmatch(r"#[0-9]{1,10}",token) or int(token[1:])>=2**31):
                raise ValueError("For an exact token, enter # followed by its numeric ID.")
        try:
            target=float(args[2]) if len(args)>2 else 1.
        except ValueError:
            raise ValueError("Use a minimum difference between J scores, such as 1.")
        cap=live_strength(args[3]) if len(args)==4 else .05
        if not math.isfinite(target) or not 0<cap<=1:
            raise ValueError("Choose a finite score gap and a positive cap up to 100%.")
        return dict(action="gap",terms=args[:2],target=target,strength=cap)
    if sub == "layer":
        if not re.fullmatch(r"[lL]?[0-9]+", rest):
            raise ValueError("Enter a zero-based layer number.")
        return {"layer": int(rest.lstrip("Ll"))}
    if sub == "edit" and rest:
        if len(args) > 1 and args[-1].endswith("%"):
            rest = " ".join([*args[:-1], str(live_strength(args[-1]))])
        return {"edit": rest}
    if sub in ("clear","undo","cancel") and not rest: return {"action":sub}
    if sub == "fit":
        if not rest:
            return {"action": "fit"}
        if not re.fullmatch(r"[lL]?[0-9]+", rest):
            raise ValueError("Use fit or fit L16.")
        return {"action": "fit", "focus_layer": int(rest.lstrip("Ll"))}
    if sub == "steer":
        # A percent or fractional dose is a single suffix. A number in
        # the prompt immediately preceding it belongs to the prompt.
        dose=.05
        if len(args)>1 and (args[-1].endswith("%") or _FLOAT_RE.fullmatch(args[-1])):
            dose=live_strength(args.pop())
            if abs(dose)>5:
                raise ValueError("Use a strength up to 5. Quote a prompt ending in a number.")
        parsed = parse_steer_args(shlex.join(args),parse_strength=False)
        if not parsed.get("ok"): raise ValueError(parsed.get("error"))
        if any(_is_layer_token(x) for x in args):
            raise ValueError("Select the target layer with L in the live viewer.")
        return {"action":"steer","prompt":parsed["prompt"],"neg_prompt":parsed.get("neg_prompt"),
                "strength":dose}
    if sub in ("rm","remove","del","delete") and len(args)==1: return {"action":"remove","id":args[0]}
    if sub=="scale" and len(args)==2: return {"action":sub,"id":args[0],"strength":live_strength(args[1])}
    if sub=="toggle" and len(args) in (1,2):
        extra = {}
        if len(args)==2:
            if args[1] not in ("on","off"): raise ValueError("Use toggle ID on or off.")
            extra["enabled"]=args[1]=="on"
        return {"action":sub,"id":args[0],**extra}
    if sub in ("preset","presets"):
        if args and args[0]=="use":
            if not 2 <= len(args) <= 4:
                raise ValueError("Use preset use verify [2%] [thinking|answer|all].")
            scope = args.pop() if len(args)>2 and args[-1] in SCOPES else None
            if len(args)>3:
                raise ValueError("Choose thinking, answer or all.")
            return recipe_action(args[1], live_strength(args[2]) if len(args)>2 else .02, scope)
        return {"action":"preset-"+(args[0] if args else "list"),"name":" ".join(args[1:])}
    raise ValueError("Use edit, gap, pin, steer, scope, scale, toggle, remove, clear, undo, fit or preset.")



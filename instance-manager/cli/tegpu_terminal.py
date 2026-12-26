"""ToolsEnabled shared terminal controls."""
import math, os, re, tempfile, time, unicodedata
from pathlib import Path

MODES = ("light", "dark", "auto")

DARK = dict(base="#070709", panel="#0F0F14", raised="#14141A", focus="#1B2D4D",
            ink="#F5F6FA", body="#CDD4E2", dim="#9BA7BD", rule="#687A96",
            blue="#70ACFF", teal="#57DEC8", purple="#B7A0FF", pink="#FF82B8",
            good="#48E09E", warn="#FFC063", bad="#FF7287", bad_bg="#35151F",
            warn_bg="#302413", good_bg="#0B2924", button="#F4F4F8", button_ink="#0C0C0E")

LIGHT = dict(base="#F1F5F9", panel="#FFFFFF", raised="#E6EDF7", focus="#DBEAFE",
             ink="#0F172A", body="#27364C", dim="#465A73", rule="#6D809C",
             blue="#1854BB", teal="#006D68", purple="#6540B1", pink="#A42261",
             good="#106540", warn="#924609", bad="#B41F3F", bad_bg="#FFE4EA",
             warn_bg="#FFF1D4", good_bg="#D9F6EB", button="#183452", button_ink="#FFFFFF")

EXT_THEMES = {
    "dark": dict(
        edge="#2A3248", track="#364059", key_bg="#1C2130", key_sel_bg="#273D66",
        pill_good="#0D2E25", pill_warn="#332512", pill_bad="#381620",
        pill_blue="#142544", pill_teal="#0E2C30", pill_pink="#32182A",
        pill_purple="#221C3A", pill_dim="#181C27",
        match_bg="#193764", match_fg="#8CC4FF",
        scroll_track="#2D354A", scroll_thumb="#70ACFF",
        grad_cobalt=((92, 162, 255), (87, 222, 200), (72, 224, 158)),
        grad_thermal=((92, 162, 255), (255, 192, 99), (255, 114, 135)),
        grad_ram=((183, 160, 255), (255, 192, 99), (255, 114, 135)),
        grad_evict=((72, 224, 158), (255, 192, 99), (255, 114, 135)),
        grad_warn=((255, 192, 99), (255, 154, 86), (255, 114, 135)),
        grad_bad=((255, 128, 146), (255, 92, 116), (242, 68, 96)),
    ),
    "light": dict(
        edge="#B7C6DA", track="#C4D0E1", key_bg="#DCE5F2", key_sel_bg="#C3DAFC",
        pill_good="#D4F4E7", pill_warn="#FEEFCE", pill_bad="#FDE0E7",
        pill_blue="#DCEAFF", pill_teal="#D4F0ED", pill_pink="#FCE0EF",
        pill_purple="#EAE1FD", pill_dim="#E7EEF6",
        match_bg="#C6DFFF", match_fg="#1248A8",
        scroll_track="#C6D2E3", scroll_thumb="#1854BB",
        grad_cobalt=((24, 84, 187), (0, 109, 104), (16, 101, 64)),
        grad_thermal=((24, 84, 187), (178, 92, 8), (180, 31, 63)),
        grad_ram=((101, 64, 177), (178, 92, 8), (180, 31, 63)),
        grad_evict=((16, 101, 64), (178, 92, 8), (180, 31, 63)),
        grad_warn=((164, 92, 10), (178, 72, 18), (180, 31, 63)),
        grad_bad=((180, 31, 63), (164, 24, 52), (146, 18, 44)),
    ),
}
METER_SUB = (" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█")
SPARK_L = (0x40, 0x04, 0x02, 0x01)
SPARK_R = (0x80, 0x20, 0x10, 0x08)
SPARK_INV_L = (0x01, 0x02, 0x04, 0x40)
SPARK_INV_R = (0x08, 0x10, 0x20, 0x80)

ANSI = re.compile(r"\x1b\[[0-9;]*m")

RESET = "\x1b[0m"


def _lerp_rgb(a, b, t):
    k = max(0.0, min(1.0, float(t)))
    return (
        int(round(a[0] + (b[0] - a[0]) * k)),
        int(round(a[1] + (b[1] - a[1]) * k)),
        int(round(a[2] + (b[2] - a[2]) * k)),
    )


def _sample_grad3(stops, t):
    k = max(0.0, min(1.0, float(t)))
    if k < 0.55:
        return _lerp_rgb(stops[0], stops[1], k / 0.55)
    return _lerp_rgb(stops[1], stops[2], (k - 0.55) / 0.45)


def _fg_rgb(rgb):
    return f"\033[38;2;{rgb[0]};{rgb[1]};{rgb[2]}m"

def preference(home):
    try:
        value = (Path(home) / "tesolo-theme").read_text().strip()
    except (OSError, UnicodeError):
        return "auto"
    return value if value in MODES else "auto"

def save(home, mode):
    if mode not in MODES:
        raise ValueError("Unknown theme")
    path = Path(home) / "tesolo-theme"
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as f:
        try:
            f.write(mode + "\n")
            f.flush()
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)

def detect_light(fallback=False):
    """Match the launcher's terminal hints without reading bytes from a live prompt."""
    for variable in ("TESOLO_LIGHT","TESOLO_TUI_LIGHT"):
        value = os.getenv(variable,"").strip().lower()
        if value in ("1","true","yes","on","y"):
            return True
        if value in ("0","false","no","off","n"):
            return False
    mode = os.getenv("TESOLO_TUI_THEME","").strip().lower()
    if mode in ("dark","light"):
        return mode=="light"
    rgb = os.getenv("TESOLO_TUI_BACKGROUND","").strip().lstrip("#")
    if re.fullmatch(r"[\da-fA-F]{3}(?:[\da-fA-F]{3})?",rgb,re.ASCII):
        if len(rgb)==3:
            rgb = "".join(c*2 for c in rgb)
        r,g,b = bytes.fromhex(rgb)
        return .2126*r + .7152*g + .0722*b >= 127.5
    bg = os.getenv("COLORFGBG", "").strip().split(";")[-1]
    if re.fullmatch("[0-9]{1,2}",bg) and int(bg)<16:
        return int(bg) in (7,15)
    return fallback

def display_changed(state, home):
    """Catch changes from another window and resize events during a repaint."""
    mode = preference(home)
    current = (tuple(size()),mode,detect_light() if mode=="auto" else None)
    if current==state.get("_display"):
        return False
    state["_display"]=current
    return True

def clean(text):
    return "".join(c if c.isprintable() else " " for c in str(text))

def tokens(n):
    """Compact binary units only when exact. Never round a user-entered limit down."""
    n = int(n or 0)
    if not n:
        return "Unknown"
    if n >= 1048576 and n % 524288 == 0:
        return f"{n/1048576:g}M"
    if n % 1024 == 0:
        return f"{n//1024}K"
    return f"{n:,}"

def parse_reply_tokens(raw):
    """Use the same exact token counts in setup, chat and the native terminal."""
    raw = str(raw).strip().lower()
    if not raw.isascii() or len(raw) > 32:
        return None
    match = re.fullmatch(r"(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?([km]?)", raw)
    if not match or (match[2] and not match[3]):
        return None
    fraction = match[2] or ""
    scale = {"k": 1024, "m": 1048576, "": 1}[match[3]]
    value, rest = divmod(int(match[1].replace(",", "") + fraction) * scale, 10**len(fraction))
    return value if not rest and 0 < value <= 2**31-1 else None

def cells(s):
    return sum(0 if unicodedata.combining(c) else 2 if unicodedata.east_asian_width(c) in "WF" else 1
               for c in ANSI.sub("", s))

def fit(text, size, *, right=False, tail=False):
    text = clean(text)
    size = max(0, size)
    if cells(text) > size:
        out = []
        used = 0
        for c in reversed(text) if tail else text:
            used += cells(c)
            if used > size:
                break
            out.append(c)
        text = "".join(reversed(out) if tail else out)
    pad = " " * (size - cells(text))
    return pad + text if right else text + pad

def join(left, right, size, gap=1):
    n = size - cells(left) - cells(right)
    return left + " " * n + right if n >= gap else left

def _rgb(code, value):
    return f"\033[{code};2;" + ";".join(str(int(value[i:i+2],16)) for i in (1,3,5)) + "m"

MOUSE_ON = "\033[?1000h\033[?1006h"

MOUSE_OFF = "\033[?1006l\033[?1000l"

PAGING = ("HOME","END","PAGEUP","PAGEDOWN")

MOVES = PAGING + ("UP","DOWN","j","k","TAB","SHIFT_TAB","WHEEL_UP","WHEEL_DOWN")

def size():
    import shutil
    try:
        return os.get_terminal_size(1)
    except OSError:
        return shutil.get_terminal_size((100,30))

def move(index, count, key, page=5):
    last = max(0,count-1)
    if key in ("HOME","END"):
        return last if key=="END" else 0
    step = -1 if key in ("UP","k","SHIFT_TAB","PAGEUP","WHEEL_UP") else 1
    if key in PAGING or key.startswith("WHEEL"):
        return min(last,max(0,index + step * (max(1,page) if key in PAGING else 1)))
    return (index + step) % max(1,count)

def read_key(fd: int, timeout_s: float = 0.12) -> str | None:
    """Read one logical key from raw tty fd (supports ANSI arrows, CSI-u, Tab, Backspace, Esc)."""
    import select
    r, _, _ = select.select([fd], [], [], timeout_s)
    if not r:
        return None
    b = os.read(fd, 1)
    if not b:
        return "EOF"
    ch = b[0]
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
    if ch == 27:
        seq = b""
        while True:
            r2, _, _ = select.select([fd], [], [], 0.03)
            if not r2:
                break
            nb = os.read(fd, 1)
            if not nb:
                break
            seq += nb
            if len(seq) >= 48 or (len(seq) >= 2 and 64 <= nb[0] <= 126):
                break
        if not seq:
            return "ESC"
        s = seq.decode("latin1", errors="ignore")
        mouse = re.fullmatch(r"\[<(\d+);(\d+);(\d+)M",s)
        if s.startswith("[<") and s.endswith("m"):
            return None
        if mouse:
            return "MOUSE," + ",".join(mouse.groups())
        nav = {"[H":"HOME","OH":"HOME","[1~":"HOME","[7~":"HOME",
               "[F":"END","OF":"END","[4~":"END","[8~":"END","[5~":"PAGEUP","[6~":"PAGEDOWN"}
        if s in nav:
            return nav[s]
        shortcuts = {"OQ":"F2", "OR":"F3", "OS":"F4", "[12~":"F2", "[13~":"F3", "[14~":"F4", "[15~":"F5",
                     "[1;1Q":"F2", "[1;1R":"F3", "[1;1S":"F4", "[17~":"F6"}
        if s in shortcuts:
            return shortcuts[s]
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
        if s in ("[13u", "[13;1u"):
            return "ENTER"
        if s in ("[27u", "[27;1u"):
            return "ESC"
        return "ESC_SEQ"
    if ch >= 0xC0:
        buf = b
        need = 1 if ch < 0xE0 else (2 if ch < 0xF0 else 3)
        for _ in range(need):
            r2, _, _ = select.select([fd], [], [], 0.02)
            if not r2:
                break
            buf += os.read(fd, 1)
        return buf.decode("utf-8", errors="ignore")
    return chr(ch)

def pointer(key, state):
    if not key.startswith("MOUSE,"):
        return key
    button,x,y = map(int,key.split(",")[1:])
    if button in (64,65):
        return "WHEEL_UP" if button==64 else "WHEEL_DOWN"
    if button == 0 and tuple(state.get("_size",())) == tuple(size()):
        for row,lo,hi,action in reversed(state.get("_hits",())):
            if y==row and lo<=x<hi:
                return action
    return ""

class Surface:
    def __init__(self, width, mode="auto", light=None):
        self.light = (detect_light() if light is None else light) if mode == "auto" else mode == "light"
        self.mode = mode
        self.theme = "light" if self.light else "dark"
        self.colors = LIGHT if self.light else DARK
        self.ext = EXT_THEMES[self.theme]
        self.fg = {k: _rgb(38, v) for k, v in self.colors.items()}
        self.bg = {k: _rgb(48, v) for k, v in self.colors.items()}
        self.xfg = {k: _rgb(38, v) for k, v in self.ext.items() if isinstance(v, str)}
        self.xbg = {k: _rgb(48, v) for k, v in self.ext.items() if isinstance(v, str)}
        self.width = width
        self.inset = 2 if width >= 58 else 1
        self.room = width - self.inset * 2
        self.lines = []
        self.hits = []
        self.anchor = None
        self.nav = None

    def legacy_skin(self):
        """Color roles shared with the /model and /join-instance editors."""
        mapping = dict(border="rule", border_lo="rule", border_hi="dim", title="ink", accent="blue",
                       local="pink", label="body", dim="dim", text="ink", muted="dim", bg="base",
                       bar_bg="panel", surface="panel", card_top="raised", sel_bg="focus",
                       cta_bg="button", cta_fg="button_ink", ok="good", warn="warn", crit="bad",
                       crit_bg="bad_bg", warn_bg="warn_bg", ok_bg="good_bg", speed="teal")
        return {key:self.colors[role] for key,role in mapping.items()}

    def paint(self, text, tone="body", bold=False):
        return self.fg[tone] + ("\033[1m" if bold else "\033[22m") + clean(text)

    def pill(self, text, tone="teal", *, fill=None, back="panel", bold=True, pad=False):
        label = f" {clean(text)} " if pad else clean(text)
        fill_bg = self.xbg[fill] if fill in self.xbg else self.bg.get(fill or "raised", self.bg["raised"])
        return fill_bg + self.fg[tone] + ("\033[1m" if bold else "\033[22m") + label + self.bg[back] + "\033[22m"

    def keycap(self, key, *, active=False, back="panel", tone="blue"):
        kbg = self.xbg["key_sel_bg" if active else "key_bg"]
        return kbg + self.fg[tone] + "\033[1m" + clean(key) + self.bg[back] + "\033[22m"

    def styled_shortcuts(self, text, *, back="raised", base_tone="body"):
        """Elevate keyboard shortcut tokens into tactile pills with 0 plain-text delta."""
        if not text:
            return ""
        parts = re.split(r"( {3,})", text)
        out = []
        bg_back = self.bg[back]
        for seg in parts:
            if not seg or seg.isspace():
                out.append(bg_back + seg)
                continue
            if "  " in seg:
                key, rest = seg.split("  ", 1)
                if key and len(key) <= 16:
                    out.append(self.keycap(key, back=back, tone="blue") + bg_back + self.paint("  " + rest, base_tone))
                    continue
            out.append(bg_back + self.paint(seg, base_tone))
        return "".join(out)

    def quorum(self, active, total=2, *, tone="good", shade="raised"):
        total = max(1, int(total or 1))
        ratio = max(0.0, min(1.0, float(active or 0) / total))
        glyph = "⣀" if ratio <= 0 else "⣤" if ratio < 0.5 else "⣶" if ratio < 1.0 else "⣿"
        return self.bg[shade] + self.paint(glyph, tone if ratio > 0 else "dim", ratio > 0)

    def grad_meter(self, value, length, *, tone="cobalt", shade="panel", tick=None):
        w = max(1, int(length))
        clamped = max(0.0, min(100.0, float(value or 0.0))) / 100.0
        grad_key = {
            "cobalt": "grad_cobalt", "teal": "grad_cobalt", "blue": "grad_cobalt", "good": "grad_cobalt",
            "thermal": "grad_thermal", "ram": "grad_ram", "purple": "grad_ram",
            "evict": "grad_evict", "warn": "grad_warn", "bad": "grad_bad",
        }.get(tone, "grad_cobalt")
        stops = self.ext[grad_key]
        units = int(round(clamped * w * 8))
        full, rem = divmod(units, 8)
        tick_i = -1
        if tick is not None and 0 < tick < 100:
            tick_i = max(0, min(w - 1, int(round((tick / 100.0) * (w - 1)))))
        bg_s = self.bg[shade]
        track_fg = self.xfg["track"]
        out = [bg_s]
        for i in range(w):
            t = 1.0 if w <= 1 else i / (w - 1)
            if i == tick_i:
                out.append(self.fg["warn"] + "\033[1m┃\033[22m")
            elif i < full:
                out.append(_fg_rgb(_sample_grad3(stops, t)) + "█")
            elif i == full and rem > 0:
                out.append(_fg_rgb(_sample_grad3(stops, t)) + METER_SUB[rem])
            else:
                out.append(track_fg + "─")
        return "".join(out) + "\033[22m" + bg_s

    def braille_spark(self, values, cols=8, *, lo=0.0, hi=None, tone="cobalt", shade="panel", fill=True):
        w = max(2, int(cols))
        bg_s = self.bg[shade]
        src = [float(v) for v in (values or ()) if v is not None]
        if not src:
            return bg_s + self.xfg["track"] + ("⣀" * w) + bg_s
        samples = [src[min(len(src) - 1, (i * len(src)) // (w * 2))] for i in range(w * 2)]
        v_lo = min(samples) if lo is None else float(lo)
        v_hi = max(samples) if hi is None else float(hi)
        span = (v_hi - v_lo) if v_hi > v_lo else 1.0
        stops = self.ext.get("grad_" + tone, self.ext["grad_cobalt"])

        def _lv(val):
            n = max(0.0, min(1.0, (val - v_lo) / span))
            return -1 if n <= 0.02 else min(3, int(n * 3.999))

        out = [bg_s]
        for c in range(w):
            lv_l, lv_r = _lv(samples[c * 2]), _lv(samples[c * 2 + 1])
            mask = 0
            if lv_l >= 0:
                for r in (range(lv_l + 1) if fill else (lv_l,)):
                    mask |= SPARK_L[r]
            if lv_r >= 0:
                for r in (range(lv_r + 1) if fill else (lv_r,)):
                    mask |= SPARK_R[r]
            if mask == 0:
                out.append(self.xfg["track"] + "⣀")
            else:
                peak = max(0.0, (samples[c * 2] - v_lo) / span, (samples[c * 2 + 1] - v_lo) / span)
                out.append(_fg_rgb(_sample_grad3(stops, min(1.0, peak))) + chr(0x2800 + mask))
        return "".join(out) + bg_s

    def dual_braille(self, top_vals, bot_vals, cols=14, *, top_max=None, bot_max=None,
                     top_tone="cobalt", bot_tone="thermal", shade="panel"):
        """btop++-style 2-row mirrored Braille chart (upper grows up, lower mirrors down)."""
        w = max(4, int(cols))
        bg_s = self.bg[shade]
        tr_fg = self.xfg["track"]
        top_stops = self.ext.get("grad_" + top_tone, self.ext["grad_cobalt"])
        bot_stops = self.ext.get("grad_" + bot_tone, self.ext["grad_thermal"])

        def _resample(arr):
            src = [float(v) for v in (arr or ()) if v is not None] or [0.0]
            return [src[min(len(src) - 1, (i * len(src)) // (w * 2))] for i in range(w * 2)]

        s_top, s_bot = _resample(top_vals), _resample(bot_vals)
        hi_t = float(top_max) if (top_max is not None and top_max > 0) else max(1e-9, max(s_top))
        hi_b = float(bot_max) if (bot_max is not None and bot_max > 0) else max(1e-9, max(s_bot))
        row_t, row_b = [bg_s], [bg_s]
        for c in range(w):
            tl = max(0.0, min(1.0, s_top[c * 2] / hi_t))
            tr = max(0.0, min(1.0, s_top[c * 2 + 1] / hi_t))
            lv_tl = -1 if tl <= 0.02 else min(3, int(tl * 3.999))
            lv_tr = -1 if tr <= 0.02 else min(3, int(tr * 3.999))
            mt = 0
            for r in range(lv_tl + 1):
                mt |= SPARK_L[r]
            for r in range(lv_tr + 1):
                mt |= SPARK_R[r]
            if not mt:
                row_t.append(tr_fg + "⣀")
            else:
                row_t.append(_fg_rgb(_sample_grad3(top_stops, max(tl, tr))) + chr(0x2800 + mt))

            bl = max(0.0, min(1.0, s_bot[c * 2] / hi_b))
            br = max(0.0, min(1.0, s_bot[c * 2 + 1] / hi_b))
            lv_bl = -1 if bl <= 0.02 else min(3, int(bl * 3.999))
            lv_br = -1 if br <= 0.02 else min(3, int(br * 3.999))
            mb = 0
            for r in range(lv_bl + 1):
                mb |= SPARK_INV_L[r]
            for r in range(lv_br + 1):
                mb |= SPARK_INV_R[r]
            if not mb:
                row_b.append(tr_fg + "⠉")
            else:
                row_b.append(_fg_rgb(_sample_grad3(bot_stops, max(bl, br))) + chr(0x2800 + mb))
        return "".join(row_t) + bg_s, "".join(row_b) + bg_s

    def gpu_efficiency_gauge(self, tok_s, price_hr, max_eff, *, unit="$", width=6, shade="panel", is_local=False):
        """Price-performance efficiency meter (tok/s per $ or CU/h, or $0 Local badge)."""
        bg_s = self.bg[shade]
        if is_local:
            return self.pill("$0 Local", "good", fill="pill_good", back=shade, bold=True)
        try:
            tps, price = float(tok_s or 0), float(price_hr or 0)
        except (TypeError, ValueError):
            tps, price = 0.0, 0.0
        if tps <= 0 or price <= 0:
            return bg_s + self.xfg["track"] + ("─" * max(2, width)) + self.paint("  —", "dim")
        eff = tps / price
        pct = max(6.0, min(100.0, 100.0 * eff / max(1.0, float(max_eff or eff))))
        lbl = f"{round(eff):>3}" if eff >= 100 else f"{eff:4.1f}"
        return self.grad_meter(pct, width, tone="cobalt", shade=shade) + bg_s + " " + self.paint(lbl, "good", True) + self.paint(f"/{unit}", "dim")

    def grad_rule(self, active_cells, total_cells, *, shade="raised", marker=True):
        total = max(1, int(total_cells))
        lit = max(0, min(total, int(active_cells)))
        stops = self.ext["grad_cobalt"]
        bg_s = self.bg[shade]
        out = [bg_s]
        for i in range(lit):
            t = 1.0 if lit <= 1 else i / (lit - 1)
            ch = "◆" if (marker and i == lit - 1 and lit < total) else "━"
            out.append(_fg_rgb(_sample_grad3(stops, t)) + "\033[1m" + ch)
        if lit < total:
            out.append("\033[22m" + self.xfg["edge"] + ("─" * (total - lit)))
        return "".join(out) + "\033[22m" + bg_s

    def scroll_rail(self, start_row, count, total, top, visible):
        if self.inset < 2 or total <= visible or count <= 0:
            return
        total_half = count * 2
        thumb_half = max(2, min(total_half, int(round((visible / max(1, total)) * total_half))))
        max_top = max(1, total - visible)
        ratio = max(0.0, min(1.0, top / max_top))
        start_h = int(round(ratio * (total_half - thumb_half)))
        end_h = start_h + thumb_half
        t_fg, tr_fg = self.xfg["scroll_thumb"], self.xfg["scroll_track"]
        for r in range(count):
            idx = start_row + r
            if idx >= len(self.lines):
                break
            line = self.lines[idx]
            if not line.endswith(RESET) or len(line) < len(RESET) + 2:
                continue
            top_in = start_h <= r * 2 < end_h
            bot_in = start_h <= r * 2 + 1 < end_h
            glyph = "┃" if (top_in and bot_in) else "╹" if top_in else "╻" if bot_in else "│"
            color = (t_fg + "\033[1m") if (top_in or bot_in) else (tr_fg + "\033[22m")
            prefix = line[:-len(RESET)]
            if prefix.endswith("│"):
                self.lines[idx] = prefix[:-1] + color + glyph + RESET

    def row(self, body="", shade="panel", edge=None):
        # A final width guard protects the footer even on a resize during a frame.
        if cells(body) > self.room:
            body = self.paint(fit(ANSI.sub("", body), self.room))
        bg_s = self.bg[shade]
        if self.inset >= 2:
            if edge:
                left_rail = self.fg[edge] + "\033[1m┃\033[22m "
            else:
                left_rail = self.xfg["edge"] + "│ "
            right_rail = " " + self.xfg["edge"] + "│"
        else:
            left_rail = (self.paint("▌", edge, True) if edge else " ")
            right_rail = " "
        self.lines.append(bg_s + left_rail + body + bg_s + " " * (self.room - cells(body)) + right_rail + RESET)

    def pair(self, left, right="", shade="panel", edge=None):
        self.row(join(left, right, self.room, 2), shade, edge)

    def notice(self, text, tone="body", count=3):
        import textwrap
        for line in textwrap.wrap(clean(text), width=self.room, max_lines=max(1,count), placeholder="…"):
            self.row(self.paint(line, tone))

    def gap(self):
        self.row("", "base")

    def rule(self, shade="panel"):
        if self.inset >= 2:
            bg_s = self.bg[shade]
            efg = self.xfg["edge"]
            self.lines.append(bg_s + efg + "├" + ("─" * (self.room + 2)) + "┤" + RESET)
        else:
            self.row(self.xfg["edge"] + ("─" * self.room), shade)

    def badge(self, label, shade="focus", tone="blue", back="panel"):
        return self.bg[shade] + self.paint(f" {label} ", tone, True) + self.bg[back]

    def breadcrumb(self, text, shade="raised", leaf_tone="ink"):
        """Dim ancestors › bold active leaf breadcrumb path (zellij/yazi style)."""
        p = self.paint
        parts = [seg.strip() for seg in str(text or "").split("›") if seg.strip()]
        if len(parts) <= 1:
            return p(str(text or ""), leaf_tone, True)
        sep = self.bg[shade] + p(" › ", "dim")
        styled = [self.bg[shade] + p(seg, "dim") for seg in parts[:-1]]
        styled.append(self.bg[shade] + p(parts[-1], leaf_tone, True))
        return sep.join(styled)

    def heading(self, title, command):
        p = self.paint
        brand = p("◈ ", "teal", True) + p("TESolo", "ink", True)
        name = self.breadcrumb(title, "raised", "ink")
        badge = self.badge(command,back="raised")
        full = brand + p("   /   ", "dim") + name
        # Prefer the full dialog name and shortcut over a clipped brand line.
        options = (full, brand + p(" / ","dim") + name, name)
        left = next((v for v in options if cells(v)+cells(badge)+2<=self.room), None)
        if left is None:
            left = next((v for v in options if cells(v)<=self.room), name)
        self.pair(left, badge, "raised")
        self.rule("raised")

    def header(self, step, section="Instance Manager"):
        p = self.paint
        title = p("◈ ", "teal", True) + p("TESolo", "ink", True)
        if self.room >= 65:
            title += p("   /   ", "dim") + p(section, "body", True)
        tabs = []
        for i, name in enumerate(("GPU", "Setup", "Chat"), 1):
            prefix = ("✓ " if i < step else f"0{i} ") if self.room >= 44 else ""
            if i == step:
                tabs.append(self.badge(prefix + name, back="raised"))
            elif i < step:
                tabs.append(self.pill(prefix + name, "good", fill="pill_good", back="raised", bold=True))
            else:
                tabs.append(p(prefix + name, "dim"))
        nav = p("  ──  " if self.room >= 80 else "  " if self.room >= 44 else " ").join(tabs)
        if cells(title) + cells(nav) + 2 > self.room:
            title = p("◈ TESolo", "ink", True)
        if cells(title) + cells(nav) + 2 > self.room:
            nav = p(("GPU","Setup","Chat")[step-1], "blue", True)
        if cells(title) + cells(nav) + 2 > self.room:
            title = p("TESolo", "ink", True)
        self.pair(title, nav, "raised")
        if step == 2:
            self.links(("✓ GPU","ESC"))
        lit = self.room if step >= 3 else (self.room // 3) * step
        self.row(self.grad_rule(lit, self.room, shade="raised", marker=(step < 3)), "raised")

    def meter(self, value, length, tone="teal"):
        return self.grad_meter(value, length, tone=tone, shade="panel")

    def footer(self, label, shortcuts, *, blocked=False):
        focused = getattr(self,"focus","") in ("btn:launch","btn:select_gpu")
        row_shade = "focus" if focused else "raised"
        button = self.badge(label, "bad_bg" if blocked else "button",
                            "bad" if blocked else "button_ink", row_shade)
        hints = next((v for v in shortcuts if cells(v) + cells(button) + 2 <= self.room), "")
        self.pair(button, self.styled_shortcuts(hints, back=row_shade, base_tone="body"), row_shade, "bad" if blocked else ("blue" if focused else None))
        if label.strip().startswith(("Esc","Enter")) and not blocked:
            self.bind("ESC" if label.strip().startswith("Esc") else "ENTER",0,cells(button),anchor=focused)
        self.links(("Esc  Back","ESC"),("Esc  Quit","ESC"),("Esc  Cancel","ESC"),("Esc  Chat","ESC"),("Esc  Presets","ESC"),("Esc  GPUs","ESC"),("Esc Back","ESC"),("E  Fine-tune","e"),("E Edit","e"),("R  Refresh","r"),
                   ("W  Warm only","w"),("W  Warm","w"),("N  New window","n"),("?  Keys","?"),
                   ("?  Close help","?"),("R  Reset edits","r"),("R Reset","r"),("R Refresh","r"),
                   ("Ctrl+C  Cancel","CTRL_C"),("Ctrl+U  Clear","CTRL_U"),("O  Open sign-in","o"))

    def theme_label(self):
        name = "Light" if self.light else "Dark"
        return "Auto · " + name if self.mode == "auto" else name

    def bind(self, action, start=0, width=None, *, anchor=False):
        row = len(self.lines)-1
        end = self.room if width is None else min(self.room,start+width)
        self.hits.append((row,start,end,action))
        if anchor:
            self.anchor = row

    def links(self,*pairs):
        text = ANSI.sub("",self.lines[-1])
        for label,action in pairs:
            pos = text.find(label)
            if pos >= 0:
                self.bind(action,cells(text[:pos])-self.inset,cells(label))

    def frame(self, cols, rows):
        # Retain both actions and the focused row in short panes. Drop invisible click targets.
        indices = list(range(len(self.lines)))
        if len(indices)>rows and rows>=6:
            count = rows-4
            focus = self.anchor if self.anchor is not None else next(
                (i for i,r in enumerate(self.lines[2:-2],2) if self.bg["focus"] in r),2)
            start = max(2,min(len(indices)-2-count,focus-count//2))
            indices = indices[:2]+indices[start:start+count]+indices[-2:]
        if len(indices)>rows and 0<rows<6:
            focus=self.anchor if self.anchor is not None else 0
            start=max(0,min(len(indices)-rows,focus-rows//2))
            indices=indices[start:start+rows]
        indices = indices[:max(0,rows)]
        left = max(0,(cols-self.width)//2)
        top = max(0,(rows-len(indices))//2)
        positions = {original:top+i+1 for i,original in enumerate(indices)}
        offset = left+self.inset+1
        if self.nav is not None:
            self.nav["_size"] = (cols,rows)
            self.nav["_hits"] = [(positions[row],offset+a,min(cols+1,offset+b),key)
                                 for row,a,b,key in self.hits if row in positions and offset+a<=cols]
        self.lines = [self.lines[i] for i in indices]
        if cols < self.width:
            # A pane can pass briefly through 1–11 columns while splitting.
            self.lines = [self.bg["panel"] + self.paint(fit(ANSI.sub("",r),cols)) + RESET for r in self.lines]
        return "\033[2J\033[H" + "\n"*top + "\r\n".join(" "*left+r for r in self.lines)

class FramePainter:
    """Line-diff terminal writer: full clear only on first paint, resize, theme change, or force_full."""

    def __init__(self):
        self.prev_lines = []
        self.prev_size = None

    def reset(self):
        self.prev_lines = []
        self.prev_size = None

    def render_patch(self, frame, size=None, *, force_full=False):
        body = frame or ""
        if body.startswith("\033[2J\033[H"):
            body = body[len("\033[2J\033[H"):]
        raw_rows = body.replace("\r\n", "\n").split("\n")
        full = force_full or not self.prev_lines or (size is not None and size != self.prev_size)
        if full:
            self.prev_lines = raw_rows
            self.prev_size = size
            return "\033[?2026h\033[2J\033[H" + "\r\n".join(raw_rows) + "\033[?2026l"
        max_len = max(len(raw_rows), len(self.prev_lines))
        chunks = []
        for idx in range(max_len):
            new_row = raw_rows[idx] if idx < len(raw_rows) else ""
            old_row = self.prev_lines[idx] if idx < len(self.prev_lines) else None
            if new_row != old_row:
                chunks.append(f"\033[{idx + 1};1H{new_row}\033[0m\033[K")
        self.prev_lines = raw_rows
        self.prev_size = size
        if not chunks:
            return ""
        return "\033[?2026h" + "".join(chunks) + "\033[?2026l"

    def write(self, frame, size=None, *, force_full=False):
        patch = self.render_patch(frame, size=size, force_full=force_full)
        if not patch:
            return False
        print(patch, end="", flush=True)
        return True


def duration(n):
    return f"{n//60}m {n%60:02d}s" if n >= 60 else f"{n}s"

def window(items, current, count):
    start = max(0, min(len(items) - count, current - count // 2))
    return list(enumerate(items))[start:start+count]

class Menu(Surface):

    def __init__(self, cols, rows, mode, title, command):
        super().__init__(max(12, min(cols - 2, 104)), mode)
        self.cols, self.rows = cols, rows
        self.heading(title, command)

    def finish(self):
        return self.frame(self.cols, self.rows)

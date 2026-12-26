"""Shared TESolo terminal components. Only the standard library is needed before chat starts."""
import math
import os
import re
import tempfile
import time
import unicodedata
from pathlib import Path

MODES = ("light", "dark", "tokyo-night", "auto")
THEME_LABELS = {
    "light": "Light",
    "dark": "Dark",
    "tokyo-night": "Tokyo Night",
    "auto": "Auto",
}
_THEME_ALIASES = {
    "light": "light",
    "dark": "dark",
    "auto": "auto",
    "tokyo-night": "tokyo-night",
    "tokyo night": "tokyo-night",
    "tokyonight": "tokyo-night",
    "tokyo_night": "tokyo-night",
    "tokyo": "tokyo-night",
}
DARK = dict(base="#070709", panel="#0F0F14", raised="#14141A", focus="#1B2D4D",
            user_bg="#121C2E", chat_bg="#12141C",
            ink="#F5F6FA", body="#CDD4E2", dim="#9BA7BD", rule="#687A96",
            blue="#70ACFF", teal="#57DEC8", purple="#B7A0FF", pink="#FF82B8",
            good="#48E09E", warn="#FFC063", bad="#FF7287", bad_bg="#35151F",
            warn_bg="#302413", good_bg="#0B2924", button="#F4F4F8", button_ink="#0C0C0E")
LIGHT = dict(base="#F1F5F9", panel="#FFFFFF", raised="#E6EDF7", focus="#DBEAFE",
             user_bg="#E4EFFD", chat_bg="#EEF3FA",
             ink="#0F172A", body="#27364C", dim="#465A73", rule="#6D809C",
             blue="#1854BB", teal="#006D68", purple="#6540B1", pink="#A42261",
             good="#106540", warn="#924609", bad="#B41F3F", bad_bg="#FFE4EA",
             warn_bg="#FFF1D4", good_bg="#D9F6EB", button="#183452", button_ink="#FFFFFF")
TOKYO_NIGHT = dict(base="#1A1B26", panel="#1F2233", raised="#24283B", focus="#292E42",
                   user_bg="#222B44", chat_bg="#1E2130",
                   ink="#C0CAF5", body="#A9B1D6", dim="#9AA5CE", rule="#787C99",
                   blue="#7AA2F7", teal="#73DACA", purple="#BB9AF7", pink="#BB9AF7",
                   good="#9ECE6A", warn="#E0AF68", bad="#F7768E", bad_bg="#3B2229",
                   warn_bg="#352B19", good_bg="#1C2D26", button="#7AA2F7", button_ink="#1A1B26")
PALETTES = {"light": LIGHT, "dark": DARK, "tokyo-night": TOKYO_NIGHT}
# TEHarness's light canvas. Its dark canvas already equals DARK["base"], so only light needs this.
HOST_LIGHT_BASE = "#F8F9FB"
ANSI = re.compile(r"\x1b\[[0-9;]*m")
RESET = "\x1b[0m"

# Extended 3-theme tokens (kept separate from DARK/LIGHT/TOKYO_NIGHT so palette key-sets stay invariant).
THEME_EXT = {
    "dark": dict(
        grad_cobalt=((78, 148, 255), (64, 214, 184), (112, 240, 198)),
        grad_thermal=((78, 148, 255), (248, 182, 68), (255, 96, 124)),
        grad_wake=((68, 134, 245), (72, 224, 158), (156, 246, 208)),
        grad_heat=((20, 24, 40), (44, 82, 200), (38, 184, 168), (245, 180, 40), (244, 72, 106)),
        grad_diverging=((244, 72, 106), (218, 132, 68), (30, 34, 48), (64, 154, 232), (72, 224, 158)),
        match_fg="#8AC4FF", match_bg="#18325C",
        keycap_fg="#E6ECF8", keycap_bg="#1E2333",
        track_fg="#3C4660",
        code_bg="#10121A", code_hdr_bg="#171A26", code_border="#3E4C6B",
        quote_bg="#131926", think_bg="#151422", tool_bg="#141820",
        scroll_track="#353D54", scroll_thumb="#70ACFF",
        diff_add_bg="#0D261C", diff_add_emph="#174D36",
        diff_del_bg="#31131C", diff_del_emph="#612031",
        syn_type="#6ED6E8", syn_attr="#FFA662", syn_key="#72B2FF", syn_var="#64D2FF",
        tbl_head_bg="#1A1E2E", tbl_even_bg="#12141C", tbl_zebra_bg="#161A26", tbl_border="#495778",
        chips=dict(
            MODEL=("#70ACFF", "#142442"),
            TOOLS=("#48E09E", "#0D2B22"),
            LENS=("#B7A0FF", "#23193D"),
            GPU=("#57DEC8", "#0E2B2B"),
            AUTO=("#FFC063", "#302310"),
            CHAT=("#FF82B8", "#321629"),
            WORK=("#70ACFF", "#162438"),
            SYS=("#CDD4E2", "#1D2230"),
        ),
    ),
    "light": dict(
        grad_cobalt=((24, 84, 187), (0, 128, 118), (16, 118, 72)),
        grad_thermal=((24, 84, 187), (186, 98, 12), (184, 28, 62)),
        grad_wake=((28, 92, 198), (16, 134, 86), (12, 106, 70)),
        grad_heat=((240, 244, 250), (147, 197, 253), (37, 99, 235), (217, 119, 6), (190, 18, 60)),
        grad_diverging=((190, 18, 60), (217, 119, 6), (226, 232, 240), (37, 99, 235), (16, 128, 82)),
        match_fg="#0E44A8", match_bg="#CFE3FF",
        keycap_fg="#1E293B", keycap_bg="#DCE5F2",
        track_fg="#B8C5D8",
        code_bg="#F3F6FB", code_hdr_bg="#E6EDF7", code_border="#94A6C2",
        quote_bg="#EDF3FC", think_bg="#F3EFFB", tool_bg="#F4F6FA",
        scroll_track="#C4D0E0", scroll_thumb="#1854BB",
        diff_add_bg="#E2F7EC", diff_add_emph="#B2ECCE",
        diff_del_bg="#FFE4EA", diff_del_emph="#FBC0CE",
        syn_type="#0B6E7D", syn_attr="#AD4608", syn_key="#1854BB", syn_var="#0E6299",
        tbl_head_bg="#E2EAF6", tbl_even_bg="#FFFFFF", tbl_zebra_bg="#F2F6FC", tbl_border="#94A6C2",
        chips=dict(
            MODEL=("#1854BB", "#DBEAFE"),
            TOOLS=("#106540", "#D9F6EB"),
            LENS=("#6540B1", "#EDE6FA"),
            GPU=("#006D68", "#D7F3F1"),
            AUTO=("#924609", "#FFF1D4"),
            CHAT=("#A42261", "#FCE2EE"),
            WORK=("#1854BB", "#E2EEFF"),
            SYS=("#27364C", "#E2E8F0"),
        ),
    ),
    "tokyo-night": dict(
        grad_cobalt=((122, 162, 247), (115, 218, 202), (158, 206, 106)),
        grad_thermal=((122, 162, 247), (224, 175, 104), (247, 118, 142)),
        grad_wake=((122, 162, 247), (115, 218, 202), (158, 206, 106)),
        grad_heat=((26, 27, 38), (61, 89, 161), (115, 218, 202), (224, 175, 104), (247, 118, 142)),
        grad_diverging=((247, 118, 142), (224, 175, 104), (41, 46, 66), (122, 162, 247), (158, 206, 106)),
        match_fg="#9ECE6A", match_bg="#2B3654",
        keycap_fg="#C0CAF5", keycap_bg="#2B314A",
        track_fg="#4E5678",
        code_bg="#161722", code_hdr_bg="#24283B", code_border="#565F89",
        quote_bg="#202438", think_bg="#232036", tool_bg="#1E2233",
        scroll_track="#414868", scroll_thumb="#7AA2F7",
        diff_add_bg="#1C2D26", diff_add_emph="#284B3B",
        diff_del_bg="#3B2229", diff_del_emph="#632B3B",
        syn_type="#7DCFFF", syn_attr="#FF9E64", syn_key="#7AA2F7", syn_var="#2AC3DE",
        tbl_head_bg="#24283B", tbl_even_bg="#1E2130", tbl_zebra_bg="#23273A", tbl_border="#565F89",
        chips=dict(
            MODEL=("#7AA2F7", "#243052"),
            TOOLS=("#9ECE6A", "#1C2D26"),
            LENS=("#BB9AF7", "#2B2246"),
            GPU=("#73DACA", "#1A3236"),
            AUTO=("#E0AF68", "#352B19"),
            CHAT=("#F7768E", "#3B2229"),
            WORK=("#7AA2F7", "#222B44"),
            SYS=("#C0CAF5", "#292E42"),
        ),
    ),
}

# Language identity colors (WCAG AA contrast-checked against dark/light/tokyo-night code headers).
CODE_LANG_META = {
    "py":   ("PY",   (112, 172, 255), (24, 84, 187)),
    "python": ("PY", (112, 172, 255), (24, 84, 187)),
    "ts":   ("TS",   (112, 172, 255), (24, 84, 187)),
    "tsx":  ("TSX",  (112, 172, 255), (24, 84, 187)),
    "js":   ("JS",   (255, 192, 99),  (146, 70, 9)),
    "mjs":  ("MJS",  (255, 192, 99),  (146, 70, 9)),
    "jsx":  ("JSX",  (87, 222, 200),  (0, 109, 104)),
    "rs":   ("RS",   (255, 152, 96),  (164, 58, 16)),
    "rust": ("RS",   (255, 152, 96),  (164, 58, 16)),
    "go":   ("GO",   (87, 222, 200),  (0, 109, 104)),
    "sh":   ("SH",   (72, 224, 158),  (16, 101, 64)),
    "bash": ("BASH", (72, 224, 158),  (16, 101, 64)),
    "zsh":  ("ZSH",  (72, 224, 158),  (16, 101, 64)),
    "json": ("JSON", (183, 160, 255), (101, 64, 177)),
    "yaml": ("YAML", (255, 130, 184), (164, 34, 97)),
    "yml":  ("YAML", (255, 130, 184), (164, 34, 97)),
    "toml": ("TOML", (183, 160, 255), (101, 64, 177)),
    "css":  ("CSS",  (112, 172, 255), (24, 84, 187)),
    "html": ("HTML", (255, 144, 102), (164, 54, 24)),
    "sql":  ("SQL",  (255, 114, 135), (180, 31, 63)),
    "diff": ("DIFF", (72, 224, 158),  (16, 101, 64)),
    "md":   ("MD",   (155, 167, 189), (70, 90, 115)),
    "c":    ("C",    (112, 172, 255), (24, 84, 187)),
    "cpp":  ("C++",  (183, 160, 255), (101, 64, 177)),
}

SUB_BLOCKS = (" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█")
SPARK_L = (0x40, 0x04, 0x02, 0x01)
SPARK_R = (0x80, 0x20, 0x10, 0x08)
SPARK_INV_L = (0x01, 0x02, 0x04, 0x40)
SPARK_INV_R = (0x08, 0x10, 0x20, 0x80)

LANG_KEYWORDS = {
    "js": frozenset((
        "const", "let", "var", "function", "async", "await", "return", "if", "else", "for",
        "while", "of", "in", "export", "import", "from", "default", "class", "extends",
        "implements", "new", "try", "catch", "finally", "throw", "switch", "case", "break",
        "continue", "true", "false", "null", "undefined", "typeof", "void", "type",
        "interface", "readonly", "keyof", "as", "satisfies", "declare", "enum", "namespace",
        "this", "super", "static",
    )),
    "py": frozenset((
        "def", "async", "await", "class", "return", "if", "elif", "else", "for", "while",
        "in", "not", "and", "or", "is", "import", "from", "as", "with", "try", "except",
        "finally", "raise", "yield", "lambda", "pass", "break", "continue", "global",
        "nonlocal", "del", "assert", "match", "case", "True", "False", "None",
    )),
    "rs": frozenset((
        "fn", "let", "mut", "pub", "const", "static", "struct", "enum", "trait", "impl",
        "for", "in", "while", "loop", "if", "else", "match", "return", "use", "mod",
        "crate", "super", "self", "Self", "where", "async", "await", "move", "ref",
        "type", "unsafe", "extern", "dyn", "as", "break", "continue", "true", "false",
    )),
    "go": frozenset((
        "func", "var", "const", "type", "struct", "interface", "map", "chan", "package",
        "import", "return", "if", "else", "for", "range", "switch", "case", "default",
        "select", "go", "defer", "fallthrough", "break", "continue", "true", "false", "nil",
    )),
    "sh": frozenset((
        "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until",
        "case", "esac", "function", "local", "export", "readonly", "return", "exit",
        "echo", "printf", "set", "unset", "shift", "source", "true", "false",
    )),
    "sql": frozenset((
        "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON",
        "GROUP", "BY", "ORDER", "HAVING", "LIMIT", "OFFSET", "INSERT", "INTO", "VALUES",
        "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "INDEX", "ALTER", "DROP", "AS",
        "AND", "OR", "NOT", "IN", "IS", "NULL", "DISTINCT", "COUNT", "SUM", "AVG", "MIN",
        "MAX", "CASE", "WHEN", "THEN", "ELSE", "END", "UNION", "ALL", "WITH",
    )),
    "yaml": frozenset(("true", "false", "null", "yes", "no", "on", "off")),
    "json": frozenset(("true", "false", "null")),
    "css": frozenset(("important", "from", "to", "and", "not", "only", "screen")),
}
_LANG_GENERIC_KW = frozenset().union(*(v for k, v in LANG_KEYWORDS.items() if k in ("py", "js", "rs", "go")))
LANG_TYPES = frozenset((
    "Promise", "Array", "Map", "Set", "WeakMap", "Date", "RegExp", "Error", "Buffer",
    "Uint8Array", "Uint16Array", "Record", "Partial", "Pick", "Omit", "Readonly",
    "Number", "String", "Boolean", "Object", "Symbol", "BigInt",
    "int", "float", "str", "bool", "bytes", "list", "dict", "tuple", "set",
    "Any", "Optional", "Union", "Callable", "Path", "Sequence",
    "Result", "Option", "Vec", "Box", "Arc", "Rc", "HashMap", "HashSet", "Cow", "Pin", "Future",
    "u8", "u16", "u32", "u64", "u128", "usize", "i8", "i16", "i32", "i64", "i128", "isize", "f32", "f64", "char",
    "error", "string", "byte", "rune", "any", "context", "Context", "WaitGroup", "Mutex",
))
_LANG_ALIASES = {
    "js": "js", "mjs": "js", "cjs": "js", "jsx": "js", "ts": "js", "tsx": "js",
    "javascript": "js", "typescript": "js",
    "py": "py", "python": "py",
    "rs": "rs", "rust": "rs",
    "go": "go", "golang": "go",
    "sh": "sh", "bash": "sh", "zsh": "sh", "shell": "sh",
    "sql": "sql",
    "yaml": "yaml", "yml": "yaml", "toml": "yaml",
    "json": "json", "jsonc": "json",
    "css": "css", "scss": "css",
    "diff": "diff", "patch": "diff",
}


def theme_ext(theme="dark"):
    return THEME_EXT.get(theme, THEME_EXT["dark"])


def hex_rgb(value):
    raw = str(value).lstrip("#")
    return (int(raw[0:2], 16), int(raw[2:4], 16), int(raw[4:6], 16))


def rgb_fg(r, g, b):
    return f"\033[38;2;{int(r)};{int(g)};{int(b)}m"


def rgb_bg(r, g, b):
    return f"\033[48;2;{int(r)};{int(g)};{int(b)}m"


def lerp_rgb(a, b, t):
    k = max(0.0, min(1.0, float(t)))
    return (
        round(a[0] + (b[0] - a[0]) * k),
        round(a[1] + (b[1] - a[1]) * k),
        round(a[2] + (b[2] - a[2]) * k),
    )


def sample_ramp(stops, t):
    if not stops:
        return (128, 128, 128)
    if len(stops) == 1:
        return stops[0]
    k = max(0.0, min(1.0, float(t))) * (len(stops) - 1)
    idx = min(len(stops) - 2, int(k))
    return lerp_rgb(stops[idx], stops[idx + 1], k - idx)


def lang_meta(lang, theme="dark"):
    key = str(lang or "").strip().lower()
    entry = CODE_LANG_META.get(key)
    if entry:
        label, dark_rgb, light_rgb = entry
        return label, (light_rgb if theme == "light" else dark_rgb)
    fallback = hex_rgb(PALETTES.get(theme, DARK)["teal"])
    return (key.upper()[:8] or "CODE"), fallback


def grad_bar_cells(ratio, width, theme="dark", tone="cobalt", tick=None):
    """Return (plain_text, spans) for an 8-step fractional gradient meter with recessed track."""
    w = max(1, int(width))
    ext = theme_ext(theme)
    stops = ext.get("grad_" + tone, ext["grad_cobalt"])
    track_rgb = hex_rgb(ext["track_fg"])
    tick_rgb = hex_rgb(PALETTES.get(theme, DARK)["warn"])
    clamped = max(0.0, min(1.0, float(ratio or 0.0)))
    units = round(clamped * w * 8)
    full, rem = divmod(units, 8)
    tick_idx = -1
    if tick is not None and 0.0 < float(tick) < 1.0:
        tick_idx = max(0, min(w - 1, round(float(tick) * (w - 1))))
    chars = []
    spans = []
    for i in range(w):
        if i == tick_idx:
            chars.append("┃")
            spans.append((i, i + 1, ("fg", tick_rgb, True)))
        elif i < full:
            chars.append("█")
            rgb = sample_ramp(stops, 1.0 if w <= 1 else i / (w - 1))
            spans.append((i, i + 1, ("fg", rgb, False)))
        elif i == full and rem > 0:
            chars.append(SUB_BLOCKS[rem])
            rgb = sample_ramp(stops, 1.0 if w <= 1 else i / (w - 1))
            spans.append((i, i + 1, ("fg", rgb, False)))
        else:
            chars.append("─")
            spans.append((i, i + 1, ("fg", track_rgb, False)))
    return "".join(chars), tuple(spans)


def grad_bar_ansi(ratio, width, theme="dark", tone="cobalt", tick=None):
    """Render an 8-step fractional 24-bit gradient meter preserving the active background."""
    plain, spans = grad_bar_cells(ratio, width, theme=theme, tone=tone, tick=tick)
    out = []
    for ch, (_, _, spec) in zip(plain, spans):
        _, rgb, bold = spec
        out.append(("\033[1m" if bold else "\033[22m") + rgb_fg(*rgb) + ch)
    return "".join(out) + "\033[22m"


def braille_sparkline_cells(values, cols=12, theme="dark", tone="cobalt", min_v=0.0, max_v=None, fill=True):
    """Render 2*cols data points into cols Unicode Braille cells with 24-bit gradient spans."""
    w = max(1, int(cols))
    ext = theme_ext(theme)
    stops = ext.get("grad_" + tone, ext["grad_cobalt"])
    track_rgb = hex_rgb(ext["track_fg"])
    src = [float(v) for v in (values or ()) if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)]
    if not src:
        return "⣀" * w, ((0, w, ("fg", track_rgb, False)),)
    samples = [src[min(len(src) - 1, (i * len(src)) // (w * 2))] for i in range(w * 2)]
    lo = float(min_v) if min_v is not None else min(samples)
    hi = float(max_v) if max_v is not None else max(samples)
    span = (hi - lo) if hi > lo else 1.0

    def level(v):
        n = max(0.0, min(1.0, (v - lo) / span))
        return -1 if n <= 0.02 else min(3, int(n * 3.999))

    chars = []
    spans = []
    for c in range(w):
        l_val, r_val = samples[c * 2], samples[c * 2 + 1]
        lv_l, lv_r = level(l_val), level(r_val)
        mask = 0
        if lv_l >= 0:
            if fill:
                for r in range(lv_l + 1):
                    mask |= SPARK_L[r]
            else:
                mask |= SPARK_L[lv_l]
        if lv_r >= 0:
            if fill:
                for r in range(lv_r + 1):
                    mask |= SPARK_R[r]
            else:
                mask |= SPARK_R[lv_r]
        if mask == 0:
            chars.append("⣀")
            spans.append((c, c + 1, ("fg", track_rgb, False)))
        else:
            chars.append(chr(0x2800 + mask))
            peak = max(0.0, min(1.0, (max(l_val, r_val) - lo) / span))
            rgb = sample_ramp(stops, peak)
            spans.append((c, c + 1, ("fg", rgb, False)))
    return "".join(chars), tuple(spans)


def braille_sparkline_ansi(values, cols=12, theme="dark", tone="cobalt", min_v=0.0, max_v=None, fill=True):
    plain, spans = braille_sparkline_cells(values, cols=cols, theme=theme, tone=tone, min_v=min_v, max_v=max_v, fill=fill)
    out = []
    for start, end, spec in spans:
        _, rgb, _ = spec
        out.append(rgb_fg(*rgb) + plain[start:end])
    return "".join(out)


def heatmap_rgb(value, theme="dark", signed=False):
    """Map normalized activation in [0,1] (or [-1,1] when signed) to 24-bit perceptual RGB."""
    ext = theme_ext(theme)
    if value is None or (isinstance(value, float) and not math.isfinite(value)):
        return hex_rgb(PALETTES.get(theme, DARK)["panel"])
    if signed:
        t = (max(-1.0, min(1.0, float(value))) + 1.0) * 0.5
        return sample_ramp(ext["grad_diverging"], t)
    t = max(0.0, min(1.0, float(value)))
    return sample_ramp(ext["grad_heat"], t)


def halfblock_heatmap_cells(matrix, theme="dark", signed=False, cell_repeat=1, focus_cell=None):
    """Pack pairs of layer rows into dual-row half-block '▀' cells (fg=top, bg=bottom).

    Returns list of (plain_str, spans) with half as many rows as len(matrix).
    """
    if not matrix:
        return []
    rep = max(1, int(cell_repeat))
    n_rows = len(matrix)
    n_cols = max((len(r) for r in matrix), default=0)
    if not n_cols:
        return []
    pad_rgb = hex_rgb(PALETTES.get(theme, DARK)["panel"])
    focus_rgb = hex_rgb(PALETTES.get(theme, DARK)["ink"])
    out = []
    for r in range(0, n_rows, 2):
        top_row = matrix[r]
        bot_row = matrix[r + 1] if r + 1 < n_rows else None
        chars = []
        spans = []
        pos = 0
        for c in range(n_cols):
            tv = top_row[c] if c < len(top_row) else None
            bv = bot_row[c] if (bot_row is not None and c < len(bot_row)) else None
            trgb = heatmap_rgb(tv, theme=theme, signed=signed)
            brgb = heatmap_rgb(bv, theme=theme, signed=signed) if bot_row is not None else pad_rgb
            is_focus = focus_cell is not None and focus_cell[1] == c and focus_cell[0] in (r, r + 1)
            glyph = "▀" * rep
            if is_focus and rep >= 2:
                # Subtle crosshair center dot on focused (layer, token) without changing cell width.
                if focus_cell[0] == r:
                    chars.append("◈" + "▀" * (rep - 1))
                    spans.append((pos, pos + 1, ("fgbg", focus_rgb, trgb, True)))
                    spans.append((pos + 1, pos + rep, ("fgbg", trgb, brgb, False)))
                else:
                    chars.append("◈" + "▀" * (rep - 1))
                    spans.append((pos, pos + 1, ("fgbg", focus_rgb, brgb, True)))
                    spans.append((pos + 1, pos + rep, ("fgbg", trgb, brgb, False)))
            else:
                chars.append(glyph)
                spans.append((pos, pos + rep, ("fgbg", trgb, brgb, False)))
            pos += rep
        out.append(("".join(chars), tuple(spans)))
    return out


def heatmap_legend_cells(theme="dark", signed=False, steps=7):
    """Build a crisp compact color-scale legend ('−1.0 ▄▄▄▄▄▄▄ +1.0' or '0.0 ▄▄▄▄▄▄▄ 1.0')."""
    n = max(3, int(steps))
    left = "−1.0 " if signed else "0.0 "
    right = " +1.0" if signed else " 1.0"
    plain = left + ("▄" * n) + right
    spans = []
    start = len(left)
    for i in range(n):
        v = (-1.0 + 2.0 * i / (n - 1)) if signed else (i / (n - 1))
        spans.append((start + i, start + i + 1, ("fg", heatmap_rgb(v, theme=theme, signed=signed), False)))
    return plain, tuple(spans)


def highlight_match_spans(text, query, *, allow_subseq=False):
    """Return merged (start, end) character index spans matching query tokens.

    Defaults to exact contiguous token substring matching so filtered menus never
    light up scattered false-positive letters; pass allow_subseq=True for fuzzy fallback.
    """
    raw = str(text or "")
    q = str(query or "").strip().lower()
    if not raw or not q:
        return ()
    lower = raw.lower()
    marked = [False] * len(raw)
    for tok in q.split():
        if not tok:
            continue
        pos = 0
        found = False
        while True:
            idx = lower.find(tok, pos)
            if idx < 0:
                break
            for k in range(idx, idx + len(tok)):
                marked[k] = True
            pos = idx + len(tok)
            found = True
        if not found and allow_subseq:
            ti = 0
            for i, ch in enumerate(lower):
                if ti < len(tok) and ch == tok[ti]:
                    marked[i] = True
                    ti += 1
    ranges = []
    i = 0
    while i < len(marked):
        if marked[i]:
            j = i + 1
            while j < len(marked) and marked[j]:
                j += 1
            ranges.append((i, j))
            i = j
        else:
            i += 1
    return tuple(ranges)


def scrollbar_marks(track_rows, total_items, scroll_top, visible_items):
    """Compute half-cell proportional scrollbar glyphs ('┃','╹','╻','│') and thumb flags."""
    h = max(1, int(track_rows))
    if total_items <= visible_items or total_items <= 0:
        return None
    total_half = h * 2
    thumb_half = max(2, min(total_half, round((visible_items / total_items) * total_half)))
    max_top = max(1, total_items - visible_items)
    ratio = max(0.0, min(1.0, scroll_top / max_top))
    start_half = round(ratio * (total_half - thumb_half))
    end_half = start_half + thumb_half
    out = []
    for r in range(h):
        top_in = start_half <= r * 2 < end_half
        bot_in = start_half <= r * 2 + 1 < end_half
        if top_in and bot_in:
            out.append(("┃", True))
        elif top_in:
            out.append(("╹", True))
        elif bot_in:
            out.append(("╻", True))
        else:
            out.append(("│", False))
    return out


def shimmer_spans(text, offset, phase_s, theme="dark", tone="blue"):
    """Pure deterministic cosine shimmer across active streaming labels (zero timers)."""
    raw = str(text or "")
    if not raw:
        return ()
    pal = PALETTES.get(theme, DARK)
    base_rgb = hex_rgb(pal.get(tone, pal["blue"]))
    peak_rgb = hex_rgb(pal["ink"] if theme != "light" else pal["teal"])
    spans = []
    n = max(1, len(raw))
    sweep = (float(phase_s) * 2.4) % (n + 6) - 3.0
    for i, ch in enumerate(raw):
        if ch.isspace():
            continue
        dist = abs(i - sweep)
        glow = max(0.0, math.cos(min(math.pi * 0.5, dist * 0.55))) ** 2
        if glow > 0.08:
            spans.append((offset + i, offset + i + 1, ("fg", lerp_rgb(base_rgb, peak_rgb, glow * 0.72), glow > 0.45)))
    return tuple(spans)


def dual_braille_chart_spans(
    top_vals,
    bot_vals,
    cols=16,
    offset=0,
    top_tone="cobalt",
    bot_tone="thermal",
    top_max=None,
    bot_max=None,
):
    """Render two correlated series as 2 rows of theme-adaptive Braille cells (upper grows up, lower mirrored down)."""
    w = max(4, int(cols))

    def resample(arr):
        src = [
            float(v)
            for v in (arr or ())
            if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
        ]
        if not src:
            src = [0.0]
        return [src[min(len(src) - 1, (i * len(src)) // (w * 2))] for i in range(w * 2)]

    s_top = resample(top_vals)
    s_bot = resample(bot_vals)
    hi_top = float(top_max) if (top_max is not None and float(top_max) > 0) else max([1e-9, *s_top])
    hi_bot = float(bot_max) if (bot_max is not None and float(bot_max) > 0) else max([1e-9, *s_bot])

    top_chars, top_spans = [], []
    bot_chars, bot_spans = [], []
    for c in range(w):
        tl = max(0.0, min(1.0, s_top[c * 2] / hi_top))
        tr = max(0.0, min(1.0, s_top[c * 2 + 1] / hi_top))
        lv_tl = -1 if tl <= 0.02 else min(3, int(tl * 3.999))
        lv_tr = -1 if tr <= 0.02 else min(3, int(tr * 3.999))
        mt = 0
        for r in range(lv_tl + 1):
            mt |= SPARK_L[r]
        for r in range(lv_tr + 1):
            mt |= SPARK_R[r]
        if mt == 0:
            top_chars.append("⣀")
            top_spans.append((offset + c, offset + c + 1, "track"))
        else:
            top_chars.append(chr(0x2800 + mt))
            top_spans.append((offset + c, offset + c + 1, ("grad", max(tl, tr), top_tone)))

        bl = max(0.0, min(1.0, s_bot[c * 2] / hi_bot))
        br = max(0.0, min(1.0, s_bot[c * 2 + 1] / hi_bot))
        lv_bl = -1 if bl <= 0.02 else min(3, int(bl * 3.999))
        lv_br = -1 if br <= 0.02 else min(3, int(br * 3.999))
        mb = 0
        for r in range(lv_bl + 1):
            mb |= SPARK_INV_L[r]
        for r in range(lv_br + 1):
            mb |= SPARK_INV_R[r]
        if mb == 0:
            bot_chars.append("⠉")
            bot_spans.append((offset + c, offset + c + 1, "track"))
        else:
            bot_chars.append(chr(0x2800 + mb))
            bot_spans.append((offset + c, offset + c + 1, ("grad", max(bl, br), bot_tone)))
    return (("".join(top_chars), tuple(top_spans)), ("".join(bot_chars), tuple(bot_spans)))


def dual_braille_chart_cells(
    top_vals,
    bot_vals,
    cols=16,
    theme="dark",
    top_tone="cobalt",
    bot_tone="thermal",
    top_max=None,
    bot_max=None,
):
    """Render two correlated series into 2 (plain, rgb_spans) Braille chart rows for a concrete theme."""
    ext = theme_ext(theme)
    track_rgb = hex_rgb(ext["track_fg"])
    rows = dual_braille_chart_spans(
        top_vals, bot_vals, cols=cols, offset=0,
        top_tone=top_tone, bot_tone=bot_tone, top_max=top_max, bot_max=bot_max,
    )
    resolved = []
    for plain, spans in rows:
        out = []
        for a, b, spec in spans:
            if spec == "track":
                out.append((a, b, ("fg", track_rgb, False)))
            else:
                _, ratio, tone = spec
                stops = ext.get("grad_" + tone, ext["grad_cobalt"])
                out.append((a, b, ("fg", sample_ramp(stops, ratio), False)))
        resolved.append((plain, tuple(out)))
    return tuple(resolved)


def highlight_code_spans(line, offset=0, lang=""):
    """Single-pass O(N) 10-language syntax highlighter returning contiguous non-overlapping spans."""
    raw = str(line or "")
    n = len(raw)
    if not n:
        return []
    norm = _LANG_ALIASES.get(str(lang or "").strip().lower(), "")
    if norm == "diff":
        if raw.startswith("@@"):
            return [(offset, offset + n, "code_diff_hunk")]
        if raw.startswith(("+++", "---", "diff --git", "index ")):
            return [(offset, offset + n, "code_diff_hdr")]
        if raw.startswith("+"):
            return [(offset, offset + n, "diff_add")]
        if raw.startswith("-"):
            return [(offset, offset + n, "diff_del")]
        return [(offset, offset + n, "code_bg")]

    kw_set = LANG_KEYWORDS.get(norm, _LANG_GENERIC_KW)
    tokens = []
    i = 0
    at_start = True
    while i < n:
        ch = raw[i]
        if ch.isspace():
            i += 1
            continue
        # Line & block comments
        if ch == "#" and norm in ("py", "sh", "yaml", ""):
            if norm != "sh" or i == 0 or raw[i - 1].isspace():
                tokens.append((i, n, "code_cmt"))
                break
        if ch == "/" and i + 1 < n and raw[i + 1] == "/" and norm in ("js", "rs", "go", "css", "json", ""):
            tokens.append((i, n, "code_cmt"))
            break
        if ch == "-" and i + 1 < n and raw[i + 1] == "-" and norm == "sql":
            tokens.append((i, n, "code_cmt"))
            break
        if ch == "/" and i + 1 < n and raw[i + 1] == "*" and norm in ("js", "rs", "go", "css", "sql", ""):
            end_c = raw.find("*/", i + 2)
            j = (end_c + 2) if end_c >= 0 else n
            tokens.append((i, j, "code_cmt"))
            i = j
            at_start = False
            continue
        # Rust attributes #[...] / #![...]
        if norm == "rs" and ch == "#" and (raw.startswith("#[", i) or raw.startswith("#![", i)):
            end_b = raw.find("]", i + 2)
            j = (end_b + 1) if end_b >= 0 else n
            tokens.append((i, j, "code_attr"))
            i = j
            at_start = False
            continue
        # TOML [section] headers
        if norm == "yaml" and at_start and ch == "[":
            end_b = raw.find("]", i + 1)
            if end_b > i:
                j = end_b + 1
                if j < n and raw[j] == "]":
                    j += 1
                tokens.append((i, j, "code_kw"))
                i = j
                at_start = False
                continue
        # YAML / TOML leading keys (`key:` or `key =`)
        if norm == "yaml" and at_start and (ch.isalpha() or ch in "_-"):
            km = re.match(r"[A-Za-z0-9_.-]+(?=\s*(?::(?:\s|$)|=))", raw[i:])
            if km:
                j = i + km.end()
                tokens.append((i, j, "code_key"))
                i = j
                at_start = False
                continue
        # CSS custom properties (--var-name) and hex colors (#RGB / #RRGGBB)
        if norm == "css" and ch == "-" and i + 1 < n and raw[i + 1] == "-":
            vm = re.match(r"--[A-Za-z0-9_-]+", raw[i:])
            if vm:
                j = i + vm.end()
                tokens.append((i, j, "code_type"))
                i = j
                at_start = False
                continue
        if norm == "css" and ch == "#":
            hm = re.match(r"#[0-9a-fA-F]{3,8}\b", raw[i:])
            if hm:
                j = i + hm.end()
                tokens.append((i, j, "code_num"))
                i = j
                at_start = False
                continue
        # Decorators / attributes / CSS @rules
        if ch == "@" and norm in ("py", "js", "css", "") and i + 1 < n and (raw[i + 1].isalpha() or raw[i + 1] in "_-"):
            am = re.match(r"@[A-Za-z0-9_.-]+", raw[i:])
            if am:
                j = i + am.end()
                tokens.append((i, j, "code_attr"))
                i = j
                at_start = False
                continue
        # Shell variables ($VAR / ${VAR}) and CLI flags (--flag / -f)
        if norm == "sh" and ch == "$":
            if i + 1 < n and raw[i + 1] == "{":
                end_v = raw.find("}", i + 2)
                j = (end_v + 1) if end_v >= 0 else n
                tokens.append((i, j, "code_var"))
                i = j
                at_start = False
                continue
            sm = re.match(r"\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9?@*#!-])", raw[i:])
            if sm:
                j = i + sm.end()
                tokens.append((i, j, "code_var"))
                i = j
                at_start = False
                continue
        if norm == "sh" and ch == "-" and (i == 0 or raw[i - 1].isspace()) and i + 1 < n and (raw[i + 1].isalpha() or raw[i + 1] == "-"):
            fm = re.match(r"--?[A-Za-z0-9][A-Za-z0-9_-]*", raw[i:])
            if fm:
                j = i + fm.end()
                tokens.append((i, j, "code_type"))
                i = j
                at_start = False
                continue
        # Rust lifetimes ('a, 'static, '_) before string scan
        if norm == "rs" and ch == "'" and i + 1 < n and (raw[i + 1].isalpha() or raw[i + 1] == "_"):
            if not (i + 2 < n and raw[i + 2] == "'"):
                lm = re.match(r"'[A-Za-z_][A-Za-z0-9_]*", raw[i:])
                if lm:
                    j = i + lm.end()
                    tokens.append((i, j, "code_attr"))
                    i = j
                    at_start = False
                    continue
        # Strings ("...", '...', `...`)
        if ch in ('"', "'", "`"):
            quote = ch
            j = i + 1
            while j < n:
                if raw[j] == "\\" and quote != "`" and j + 1 < n:
                    j += 2
                    continue
                if raw[j] == quote:
                    j += 1
                    break
                j += 1
            role = "code_str"
            if norm == "json" and quote == '"':
                k = j
                while k < n and raw[k].isspace():
                    k += 1
                if k < n and raw[k] == ":":
                    role = "code_key"
            tokens.append((i, j, role))
            i = j
            at_start = False
            continue
        # Numbers (ints, floats, hex, binary, CSS units)
        if ch.isdigit() and (i == 0 or not (raw[i - 1].isalnum() or raw[i - 1] == "_")):
            nm = re.match(r"0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?", raw[i:])
            if nm:
                j = i + nm.end()
                if norm == "css":
                    um = re.match(r"(?:px|rem|em|vh|vw|vmin|vmax|ch|ms|s|deg|%)", raw[j:])
                    if um:
                        j += um.end()
                tokens.append((i, j, "code_num"))
                i = j
                at_start = False
                continue
        # Identifiers, keywords, builtins, PascalCase types, Rust macros, CSS properties
        if ch.isalpha() or ch == "_":
            j = i + 1
            while j < n and (raw[j].isalnum() or raw[j] == "_" or (norm == "css" and raw[j] == "-")):
                j += 1
            word = raw[i:j]
            if norm == "rs" and j < n and raw[j] == "!":
                j += 1
                tokens.append((i, j, "code_attr"))
            elif (norm == "sql" and word.upper() in kw_set) or (norm != "sql" and word in kw_set):
                tokens.append((i, j, "code_kw"))
            elif word in LANG_TYPES or (
                norm in ("js", "rs", "go", "py")
                and len(word) >= 2
                and word[0].isupper()
                and any(c.islower() for c in word[1:])
            ):
                tokens.append((i, j, "code_type"))
            elif norm == "css":
                k = j
                while k < n and raw[k].isspace():
                    k += 1
                if k < n and raw[k] == ":":
                    tokens.append((i, j, "code_key"))
            i = j
            at_start = False
            continue
        at_start = False
        i += 1

    spans = []
    cur = 0
    for a, b, sp in tokens:
        if a < cur:
            continue
        if a > cur:
            spans.append((offset + cur, offset + a, "code_bg"))
        spans.append((offset + a, offset + b, sp))
        cur = b
    if cur < n:
        spans.append((offset + cur, offset + n, "code_bg"))
    return spans


_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_MD_TABLE_SEP_CELL = re.compile(r"^:?-{2,}:?$")
_MD_CELL_INLINE = re.compile(r"`([^`]+)`|\*\*([^*]+)\*\*")
_MD_CELL_GOOD = re.compile(r"^(?:✓|✔|(?:PASS|OK|READY|LIVE)\b)", re.IGNORECASE)
_MD_CELL_BAD = re.compile(r"^(?:✕|✗|(?:FAIL|ERR|ERROR)\b)", re.IGNORECASE)
_MD_CELL_WARN = re.compile(r"^(?:▲|(?:WARN|WAIT|STALE)\b)", re.IGNORECASE)
_MD_CELL_NUM = re.compile(r"^[\d.,$%+\-KMBxms/: ]+$")


def _split_md_table_row(line):
    s = str(line or "").strip()
    if "|" not in s:
        return None
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    parts = [p.strip() for p in s.split("|")]
    return parts if len(parts) >= 2 else None


def is_md_table_sep(line):
    """Return column alignments tuple ('left'|'right'|'center') if line is a valid Markdown table separator."""
    parts = _split_md_table_row(line)
    if not parts:
        return None
    aligns = []
    for cell in parts:
        c = cell.replace(" ", "")
        if not _MD_TABLE_SEP_CELL.match(c):
            return None
        if c.startswith(":") and c.endswith(":"):
            aligns.append("center")
        elif c.endswith(":"):
            aligns.append("right")
        else:
            aligns.append("left")
    return tuple(aligns)


def _strip_cell_md(raw):
    text = _MD_LINK_RE.sub(r"\1", str(raw or ""))
    text = _MD_CELL_INLINE.sub(lambda m: m.group(1) if m.group(1) is not None else m.group(2), text)
    return " ".join(text.split())


def _trunc_cells(text, limit):
    if cells(text) <= limit:
        return text
    if limit <= 1:
        return "…"[:limit]
    out = []
    used = 0
    for ch in text:
        cw = cells(ch)
        if used + cw > limit - 1:
            break
        out.append(ch)
        used += cw
    return "".join(out) + "…"


def render_boxed_md_table_rows(raw_lines, max_w, offset=0):
    """Render a contiguous Markdown pipe-table into rounded box-drawn (plain, spans) rows.

    Returns None when input is not a valid table or cannot fit within max_w (<24 cols).
    """
    if max_w < 24 or not raw_lines or len(raw_lines) < 3:
        return None
    head = _split_md_table_row(raw_lines[0])
    aligns = is_md_table_sep(raw_lines[1])
    if not head or not aligns or len(head) != len(aligns):
        return None
    n = len(head)
    body = []
    for rl in raw_lines[2:]:
        row_cells = _split_md_table_row(rl)
        if not row_cells:
            return None
        body.append([row_cells[k] if k < len(row_cells) else "" for k in range(n)])
    if not body:
        return None

    raw_grid = [head, *body]
    plain_grid = [[_strip_cell_md(c) for c in row] for row in raw_grid]
    chrome_w = 3 * n + 1
    widths = [max(1, *(cells(r[k]) for r in plain_grid)) for k in range(n)]
    while sum(widths) + chrome_w > max_w:
        widest = max(range(n), key=lambda k: widths[k])
        if widths[widest] <= 4:
            break
        widths[widest] -= 1
    if sum(widths) + chrome_w > max_w:
        return None

    def border_row(lch, mch, rch):
        s = lch + mch.join("─" * (cw + 2) for cw in widths) + rch
        return (s, ((offset, offset + len(s), "tbl_border"),))

    def cell_align_pad(plain, cw, align):
        pad_n = max(0, cw - cells(plain))
        if align == "right":
            return (" " * pad_n), ""
        if align == "center":
            lp = pad_n // 2
            return (" " * lp), (" " * (pad_n - lp))
        return "", (" " * pad_n)

    def build_row(raw_cells, plain_cells, is_head, is_zebra):
        out_parts = ["│"]
        spans = [(offset, offset + 1, "tbl_border")]
        pos = 1
        base_role = "tbl_head" if is_head else ("tbl_zebra" if is_zebra else "tbl_even")
        sfx = "z" if is_zebra else "e"
        for k in range(n):
            cw = widths[k]
            plain = plain_cells[k]
            cut = _trunc_cells(plain, cw)
            pad_l, pad_r = cell_align_pad(cut, cw, aligns[k])
            cell_txt = " " + pad_l + cut + pad_r + " "
            c_start = pos
            out_parts.append(cell_txt)
            pos += len(cell_txt)
            if is_head:
                spans.append((offset + c_start, offset + pos, "tbl_head"))
            elif cut == plain and ("`" in raw_cells[k] or "**" in raw_cells[k]):
                # Rebuild plain text with exact inline spans while preserving zebra/even background.
                cleaned_raw = " ".join(_MD_LINK_RE.sub(r"\1", str(raw_cells[k] or "")).split())
                t_start = c_start + 1 + len(pad_l)
                if t_start > c_start:
                    spans.append((offset + c_start, offset + t_start, base_role))
                cur_p = 0
                out_c = 0
                for m in _MD_CELL_INLINE.finditer(cleaned_raw):
                    if m.start() > cur_p:
                        seg_len = m.start() - cur_p
                        spans.append((offset + t_start + out_c, offset + t_start + out_c + seg_len, base_role))
                        out_c += seg_len
                    inner = m.group(1) if m.group(1) is not None else m.group(2)
                    tok_role = ("tbl_code_" if m.group(1) is not None else "tbl_bold_") + sfx
                    spans.append((offset + t_start + out_c, offset + t_start + out_c + len(inner), tok_role))
                    out_c += len(inner)
                    cur_p = m.end()
                if cur_p < len(cleaned_raw):
                    rem_len = len(cleaned_raw) - cur_p
                    spans.append((offset + t_start + out_c, offset + t_start + out_c + rem_len, base_role))
                    out_c += rem_len
                if t_start + out_c < pos:
                    spans.append((offset + t_start + out_c, offset + pos, base_role))
            else:
                if _MD_CELL_GOOD.match(cut):
                    role = "tbl_good_" + sfx
                elif _MD_CELL_BAD.match(cut):
                    role = "tbl_bad_" + sfx
                elif _MD_CELL_WARN.match(cut):
                    role = "tbl_warn_" + sfx
                elif aligns[k] == "right" and cut and _MD_CELL_NUM.match(cut):
                    role = "tbl_num_" + sfx
                else:
                    role = base_role
                spans.append((offset + c_start, offset + pos, role))
            out_parts.append("│")
            spans.append((offset + pos, offset + pos + 1, "tbl_border"))
            pos += 1
        return ("".join(out_parts), tuple(spans))

    rows = [border_row("╭", "┬", "╮")]
    rows.append(build_row(raw_grid[0], plain_grid[0], True, False))
    rows.append(border_row("├", "┼", "┤"))
    for ri in range(1, len(raw_grid)):
        rows.append(build_row(raw_grid[ri], plain_grid[ri], False, (ri % 2 == 0)))
    rows.append(border_row("╰", "┴", "╯"))
    return rows


def gpu_efficiency_cells(tok_per_sec, price_per_hr, max_eff=None, width=8, theme="dark", unit="$", is_local=False):
    """Build (plain, spans) for a real price-performance gauge (tok/s per $/hr or CU/h)."""
    pal = PALETTES.get(theme, DARK)
    if is_local:
        label = " $0 Local "
        return label, ((0, len(label), ("fgbg", hex_rgb(pal["good"]), hex_rgb(pal["good_bg"]), True)),)
    try:
        tps = float(tok_per_sec)
        price = float(price_per_hr)
    except (TypeError, ValueError):
        tps, price = 0.0, 0.0
    if not (math.isfinite(tps) and tps > 0 and math.isfinite(price) and price > 0):
        dash = "─" * max(1, int(width)) + "  —"
        return dash, ((0, len(dash), ("fg", hex_rgb(pal["dim"]), False)),)
    eff = tps / price
    peak = float(max_eff) if (max_eff is not None and float(max_eff) > 0) else eff
    ratio = max(0.06, min(1.0, eff / max(1e-9, peak)))
    bar, bar_sp = grad_bar_cells(ratio, width, theme=theme, tone="wake")
    eff_lbl = f"{round(eff)}" if eff >= 100 else f"{eff:.1f}"
    tail = f" {eff_lbl}/{unit}"
    plain = bar + tail
    spans = list(bar_sp)
    spans.append((len(bar) + 1, len(bar) + 1 + len(eff_lbl), ("fg", hex_rgb(pal["good"]), True)))
    spans.append((len(bar) + 1 + len(eff_lbl), len(plain), ("fg", hex_rgb(pal["dim"]), False)))
    return plain, tuple(spans)


FILE_TYPE_BADGES = {
    "py": ("PY", "MODEL"), "pyi": ("PY", "MODEL"),
    "ts": ("TS", "MODEL"), "tsx": ("TSX", "MODEL"),
    "js": ("JS", "AUTO"), "mjs": ("JS", "AUTO"), "cjs": ("JS", "AUTO"), "jsx": ("JSX", "GPU"),
    "rs": ("RS", "AUTO"),
    "go": ("GO", "GPU"),
    "sh": ("SH", "TOOLS"), "bash": ("SH", "TOOLS"), "zsh": ("SH", "TOOLS"),
    "css": ("CSS", "LENS"), "scss": ("CSS", "LENS"),
    "html": ("HTML", "AUTO"), "htm": ("HTML", "AUTO"), "svg": ("SVG", "LENS"),
    "json": ("JSON", "LENS"), "jsonc": ("JSON", "LENS"), "toml": ("TOML", "LENS"),
    "yaml": ("YAML", "CHAT"), "yml": ("YAML", "CHAT"),
    "sql": ("SQL", "CHAT"),
    "md": ("MD", "SYS"), "markdown": ("MD", "SYS"), "rst": ("MD", "SYS"),
    "txt": ("TXT", "SYS"), "log": ("LOG", "SYS"), "csv": ("CSV", "TOOLS"),
    "c": ("C", "MODEL"), "h": ("C", "MODEL"), "cpp": ("C++", "LENS"), "hpp": ("C++", "LENS"),
    "diff": ("DIFF", "TOOLS"), "patch": ("DIFF", "TOOLS"),
    "png": ("IMG", "CHAT"), "jpg": ("IMG", "CHAT"), "jpeg": ("IMG", "CHAT"),
    "webp": ("IMG", "CHAT"), "gif": ("IMG", "CHAT"), "pdf": ("PDF", "AUTO"),
}
FILE_BADGE_CATS = {
    "DIR": "GPU", "FILE": "SYS",
    **{tag: cat for tag, cat in FILE_TYPE_BADGES.values()},
}


def file_type_badge(path_str, is_dir=False):
    """Return (TAG, chip_category) for a filename/path (e.g. ('PY', 'MODEL'), ('DIR', 'GPU'))."""
    raw = str(path_str or "").strip()
    if is_dir or raw.endswith("/"):
        return ("DIR", "GPU")
    name = raw.rstrip("/").rsplit("/", 1)[-1]
    low = name.lower()
    if low in ("makefile", "dockerfile", "justfile"):
        return ("SH", "TOOLS")
    if "." in low:
        ext = low.rsplit(".", 1)[-1]
        if ext in FILE_TYPE_BADGES:
            return FILE_TYPE_BADGES[ext]
    return ("FILE", "SYS")


def format_runway(balance_cu, rate_cu_hr):
    """Compute real live CU runway projection ('~14.2h left', tone) or ('', '') when inactive."""
    try:
        bal = float(balance_cu)
        rate = float(rate_cu_hr)
    except (TypeError, ValueError):
        return ("", "")
    if not (math.isfinite(bal) and bal >= 0 and math.isfinite(rate) and rate > 0):
        return ("", "")
    hours = bal / rate
    if hours < 1.0:
        mins = max(1, round(hours * 60))
        return (f"~{mins}m left", "bad")
    if hours >= 48.0:
        return (f"~{hours / 24.0:.1f}d left", "good")
    tone = "good" if hours >= 4.0 else "warn"
    return (f"~{hours:.1f}h left", tone)


def format_breadcrumb(rel_path, root_label="Workspace", max_w=52):
    """Format a workspace-relative path as a crisp '▸ Workspace › sub › dir' breadcrumb."""
    clean_rel = str(rel_path or "").strip().strip("/")
    parts = [root_label]
    if clean_rel and clean_rel != ".":
        parts.extend(p for p in clean_rel.split("/") if p and p != ".")
    full = "▸ " + " › ".join(parts)
    if cells(full) <= max_w:
        return full
    if len(parts) > 2:
        compact_bc = f"▸ {parts[0]} › … › {parts[-1]}"
        if cells(compact_bc) <= max_w:
            return compact_bc
    return _trunc_cells(full, max(8, max_w))


def render_help_cheatsheet_rows(groups, max_w, offset=0):
    """Render grouped shortcut/command help into a 2-column Bento cheat-sheet (1-column on narrow screens)."""
    if not groups or max_w < 20:
        return []
    use_two_col = max_w >= 82 and len(groups) >= 2
    col_w = ((max_w - 3) // 2) if use_two_col else max_w

    def render_section(cat, title, items, width):
        rows = []
        chip = f" {cat:<5} "
        base_hdr = f"{chip}  {title}"
        tail_n = max(0, width - cells(base_hdr) - 2)
        hdr = f"{base_hdr}  {'─' * tail_n}" if tail_n >= 3 else base_hdr
        hdr_fit = _trunc_cells(hdr, width)
        hdr_sp = [(0, min(len(hdr_fit), len(chip)), "chip:" + cat)]
        t_end = min(len(hdr_fit), len(base_hdr))
        if t_end > len(chip) + 2:
            hdr_sp.append((len(chip) + 2, t_end, "bold:ink"))
        if len(hdr_fit) > t_end:
            hdr_sp.append((t_end, len(hdr_fit), "dim"))
        rows.append((hdr_fit, tuple(hdr_sp)))
        key_w = min(18, max(8, max((cells(k) for k, _ in items), default=8)))
        for key_s, desc in items:
            k_fit = _trunc_cells(key_s, key_w)
            pad_k = " " * max(0, key_w - cells(k_fit))
            avail_d = max(0, width - key_w - 4)
            d_fit = _trunc_cells(desc, avail_d) if avail_d >= 4 else ""
            line = f"  {k_fit}{pad_k}  {d_fit}".rstrip()
            sp = []
            # Split multi-chord bindings (' / ' or ' · ') into individual raised keycap / command spans.
            pos_k = 2
            for part_i, part in enumerate(re.split(r"( / | · )", k_fit)):
                if not part:
                    continue
                if part_i % 2 == 1:
                    sp.append((pos_k, pos_k + len(part), "dim"))
                elif part.startswith("/"):
                    sp.append((pos_k, pos_k + len(part), "bold:blue"))
                else:
                    sp.append((pos_k, pos_k + len(part), "keycap"))
                pos_k += len(part)
            if d_fit:
                d_start = 2 + len(k_fit) + len(pad_k) + 2
                sp.append((d_start, min(len(line), d_start + len(d_fit)), "dim"))
            rows.append((line, tuple(sp)))
        return rows

    def shift_rel(spans, delta, limit):
        out = []
        for a, b, s in spans:
            na, nb = a + delta, min(limit, b + delta)
            if nb > na and na >= 0:
                out.append((na, nb, s))
        return out

    if not use_two_col:
        out = []
        for gi, (cat, title, items) in enumerate(groups):
            if gi > 0:
                out.append(("", ()))
            for plain, sp in render_section(cat, title, items, col_w):
                out.append((plain, tuple(shift_rel(sp, offset, offset + len(plain)))))
        return out

    # Pair sections into balanced 2-column Bento rows separated by a crisp vertical hairline '│'.
    out = []
    for pair_i in range(0, len(groups), 2):
        if pair_i > 0:
            rule_s = ("─" * col_w) + " ┼ " + ("─" * col_w)
            out.append((rule_s, ((offset, offset + len(rule_s), "dim"),)))
        l_rows = render_section(*groups[pair_i], col_w)
        r_rows = render_section(*groups[pair_i + 1], col_w) if pair_i + 1 < len(groups) else []
        h_n = max(len(l_rows), len(r_rows))
        for ri in range(h_n):
            lt, ls = l_rows[ri] if ri < len(l_rows) else ("", ())
            rt, rs = r_rows[ri] if ri < len(r_rows) else ("", ())
            l_pad = lt + (" " * max(0, col_w - cells(lt)))
            div_o = len(l_pad)
            full = l_pad + " │ " + rt if rt else l_pad + " │"
            comb = [
                *shift_rel(ls, offset, offset + len(l_pad)),
                (offset + div_o + 1, offset + div_o + 2, "dim"),
                *shift_rel(rs, offset + div_o + 3, offset + len(full)),
            ]
            out.append((full, tuple(comb)))
    return out


def normalize_mode(value):
    key = " ".join(str(value or "").strip().lower().split())
    return _THEME_ALIASES.get(key)


def next_mode(mode):
    canonical = normalize_mode(mode) or "auto"
    return MODES[(MODES.index(canonical) + 1) % len(MODES)]


def resolve_theme(mode="auto", light=None):
    canonical = normalize_mode(mode) or "auto"
    if canonical == "tokyo-night":
        return "tokyo-night", False
    is_light = (detect_light() if light is None else bool(light)) if canonical == "auto" else canonical == "light"
    return ("light" if is_light else "dark"), is_light


def palette_for(mode="auto", light=None):
    theme, _ = resolve_theme(mode, light)
    return PALETTES[theme]


HOST_THEMES = ("light", "dark", "tokyo-night")


def host_theme():
    """Theme of the app this screen is shown inside (one of HOST_THEMES), or "" when it runs on its own.

    TEHarness names a file that holds its current theme and rewrites it when that theme changes, so an open
    screen follows it without a restart. Without the file, the theme given at launch is used."""
    path = os.getenv("TE_IM_THEME_FILE", "")
    if not path and os.getenv("TE_IM_FOR_TEHARNESS") != "1":
        return ""
    if path:
        try:
            value = normalize_mode(Path(path).read_text().strip())
        except (OSError, UnicodeError):
            value = ""
        if value in HOST_THEMES:
            return value
    for name in ("TEHARNESS_THEME", "TESOLO_TUI_THEME"):
        value = normalize_mode(os.getenv(name, ""))
        if value in HOST_THEMES:
            return value
    return ""


def in_host():
    """True when this screen is shown inside TEHarness instead of in its own window."""
    return os.getenv("TE_IM_FOR_TEHARNESS") == "1"


def theme_key(text):
    """A screen's own theme-switch hint; empty when the theme comes from the app the screen is shown in."""
    return "" if host_theme() else text


def preference(home):
    followed = host_theme()
    if followed:
        return followed
    try:
        value = (Path(home) / "tesolo-theme").read_text().strip()
    except (OSError, UnicodeError):
        return "auto"
    return normalize_mode(value) or "auto"


def save(home, mode):
    canonical = normalize_mode(mode)
    if not canonical:
        raise ValueError("Unknown theme")
    path = Path(home) / "tesolo-theme"
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as f:
        try:
            f.write(canonical + "\n")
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
    mode = normalize_mode(os.getenv("TESOLO_TUI_THEME",""))
    if mode in ("dark","light","tokyo-night"):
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


def colab_reading(pr, profile=None, target=None, *, slots=None, now=None):
    """Keep account usage separate from a rate observed for one assigned GPU."""
    def mapping(value):
        return value if isinstance(value,dict) else {}

    def amount(value):
        if type(value) in (float,int) and 0 <= value < math.inf:
            return value
        return None

    pr = mapping(pr)
    active = profile or pr.get("active_profile")
    result = dict(profile=active, account_rate=None, rate_cu_hr=None, checked=None, eligible=None,
                  assignments=None, balance=None, live_now=False, reason="unavailable",
                  active_targets=[], other_burning=[], local_slots=[], external_targets=[], external_count=0)
    if (not isinstance(active,str) or not active or pr.get("source")!="colab_ccu"
            or pr.get("simulated") or pr.get("ok") is False):
        return result
    accounts_map = mapping(pr.get("accounts"))
    acct = mapping(accounts_map.get(active))
    sample = amount(acct.get("sampled_epoch",pr.get("fetched_epoch")))
    end = amount(pr.get("fetched_epoch"))
    current = time.time() if now is None else now
    if (not sample or not end or not 0 <= current-end < 30 or not 0 <= current-sample < 30):
        result["reason"] = "stale"
        return result
    total = amount(acct.get("rate_cu_hr"))
    count = acct.get("assignments_count")
    if total is None or type(count) is not int or count < 0:
        return result
    active_targets = [str(t).upper() for t in (acct.get("active_targets") or []) if isinstance(t, str) and t]
    local_slots = []
    external_targets = []
    external_count = 0
    raw_assign = acct.get("assignments") if isinstance(acct.get("assignments"), list) else []
    if isinstance(slots, dict) and count > 0 and any(isinstance(a, dict) and a.get("endpoint") for a in raw_assign):
        active_local = []
        for sn in sorted({int(k) for k in slots if str(k).isdigit() and int(k) > 0}):
            s_rec = mapping(slots.get(sn) if sn in slots else slots.get(str(sn)))
            if not (s_rec.get("active") or s_rec.get("allocated_only") or s_rec.get("launch_active")):
                continue
            s_prof = str(s_rec.get("profile") or "").strip().lower()
            if s_prof and s_prof != active.lower():
                continue
            active_local.append((sn, str(s_rec.get("colab_vm_endpoint") or "").strip(),
                                 str(s_rec.get("target") or "").strip().lower()))
        used_idx = set()
        for sn, s_ep, s_tgt in active_local:
            match_i = next((idx for idx, a in enumerate(raw_assign)
                            if idx not in used_idx and isinstance(a, dict) and s_ep and a.get("endpoint") == s_ep), None)
            if match_i is None and not s_ep and s_tgt:
                match_i = next((idx for idx, a in enumerate(raw_assign)
                                if idx not in used_idx and isinstance(a, dict)
                                and str(a.get("target") or "").lower() == s_tgt), None)
            if match_i is not None:
                used_idx.add(match_i)
                a_rec = raw_assign[match_i]
                g_lbl = str(a_rec.get("target") or a_rec.get("accelerator") or s_tgt or "GPU").upper()
                local_slots.append((sn, g_lbl))
        for idx, a in enumerate(raw_assign):
            if idx in used_idx or not isinstance(a, dict):
                continue
            external_targets.append(str(a.get("target") or a.get("accelerator") or "GPU").upper())
        external_count = max(0, count - len(local_slots))
    other_burning = []
    for k, raw_other in accounts_map.items():
        if k == active or not isinstance(k, str) or not k:
            continue
        other = mapping(raw_other)
        o_sample = amount(other.get("sampled_epoch", pr.get("fetched_epoch")))
        o_rate = amount(other.get("rate_cu_hr"))
        o_cnt = other.get("assignments_count")
        if (o_sample and 0 <= current - o_sample < 30 and o_rate is not None and o_rate > 0
                and type(o_cnt) is int and o_cnt >= 0):
            other_burning.append(dict(
                profile=k,
                rate_cu_hr=o_rate,
                assignments=o_cnt,
                active_targets=[str(t).upper() for t in (other.get("active_targets") or []) if isinstance(t, str) and t],
            ))
    acct_targets = mapping(acct.get("targets"))
    item = mapping(acct_targets.get(target))
    value = amount(item.get("rate_cu_hr"))
    base_live = (value is not None and item.get("live_now") is True
                 and item.get("source") == "live_ccu_info" and item.get("observed_account") == active)
    valid = False
    if base_live and count == 1 and value == total:
        valid = True
    elif base_live and count >= 2 and isinstance(raw_assign, list) and len(raw_assign) == count:
        assign_tids = [str(a.get("target") or "").strip().lower() for a in raw_assign if isinstance(a, dict)]
        if len(assign_tids) == count and all(assign_tids) and str(target or "").strip().lower() in assign_tids:
            rates_for_assign = []
            for atid in assign_tids:
                t_row = mapping(acct_targets.get(atid))
                t_val = amount(t_row.get("rate_cu_hr"))
                if (t_val is None or t_row.get("live_now") is not True
                        or t_row.get("source") != "live_ccu_info" or t_row.get("observed_account") != active):
                    rates_for_assign = []
                    break
                rates_for_assign.append(t_val)
            if rates_for_assign and abs(sum(rates_for_assign) - total) <= 0.05:
                valid = True
    reason = ("measured" if valid else "idle" if count == 0 else "shared" if count > 1 else
              "unmatched" if not acct.get("active_targets") else "unassigned")
    result.update(account_rate=total, checked=time.strftime("%H:%M:%S",time.gmtime(sample)),
                  balance=amount(acct.get("balance_cu")), assignments=count,
                  rate_cu_hr=value if valid else None, live_now=valid, reason=reason,
                  eligible=item.get("eligible") if type(item.get("eligible")) is bool else None,
                  active_targets=active_targets, other_burning=other_burning,
                  local_slots=local_slots, external_targets=external_targets, external_count=external_count)
    return result


def rate_note(reading):
    reason = reading.get("reason")
    return {
        "idle": "No GPUs assigned. Colab reports usage after a GPU starts.",
        "shared": "Several runtimes share this account. Colab reports a combined rate.",
        "unmatched": "Colab reports usage but has not identified the GPU size.",
        "unassigned": "Colab only reports usage for the running GPU.",
        "measured": "Current usage for the assigned GPU. Other GPUs have no live quote.",
        "stale": "Last reading expired. Refresh to check current usage.",
    }.get(reason, "Colab usage unavailable. Refresh to try again.")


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


def reply_limit(record):
    locked = record.get("locked_preset_config") or {}
    return parse_reply_tokens(record.get("output_limit") or locked.get("output_limit"))


def limits(record):
    """A GPU has one shared pool. The per-window ceiling can differ from an equal share."""
    locked = record.get("locked_preset_config") or {}
    pool = int(record.get("ctx") or locked.get("ctx") or 0)
    windows = max(1, int(record.get("instance_slots") or locked.get("instance_slots") or 1))
    window = int(record.get("per_instance_ctx") or locked.get("per_instance_ctx") or pool // windows)
    slots = int(record.get("slots") or record.get("n_slots") or locked.get("slots") or locked.get("backend_slots") or 0)
    idle = record.get("idle_timeout_min")
    if idle is None:
        idle = record.get("idle_timeout", locked.get("idle_timeout"))
    return (min(pool, window) if pool else window, pool, slots, idle)


def idle_label(minutes):
    if minutes is None:
        return "Unknown"
    return f"{int(minutes)} min" if int(minutes) else "Off"


def join_notes(status):
    """Explain missing routes without mistaking a reload or timeout for a free GPU."""
    if not isinstance(status, dict) or not status or status.get("ok") is False:
        return ["Could not check Colab. Refresh to try again."]
    slots = status.get("slots") or status.get("colab_slots") or {}
    notes = []
    for sn in (1,2):
        info = slots.get(str(sn)) or slots.get(sn) or {}
        if info.get("allocated_only"):
            continue
        launch = info.get("launch_active")
        if isinstance(launch,dict) and launch:
            target = str(launch.get("target") or info.get("target") or "").lower()
            gpu = " " + DEVICES[target] if target in DEVICES else ""
            pct = launch.get("pct")
            progress = f" {int(pct)}%" if isinstance(pct,(int,float)) and 0<=pct<=100 else ""
            notes.append(f"Colab {sn}{gpu} · Loading{progress} · Refresh when ready")
        elif info.get("active") and info.get("reconnecting"):
            notes.append(f"Colab {sn} · Reconnecting · Refresh to check again")
        elif info.get("active") and not info.get("healthy"):
            notes.append(f"Colab {sn} · Waiting for the server · Refresh to check again")
    return notes


def engine_label(record):
    engine = record.get("inference_engine")
    if engine == "tesolo-v2":
        return "TESolo llama.cpp"
    if engine == "transformers-mixed":
        budget = record.get("device_budget_mib",2048)
        placement = "CPU experts" if record.get("cpu_experts") else "auto experts"
        return f"CPU + GPU preview · {budget:,} MiB weights · {placement}"
    if engine == "transformers-packed":
        return "CPU preview"
    if engine == "gguf":
        return "llama.cpp"
    return ""


def capacity_text(record):
    window, pool, slots, idle = limits(record)
    parallel = f"{slots} concurrent {'slot' if slots == 1 else 'slots'}" if slots else "Slots unknown"
    reply = reply_limit(record)
    suffix = f" · Reply {tokens(reply)}/call" if reply else ""
    if label := engine_label(record):
        suffix += " · " + label
    cache = f"Pool {tokens(pool)}" if record.get("inference_engine","gguf") == "gguf" else f"{tokens(pool)}/slot"
    return f"Context {tokens(window)}/window · {cache} · {parallel} · Idle {idle_label(idle)}{suffix}"


def model_options(raw):
    """Forward only documented settings to the live editor. Never drop trailing input."""
    words = raw.split()
    options = []
    if words and not words[0].startswith("-"):
        options.extend(("--preset",words.pop(0)))
    allowed = {"--context", "--context-limit", "--kv-pool", "--ctx", "--windows",
               "--slots", "--concurrent-slots", "--idle-timeout", "--output-limit", "--limit",
               "--engine", "--inference-engine", "--device-budget-mib", "--experts"}
    while words:
        key,sep,value = words.pop(0).partition("=")
        if key=="--dry-run" and not sep:
            options.append(key)
            continue
        if key not in allowed:
            raise ValueError(f"Unknown setting {key}. Use --context, --kv-pool, --windows, --slots, --idle-timeout, --output-limit or --engine.")
        if not sep and words:
            value = words.pop(0)
        if not value or value.startswith("-"):
            raise ValueError(f"Supply a value after {key}.")
        options.extend((key,value))
    return options


def model_list(data):
    """The running GPU's presets, including a custom active configuration."""
    card = data.get("card_title") or data.get("target") or "GPU"
    current = data.get("current_settings") or {}
    active = None if current.get("custom_modified") else data.get("active_preset_id")
    rows = [f"Presets for the running {card}"]
    if current:
        tag = active or "Custom"
        rows.append(f"Current · {tag} · {capacity_text(current)}")
    rows.append("Edit with /preset or preview a change with /preset --slots 4 --dry-run")
    rows.append("/limit changes just this chat. /limit auto follows the preset again.")
    if current.get("inference_engine"):
        rows.append("Desktop · /preset --engine gguf, tesolo-v2, cpu or mixed · mixed takes --device-budget-mib and --experts auto|cpu")
    choices = []
    for preset in data.get("presets") or []:
        if not isinstance(preset,dict):
            continue
        pid = str(preset.get("id") or preset.get("preset_id") or "?")
        label = str(preset.get("label") or preset.get("title") or preset.get("summary") or "")
        estimate = preset.get("estimate") or {}
        window = tokens(estimate.get("per_instance_ctx") or preset.get("per_instance_ctx"))
        slots = preset.get("slots") or preset.get("backend_slots")
        n = int(preset.get("instance_slots") or 1)
        if reply_limit(preset):
            label += f" · {tokens(reply_limit(preset))}/reply"
        if slots:
            label += (f" · {n} {'window' if n==1 else 'windows'} · {window}/window"
                      f" · {slots} concurrent {'slot' if slots==1 else 'slots'}")
        if active == pid:
            label += "  (active)"
        rows.append(f"  {pid}  {label}".rstrip())
        choices.append(dict(value=pid,label=pid,description=label.strip()))
    return rows, choices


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


def slot_use(used, total):
    """(used, total) as whole numbers when both are known and total is positive, else None."""
    try:
        used, total = int(used), int(total)
    except (TypeError, ValueError):
        return None
    return (max(0, min(used, total)), total) if total > 0 else None


def holder_name(holder, size=26):
    """Short name of whatever holds a slot: its label, else its kind."""
    own = "TESolo window" if holder.get("window_pid") else "window"
    name = clean(str(holder.get("label") or holder.get("kind") or own)).strip() or own
    return name if cells(name) <= size else fit(name, size - 1).rstrip() + "…"


def holder_groups(holders):
    """One name per kind of holder, with a count when a kind holds several slots."""
    groups = {}
    for h in holders:
        kind = clean(str(h.get("kind") or "")).strip() or ("tesolo" if h.get("window_pid") else "window")
        groups.setdefault(kind, []).append(h)
    out = []
    for kind, items in groups.items():
        if len(items) == 1:
            out.append(holder_name(items[0]))
        else:
            plural = "TESolo windows" if kind == "tesolo" else kind.replace("_", " ").replace("-", " ")
            out.append(f"{holder_name({'label': plural}, 22)} ×{len(items)}")
    return out


def slot_runs(numbers, least=3):
    """Group slot numbers into runs of neighbours; a run shorter than `least` stays as single numbers."""
    runs = []
    for n in sorted(numbers):
        if runs and n == runs[-1][-1] + 1:
            runs[-1].append(n)
        else:
            runs.append([n])
    return [part for run in runs for part in ([run] if len(run) >= least else [[n] for n in run])]


def holder_list(names, size):
    """As many holder names as fit in size cells, then how many more there are."""
    out, shown = "", 0
    for i, name in enumerate(names):
        rest = len(names) - i - 1
        cand = (out + " · " if out else "") + name
        if cells(cand) + (cells(f" · +{rest}") if rest else 0) > size:
            break
        out, shown = cand, i + 1
    if not shown:
        count = f"{len(names)} holding"
        return count if names and cells(count) <= size else ""
    rest = len(names) - shown
    return out + (f" · +{rest}" if rest else "")


def _rgb(code, value):
    return f"\033[{code};2;" + ";".join(str(int(value[i:i+2],16)) for i in (1,3,5)) + "m"


# Coordinates are cell offsets in the final, centered frame, never raw byte offsets.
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


def control_note(key,params):
    name = key.removeprefix("ctrl:")
    if params.get("inference_engine","gguf") != "gguf":
        if name == "ctx":
            return "Token ceiling per slot. Each active request grows a separate cache in RAM."
        if name == "slots":
            return "Requests can overlap. Model steps run one at a time. Each active slot uses memory."
        if name in ("per_instance_ctx","child_comp","instance_slots"):
            return "Windows and workers share the model. Each active request uses a separate CPU cache."
    if name in ("child_comp","spawn_depth") and not params.get("subagents"):
        return "Enable subagents first"
    return {
        "quant":"Weight precision affects memory and quality",
        "inference_engine":"Keep llama.cpp or preview independent GGUF inference. Startup checks the model and hardware.",
        "device_budget_mib":"Maximum GPU space for packed weights in MiB. Leave room for drivers and working memory.",
        "cpu_experts":"Auto uses available room in the GPU budget. CPU only keeps routed expert weights in RAM.",
        "engram":("Choose the precision of the Flash-Next per-layer embeddings." if params.get("model_family")=="qwen3.8-flash-next"
                  else "Place embedding weights in system RAM or GPU memory. The estimate includes any layers moved to RAM."),
        "per_instance_ctx":"Instructions, chat, tools and replies use this limit. Chat can compress sooner. Raising it grows the shared pool.",
        "ctx":"KV pool is the total token capacity shared by all windows and workers. With 1 window, changing it also updates the context limit.",
        "kv_type":"Cache precision affects context memory",
        "slots":"Requests the GPU can process at once, across all windows and workers. Additional requests wait.",
        "instance_slots":"Windows allowed on this GPU. F5 keeps the current context and KV pool. Each window shares the same slots.",
        "output_limit":"Thinking, answers and tool calls share this limit. Use /limit for one chat.",
        "subagents":"Concurrent workers per window, in addition to the main agent",
        "depth":"Reasoning depth for this session",
        "spawn_depth":"How many levels of workers can spawn",
        "parent_comp":"Main agent context budget. Raising it above the window limit or pool grows them to match.",
        "child_comp":"Budget per worker. Raising it above the window limit or pool grows them to match.",
        "stop_colab":"Yes stops all Colab slots on switch",
        "apply_desktop_backend":"Reload the shared Desktop model even if the GPU settings match",
        "colab_slot":"Choose a slot for this launch",
        "idle_timeout":("Unload the idle Desktop model. It wakes on the next message. Closing the last window still stops it."
                        if params.get("target") == "desktop" else
                        "Stop Colab after no requests for this long. Off keeps billing while attached. Closing the last window still stops it.")
    }.get(name,"")


def pane_width(cols, most):
    """Width of a screen: at most `most` columns in its own window, the whole pane inside TEHarness, which draws the frame."""
    return max(12, cols if in_host() else min(cols - 2, most))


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


class Surface:
    def __init__(self, width, mode="auto", light=None):
        canonical = normalize_mode(mode) or "auto"
        self.mode = canonical
        self.theme, self.light = resolve_theme(canonical, light)
        self.colors = PALETTES[self.theme]
        if self.theme == "light" and host_theme():
            # Shown inside TEHarness, the canvas is TEHarness's own, so the pane has no visible edge.
            self.colors = {**self.colors, "base": HOST_LIGHT_BASE}
        self.ext = EXT_THEMES["light" if self.light else "dark"]
        self.fg = {k: _rgb(38, v) for k, v in self.colors.items()}
        self.bg = {k: _rgb(48, v) for k, v in self.colors.items()}
        self.xfg = {k: _rgb(38, v) for k, v in self.ext.items() if isinstance(v, str)}
        self.xbg = {k: _rgb(48, v) for k, v in self.ext.items() if isinstance(v, str)}
        if in_host():
            # The pane is one card there: what lies on the canvas elsewhere lies on the card. The extra code tells the two apart in frame().
            self.bg["base"] = self.bg["panel"] + "\033[22m"
        self.width = width
        self.inset = 2 if width >= 58 else 1
        self.room = width - self.inset * 2
        self.lines = []
        self.hits = []
        self.anchor = None
        self.nav = None
        self.foot_start = None

    def legacy_skin(self):
        """Color roles shared with the /preset and /join-instance editors."""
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

    def breadcrumb(self, text, shade="raised", leaf_tone="ink"):
        """Dim ancestors › bold active leaf breadcrumb path."""
        p = self.paint
        parts = [seg.strip() for seg in str(text or "").split("›") if seg.strip()]
        if len(parts) <= 1:
            return p(str(text or ""), leaf_tone, True)
        sep = self.bg[shade] + p(" › ", "dim")
        styled = [self.bg[shade] + p(seg, "dim") for seg in parts[:-1]]
        styled.append(self.bg[shade] + p(parts[-1], leaf_tone, True))
        return sep.join(styled)

    def row(self, body="", shade="panel", edge=None):
        # A final width guard protects the footer even on a resize during a frame.
        if cells(body) > self.room:
            body = self.paint(fit(ANSI.sub("", body), self.room))
        pad = " " * self.inset
        start = self.paint("▌", edge, True) + pad[1:] if edge else pad
        self.lines.append(self.bg[shade] + start + body + " " * (self.room - cells(body)) + pad + RESET)

    def pair(self, left, right="", shade="panel", edge=None):
        self.row(join(left, right, self.room, 2), shade, edge)

    def notice(self, text, tone="body", count=3):
        import textwrap
        for line in textwrap.wrap(clean(text), width=self.room, max_lines=max(1,count), placeholder="…"):
            self.row(self.paint(line, tone))

    def gap(self):
        self.row("", "base")

    def rule(self, shade="panel"):
        self.row(self.paint("─" * self.room, "rule"), shade or "panel")

    def badge(self, label, shade="focus", tone="blue", back="panel"):
        return self.bg[shade] + self.paint(f" {label} ", tone, True) + self.bg[back]

    def heading(self, title, command):
        p = self.paint
        brand = p("◈", "teal", True) + p(" TESolo", "ink", True)
        name = p(title, "ink", True)
        badge = self.badge(command,back="raised")
        full = brand + p("   /   ", "dim") + name
        # Prefer the full dialog name and shortcut over a clipped brand line.
        options = (full, brand + p(" / ","dim") + name, name)
        left = next((v for v in options if cells(v)+cells(badge)+2<=self.room), None)
        if left is None:
            left = next((v for v in options if cells(v)<=self.room), name)
        self.pair(left, badge, "raised")
        self.row(p("━" * min(15,self.room), "teal") + p("─" * (self.room-15), "rule"),"raised")

    def header(self, step, section="Instance Manager"):
        p = self.paint
        # One Instance Manager: TEHarness opens this same screen as its own window (owner, 2026-12-20).
        app = "TEHarness" if os.getenv("TE_IM_FOR_TEHARNESS") == "1" else "TESolo"
        last = "Lead" if app == "TEHarness" else "Chat"
        title = p("◈", "teal", True) + p(" " + app, "ink", True)
        if self.room >= 65:
            title += p("   /   ", "dim") + p(section, "body", True)
        tabs = []
        for i, name in enumerate(("GPU", "Setup", last), 1):
            prefix = ("✓ " if i < step else f"0{i} ") if self.room >= 44 else ""
            tabs.append(self.badge(prefix + name, back="raised") if i == step else
                        p(prefix + name, "good" if i < step else "dim"))
        nav = p("  ──  " if self.room >= 80 else "  " if self.room >= 44 else " ").join(tabs)
        if cells(title) + cells(nav) + 2 > self.room:
            title = p("◈ " + app, "ink", True)
        if cells(title) + cells(nav) + 2 > self.room:
            nav = p(("GPU","Setup",last)[step-1], "blue", True)
        if cells(title) + cells(nav) + 2 > self.room:
            title = p(app, "ink", True)
        self.pair(title, nav, "raised")
        if step == 2:
            self.links(("✓ GPU","ESC"))
        self.row(p("━" * (self.room // 3 * (step - 1)), "teal") +
                 p("━" * (self.room - self.room // 3 * 2 if step == 3 else self.room // 3), "blue") +
                 p("─" * (self.room - self.room // 3 * step if step != 3 else 0), "rule"), "raised")

    def meter(self, value, length, tone="teal"):
        length = max(1, int(length))
        ratio = max(0.0, min(1.0, float(value or 0.0) / 100.0))
        grad_tone = "thermal" if tone in ("bad", "warn") or ratio >= 0.78 else "cobalt"
        return grad_bar_ansi(ratio, length, theme=self.theme, tone=grad_tone)

    def _paint_hints(self, hints, back="raised"):
        """Highlight leading shortcut keycaps cleanly without altering plain text or click offsets."""
        if not hints:
            return ""
        ext = theme_ext(self.theme)
        k_bg = _rgb(48, ext["keycap_bg"])
        k_fg = _rgb(38, ext["keycap_fg"])
        base_bg = self.bg[back]
        out = []
        # Preserve exact plain text so self.links() hit coordinates stay byte-exact.
        pos = 0
        for m in re.finditer(r"(?:^|(?<=  ))([A-Z0-9?↑↓←→/+-]+(?:\+[A-Z])?(?:–[0-9])?)(?=  |\s+[A-Z])", hints):
            if m.start() > pos:
                out.append(self.paint(hints[pos:m.start()], "body"))
            out.append(k_bg + k_fg + "\033[1m" + m.group(1) + "\033[22m" + base_bg)
            pos = m.end()
        if pos < len(hints):
            out.append(self.paint(hints[pos:], "body"))
        return "".join(out)

    def footer(self, label, shortcuts, *, blocked=False):
        if self.foot_start is None:
            self.foot_start = len(self.lines)
        button = self.badge(label, "bad_bg" if blocked else "button",
                            "bad" if blocked else "button_ink", "raised")
        hints = next((v for v in shortcuts if cells(v) + cells(button) + 2 <= self.room), "")
        focused = getattr(self,"focus","") in ("btn:launch","btn:select_gpu")
        row_shade = "focus" if focused else "raised"
        self.pair(button, self._paint_hints(hints, back=row_shade), row_shade, "blue" if focused else None)
        if label.strip().startswith(("Esc","Enter")) and not blocked:
            self.bind("ESC" if label.strip().startswith("Esc") else "ENTER",0,cells(button),anchor=focused)
        self.links(("Esc  Back","ESC"),("Esc  Quit","ESC"),("Esc  Close","ESC"),("Esc  Back to GPUs","ESC"),("Esc  Cancel","ESC"),("Esc  Chat","ESC"),("Esc  Presets","ESC"),("Esc  GPUs","ESC"),("Esc Back","ESC"),("E  Fine-tune","e"),("E Edit","e"),("R  Refresh","r"),("P  Refresh","p"),
                   ("W  Warm only","w"),("W  Warm","w"),("N  New window","n"),("?  Keys","?"),
                   ("?  Close help","?"),("R  Reset edits","r"),("R Reset","r"),("R Refresh","r"),
                   ("Ctrl+C  Cancel","CTRL_C"),("Ctrl+U  Clear","CTRL_U"),("O  Open sign-in","o"))

    def theme_label(self):
        if self.mode == "auto":
            return "Auto · " + ("Light" if self.light else "Dark")
        return THEME_LABELS.get(self.theme, "Light" if self.light else "Dark")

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
        if in_host() and 0 < len(indices) < rows:
            # Pin only the footer block (never list rows or a focused last entry) to the pane's lower edge.
            if self.foot_start is not None and 0 < self.foot_start < len(indices):
                foot = self.foot_start
                if foot > 1 and any(self.lines[indices[foot-1]].startswith(self.bg[k]) for k in ("raised","bad_bg")) and ANSI.sub("", self.lines[indices[foot-1]]).strip():
                    foot -= 1
            else:
                foot = len(indices)
                while foot > 1 and any(self.lines[indices[foot-1]].startswith(self.bg[k]) for k in ("raised","bad_bg")):
                    foot -= 1
                foot = foot if foot > 1 else len(indices)
            indices = indices[:foot] + [None] * (rows-len(indices)) + indices[foot:]
            top = 0
        positions = {original:top+i+1 for i,original in enumerate(indices) if original is not None}
        offset = left+self.inset+1
        if self.nav is not None:
            self.nav["_size"] = (cols,rows)
            self.nav["_hits"] = [(positions[row],offset+a,min(cols+1,offset+b),key)
                                 for row,a,b,key in self.hits if row in positions and offset+a<=cols]
        free = self.bg["panel"] + " " * self.width + RESET
        self.lines = [free if i is None else self.lines[i] for i in indices]
        if cols < self.width:
            # A pane can pass briefly through 1–11 columns while splitting.
            self.lines = [self.bg["panel"] + self.paint(fit(ANSI.sub("",r),cols)) + RESET for r in self.lines]
        return "\033[2J\033[H" + "\n"*top + "\r\n".join(" "*left+r for r in self.lines)


def _local_gpu_short_name():
    """Read short display name for local slot 0 from optional private overlay (~/.config/tegpu/local-gpus.json)."""
    import json as _json
    import stat as _stat
    cands = []
    if os.environ.get("TEGPU_LOCAL_GPUS_CONFIG"):
        cands.append(Path(os.environ["TEGPU_LOCAL_GPUS_CONFIG"]).expanduser())
    home = Path.home()
    cands.append(home / ".config/tegpu/local-gpus.json")
    for cand in cands:
        if not cand or not cand.is_file():
            continue
        try:
            info = cand.lstat()
            if _stat.S_ISLNK(info.st_mode):
                continue
            if hasattr(os, "getuid") and (info.st_uid != os.getuid() or info.st_mode & 0o077):
                continue
            data = _json.loads(cand.read_text(encoding="utf-8"))
            gpus = data.get("local_gpus") if isinstance(data, dict) else None
            if isinstance(gpus, list) and gpus and isinstance(gpus[0], dict):
                name = str(gpus[0].get("gpu_name") or gpus[0].get("label") or "").strip()
                if name:
                    return name
        except (OSError, ValueError):
            pass
    return "Local GPU"


# Names are deliberately short. Capacity and cost have dedicated, aligned columns.
DEVICES = {"desktop": _local_gpu_short_name(), "t4":"T4 High-RAM", "l4":"L4 Ada", "a100-40":"A100 40 GB",
           "a100":"A100 80 GB", "g4":"G4 RTX PRO 6000", "h100":"H100 Hopper"}
CONTROLS = {"quant":"Quantization", "engram":"Engram", "ctx":"KV pool", "kv_type":"KV precision",
            "inference_engine":"Engine", "device_budget_mib":"GPU weights", "cpu_experts":"Experts",
            "subagents":"Subagents", "slots":"Concurrent slots", "depth":"Depth", "spawn_depth":"Spawn depth",
            "parent_comp":"Parent budget", "child_comp":"Worker budget", "stop_colab":"Stop Colab",
            "apply_desktop_backend":"Apply backend", "colab_slot":"Colab slot", "idle_timeout":"Idle timeout",
            "per_instance_ctx":"Context limit", "instance_slots":"Window count", "output_limit":"Reply limit"}
LIMIT_KEYS = {"F2":"ctrl:per_instance_ctx", "F3":"ctrl:slots", "F4":"ctrl:idle_timeout", "F6":"ctrl:output_limit"}
EDIT_KEYS = {**LIMIT_KEYS, "F5":"ctrl:instance_slots", "F7":"ctrl:per_instance_ctx"}


def duration(n):
    return f"{n//60}m {n%60:02d}s" if n >= 60 else f"{n}s"


def window(items, current, count):
    start = max(0, min(len(items) - count, current - count // 2))
    return list(enumerate(items))[start:start+count]


class Manager(Surface):
    """Presentation only. The existing manager owns leases, estimates and actions."""
    def __init__(self, cols, rows, mode, state, focus):
        super().__init__(pane_width(cols, 126), mode)
        self.cols, self.rows, self.state, self.focus = cols, rows, state, focus
        self.nav = state
        self.params = state["params"]
        self.target = self.params["target"]
        self.device = DEVICES.get(self.target, self.target.upper())
        self.toast = state.get("toast") if time.monotonic() < state["toast_until"] else ""
        self.standalone = os.getenv("TE_STANDALONE_IM") == "1"
        self.warm = os.getenv("TE_IM_WARM_ONLY") == "1"
        self.title = "Instance Manager"

    def help_groups(self, setup):
        """Every key that works on this screen, grouped by what it is for. Each key is listed once."""
        inside = in_host()
        stops = [("R", "Reset and recovery"), ("X", "Stop the Desktop model · asks first"),
                 ("S", "Stop a Colab GPU · asks first")]
        move = [("↑↓ / wheel", "Move focus"), ("Tab", "Jump to next section"), ("Home End", "First or last row"),
                ("PgUp PgDn", "Move by a page"), ("Click", "Select a row or button")]
        window_keys = ([] if inside else [("N", "Open a new GPU window")]) + (
            [] if host_theme() else [("D", "Cycle light, dark, Tokyo Night and auto")])
        if setup:
            start = [("Enter", "Use this GPU in TEHarness" if inside else "Start the GPU with these settings"),
                     ("L", "Start from any row")]
            if not inside:
                start.append(("W", "Warm without opening chat"))
            start.append(("Esc", "Return to GPUs"))
            groups = [("Model and windows", [("M", "Switch model"), ("I", "Choose shared windows"),
                                             ("F5", "Set an exact window count and keep your tuning")]),
                      ("Limits", [("F2", "Context limit in tokens per window"), ("F3", "Concurrent GPU requests"),
                                  ("F4", "Idle timeout in minutes · 0 turns it off"),
                                  ("F6", "Reply tokens per call, including thinking and tools"),
                                  ("E", "Jump to the limits")]),
                      ("Fine-tune", [("T", "Show or hide fine-tuning"), ("← →", "Change the focused value"),
                                     ("Space", "Set focused option"), ("V / click", "Choose a tuning value"),
                                     ("U", "Reset to the fitted start for this GPU and model")]),
                      ("Presets", [("1–9", "Choose a preset, then change any setting"), ("P", "Next preset")]),
                      ("Start", start),
                      ("Accounts, stop and reset", [("C", "Switch Colab account"), *stops]),
                      ("Move", move), ("Window", window_keys)]
        else:
            rent = ([("B", "ToolsEnabled GPU Rentals (Vendors: Nebius, Vast.ai Secure Cloud)")]
                    if self.state.get("nebius_picker") else [])
            groups = [("Choose", [("1–7", "Select a GPU"),
                                  ("Enter", "Set up the GPU (it starts when you confirm); a race sets up each GPU first"),
                                  ("A", "Attach to a GPU that is already running")]),
                      ("Race", [("Space", "Add the focused GPU to the race, or take it out"), ("F", "Race the fastest three · again to clear")]),
                      ("Accounts and rentals", [("C", "Switch Colab account, or stop a Colab runtime"),
                                                ("P", "Refresh live Colab usage in CU/hour"), *rent]),
                      ("Stop and reset", stops),
                      ("Move", move),
                      ("Window", [*window_keys, ("Esc", "Close Instance Manager" if inside else "Quit")])]
        return [(title, rows) for title, rows in groups if rows]

    def help(self, setup):
        self.header(2 if setup else 1)
        p = self.paint
        self.pair(p("Keyboard shortcuts", "ink", True), p("" if host_theme() else self.theme_label(), "dim"), "base")
        groups = self.help_groups(setup)
        entries = [row for _, rows in groups for row in rows]
        position = self.state.get("help_index",0) % len(entries)
        self.state["help_count"] = len(entries)
        # With room, the group name sits beside its first key; otherwise it gets a row of its own. Only keys
        # take focus, so the count and the browse keys match the keys.
        side = max(cells(title) for title, _ in groups) + 3 if self.room >= 96 else 0
        lines, at, count = [], 0, 0
        for title, rows in groups:
            if not side:
                lines.append((title, -1, None))
            for entry in rows:
                if count == position:
                    at = len(lines)
                lines.append((title, count, entry))
                count += 1
        shown = ""
        for _, (title, index, entry) in window(lines, at, max(1,self.rows-5)):
            if entry is None:
                self.row(p(title, "teal", True), "panel")
                continue
            on = index == position
            key, desc = entry
            lead = p(fit(title if title != shown else "", side), "teal", True) if side else "  "
            shown = title
            self.row(lead+p(fit(key,12),"blue",True)+p(fit(desc,self.room-12-max(side,2)),"ink" if on else "body",on),
                     "focus" if on else "panel","blue" if on else None)
            self.bind("help:"+str(index),anchor=on)
        self.pair(p("↑↓ / wheel   Browse keys", "dim"),p(f"{position+1} / {len(entries)}","teal"),"base")
        self.footer("Esc   Return", ["?  Close help"])
        return self.frame(self.cols, self.rows)

    def select(self, cards, account, slots, desk, attached, race, reuse):
        p, w = self.paint, self.room
        spare = self.rows - len(cards) - len(attached) - 2  # column heading and action
        compact = spare < 6
        if not compact:
            self.header(1)
        roomy = self.rows >= 26
        ready = self.state["status_loaded"]
        inside = in_host()
        theme = "D  Theme · " + self.theme_label()
        provider = self.state.get("nebius_picker")
        # With room to spare each provider gets its own row, with the keys that act on it at the end of
        # that row. Smaller panes keep the one-line strip.
        grid = w >= 92 and self.rows >= 28 + len(attached)
        heading = p("Choose a GPU", "ink", True)
        if provider and not grid:
            heading += p("    B  GPU Rentals", "teal", True)
        own_theme = () if host_theme() else (theme + "    ?  Keys","D  Theme    ?  Keys","D  Theme  ?")
        hints = next((s for s in (*own_theme,"?  Keys","?")
                      if cells(heading)+cells(s)+2 <= w),"")
        if compact or cells(heading)>w:
            heading = p("GPU", "ink", True)
            if provider and w>=25:
                heading += p("   B  GPU Rentals", "teal", True)
            elif provider and w>=21:
                heading += p("   B  Rentals", "teal", True)
            hints = next((s for s in (*own_theme[1:],"?  Keys","?")
                          if cells(heading)+cells(s)+2 <= w),"")
        if not compact or spare>=2:
            self.pair(heading, p(hints,"dim"), "base")
            if provider and not grid:
                self.links(("B  GPU Rentals","b"),("B  Rentals","b"))
            self.links(("D  Theme","d"),("?  Keys","?"),("?","?"))
        if roomy:
            self.gap()
        def chip(name, status, tone):
            return p(name + "  ", "body", True) + p(status, tone)
        failed = (self.state.get("status") or {}).get("ok") is False
        def cloud(sn, with_acct=False):
            slot = slots[sn]
            label, tone = "Idle" if ready else "Unknown" if failed else "Checking", "dim"
            if slot.get("launch_active"):
                label, tone = "Starting", "warn"
            elif slot.get("active"):
                label = str(slot.get("target") or "GPU").upper()
                acct_tag = f" [{slot['profile']}]" if with_acct and slot.get("profile") else ""
                if slot.get("allocated_only"):
                    label, tone = label + " held" + acct_tag, "warn"
                elif slot.get("reconnecting"):
                    label, tone = label + " reconnecting", "warn"
                elif slot.get("healthy"):
                    used = slot_use(slot.get("bound_window_count"), slot.get("instance_slots"))
                    label, tone = label + " live" + acct_tag + (f" · {used[0]}/{used[1]} in use" if used else ""), "good"
                else:
                    label, tone = "Unavailable", "bad"
            return chip(f"Colab {sn}", label, tone)
        live = desk.get("healthy")
        # Slot use on the Desktop: requests it is running now out of its slots; when the server gives no
        # reading, how many windows hold it. Nothing is shown when neither is known.
        holders = [h for h in (desk.get("bound_windows") or []) if isinstance(h, dict)]
        d_use, d_word = (slot_use(desk.get("busy_slots"), desk.get("max_slots")) if live else None), "in use"
        if live and d_use is None and holders:
            d_use = slot_use(len(holders), desk.get("instance_slots"))
        d_full = bool(d_use and d_use[0] >= d_use[1])
        d_state = ("Live" if live else "Unknown" if desk.get("status_unavailable") else
                   "On demand" if ready or live is False else "Unknown" if failed else "Checking")
        d_tone = "warn" if d_full else "good" if live else "dim"
        local = chip("Desktop", f"Live · {d_use[0]}/{d_use[1]} {d_word}" if d_use else d_state, d_tone)
        try:
            waiting = int(desk.get("queued_requests") or 0)
        except (TypeError, ValueError):
            waiting = 0
        # One pool: Desktop, every Colab slot, every rental. Empty Colab places read "Not started".
        nums = sorted(n for n in slots if isinstance(n, int) and n > 0)
        filled = [n for n in nums if slots[n].get("active") or slots[n].get("launch_active")]
        unfilled = [n for n in nums if n not in filled]
        empty = "Not started" if ready else "Unknown" if failed else "Checking"
        rentals = [r for r in (self.state.get("rentals") or []) if isinstance(r, dict)]
        def rented(r):
            return chip(str(r.get("vendor") or "Rental"), f"{r.get('gpu') or 'GPU'} {r.get('status') or 'rented'}",
                        "good" if r.get("live") else "warn")
        vendor_open = [chip("Rentals", "none rented", "dim")] if provider and not rentals else []
        def flow(items, width=None):
            width = w if width is None else width
            sep, out, cur = p("   │   ", "rule"), [], []
            for item in items:
                if cur and cells(sep.join(cur + [item])) > width:
                    out.append(sep.join(cur))
                    cur = []
                cur.append(item)
            return out + ([sep.join(cur)] if cur else [])
        show_pool = self.rows >= 16 + len(attached)
        if show_pool and not grid:
            budget = 1 + max(0, (self.rows - 22 - len(attached)) // 4)
            # Every open slot stays on screen: neighbours that are all open share one chip (Colab 3–8  Open).
            open_chips = [chip(f"Colab {run[0]}–{run[-1]}" if len(run) > 1 else f"Colab {run[0]}", empty, "dim")
                          for run in slot_runs(unfilled)]
            lines = flow([local, *(cloud(n, True) for n in filled), *open_chips,
                          *(rented(r) for r in rentals), *vendor_open])
            if len(lines) > budget:
                summary = [chip("Colab", f"{len(unfilled)} of {len(nums)} open", "dim")] if unfilled else []
                lines = flow([local, *(cloud(n) for n in filled), *summary, *(rented(r) for r in rentals), *vendor_open])
            for line in lines[:budget]:
                self.row(line, "raised")
            if vendor_open:
                self.links(("Rentals  none rented", "b"))
            if d_use and self.rows >= 28 + len(attached):
                # Who is on the Desktop: one cell per slot, then the count, anyone waiting, and the holders.
                used, total = d_use
                tone = "warn" if d_full else "good"
                gauge = p("█" * used, tone) + p("─" * (total - used), "rule") + "  " if total <= 16 and w >= 60 else ""
                left = p("Desktop slots  " if w >= 48 else "Slots  ", "body") + gauge + p(f"{used} of {total} {d_word}", "ink", True)
                if waiting > 0:
                    left += p(f" · {waiting} waiting", "warn")
                lead_in = "Held by  " if w >= 90 else ""
                names = holder_list(holder_groups(holders), w - cells(left) - cells(lead_in) - 3)
                self.row(join(left, p(lead_in, "dim") + p(names, "body"), w, 2) if names else left, "raised")
        accounts = [a for a in (self.state.get("colab_accounts") or []) if isinstance(a, dict) and a.get("key")]
        def acct(a):
            if a.get("authenticated") is False:
                return p(str(a["key"]) + " ", "body", True) + p("sign in", "warn")
            bal = a.get("balance_cu")
            gpus = a.get("eligible_gpus") or []
            text = (f"{bal:,.1f} CU" if isinstance(bal, (int, float)) and bal >= 10 else
                    "free T4" if gpus == ["T4"] else f"{bal or 0:.1f} CU")
            run = int(a.get("running") or 0)
            text += f" · {run} running" if run else ""
            return p(str(a["key"]) + " ", "body", True) + p(text, "teal" if isinstance(bal, (int, float)) and bal >= 10 else "dim")
        pick_mode = str(account.get("profile_mode") or "auto")
        pick_note = "Auto picks per GPU" if pick_mode == "auto" else f"Using {pick_mode}"
        if accounts and self.rows >= 18 + len(attached) and not grid:
            row = p("Colab accounts   ", "body") + p("   │   ", "rule").join(acct(a) for a in accounts)
            if cells(row) + cells(pick_note) + 2 <= w:
                self.pair(row, p(pick_note, "dim"), "raised")
            elif cells(row) <= w:
                self.row(row, "raised")
        measured = next((c for c in cards if c["price"].get("live_now")),None)
        quote = measured["price"] if measured else None
        quote = quote or next((c["price"] for c in cards if c["id"]!="desktop"),{})
        hourly = quote.get("account_rate")
        checking = self.state.get("price_loading",False)
        name = quote.get("profile") or account.get("profile") or account.get("profile_mode") or ""
        ext_n = int(quote.get("external_count") or 0)
        switch = "C  Switch account" if w >= 56 else "C  Account" if w >= 34 else "C"
        if hourly is not None:
            shared_gpus = "+".join(quote.get("active_targets") or []) if quote.get("reason") == "shared" else ""
            base_reading = f"{hourly:.2f} CU/h"
            full_reading = f"{base_reading} ({shared_gpus})" if shared_gpus else base_reading
            reading = full_reading if cells("Colab "+name+"  "+full_reading)+cells(switch)+2<=w else base_reading
            who = next((label for label in ("Colab "+name+"   Usage  ","Colab "+name+"  ","Colab  ","")
                        if cells(label)+cells(reading)+cells(switch)+2<=w),"")
            info = p(who,"body") + p(reading,"teal",True)
            balance = quote.get("balance")
            if balance is not None:
                extra = f"  ·  {balance:,.1f} CU left"
                if cells(info) + cells(extra) + cells(switch) + 2 <= w:
                    info += p(extra,"body")
            if hourly == 0 and quote.get("other_burning"):
                ob = quote["other_burning"][0]
                ob_g = f" ({'+'.join(ob['active_targets'])})" if ob.get("active_targets") else ""
                ob_full = f"  ·  {ob['profile']} active {ob['rate_cu_hr']:.2f} CU/h{ob_g}"
                ob_short = f"  ·  {ob['profile']} active {ob['rate_cu_hr']:.2f} CU/h"
                if cells(info) + cells(ob_full) + cells(switch) + 2 <= w:
                    info += p(ob_full, "warn")
                elif cells(info) + cells(ob_short) + cells(switch) + 2 <= w:
                    info += p(ob_short, "warn")
        elif checking:
            info = p("Checking Colab usage…" if w>=35 else "Checking…","body")
        elif account.get("authenticated") is False:
            info = p("Colab sign-in required","warn")
        else:
            info = p("Colab usage unavailable" if w>=35 else "No reading","warn")
        if spare>=1 and not grid:
            self.pair(info, p(switch, "blue", True), "raised")
            self.links((switch,"c"))
        if not grid and ((compact and spare>=3) or self.rows >= 15 + len(attached)):
            stamp = quote.get("checked")
            refresh = ("P  Refresh" if not checking else "Checking…") if w >= 35 else "P"
            explain_tone = "dim"
            if checking and hourly is None:
                explain = "Waiting for Colab" if w>=30 else "Checking"
            elif ext_n > 0:
                explain_tone = "warn"
                ext_g = "+".join(quote.get("external_targets") or [])
                ext_tag = f" ({ext_g})" if ext_g else ""
                loc_slots = quote.get("local_slots") or []
                several = "" if ext_n == 1 else "s"
                if not loc_slots:
                    cands = (
                        f"—  {ext_n} Colab runtime{several} started elsewhere on {name}{ext_tag} · C  Manage",
                        f"—  {ext_n} started elsewhere on {name}{ext_tag} · C  Manage",
                        f"—  {ext_n} started elsewhere{ext_tag} · C  Manage",
                        f"—  {ext_n} started elsewhere{ext_tag}",
                        f"—  {ext_n} elsewhere",
                    )
                else:
                    loc_full = "+".join(f"Colab {sn} {g}" for sn, g in loc_slots)
                    loc_short = "+".join(f"#{sn} {g}" for sn, g in loc_slots)
                    cands = (
                        f"—  {loc_full} here + {ext_n} started elsewhere{ext_tag} · C  Manage",
                        f"—  {loc_short} here + {ext_n} elsewhere{ext_tag} · C  Manage",
                        f"—  {len(loc_slots)} here + {ext_n} elsewhere{ext_tag}",
                        f"—  {len(loc_slots)} here + {ext_n} elsewhere",
                    )
                explain = next((c for c in cands if cells(c) + cells(refresh) + 2 <= w), cands[-1])
            elif w>=53:
                explain = {"idle":"—  Rates appear after a GPU starts", "shared":"—  Only combined usage is available",
                           "unmatched":"—  Waiting for GPU details", "unassigned":"—  No quote for an unassigned GPU",
                           "measured":"—  No quote for an unassigned GPU",
                           "stale":"Reading expired"}.get(quote.get("reason"),"No current usage reading")
            else:
                explain = {"idle":"—  Rate after start", "shared":"—  Combined usage",
                           "unmatched":"—  GPU unknown","stale":"Reading expired"}.get(
                               quote.get("reason"),"Usage unavailable")
                if measured:
                    explain = measured["id"].upper()+"  Live rate"
                elif hourly is None and not checking and w>=22:
                    explain = "P  Refresh" if w<35 else "Refresh to retry"
                    if w<35:
                        refresh = ""
            extra = f"  ·  {stamp} UTC" if stamp else ""
            if cells(explain)+cells(extra)+cells(refresh)+2 <= w:
                explain += extra
            self.pair(p(explain,explain_tone),p(refresh,"blue",True),"raised")
            self.links((refresh or "P  Refresh","p"))
            if ext_n > 0 and "C  Manage" in explain:
                self.links(("C  Manage", "c"))
        if grid:
            # One row per provider: its name, what is running on it, and the key that acts on it.
            label_w = 12
            room = w - label_w
            def provider_row(label, body, key="", action="", tone="blue"):
                right = p(key, tone, tone != "dim") if key else ""
                spare_cells = room - (cells(right) + 2 if right else 0)
                if cells(body) > spare_cells:
                    body = p(fit(ANSI.sub("", body), max(0, spare_cells)).rstrip(), "body")
                self.row(join(p(fit(label, label_w), "body", True) + body, right, w, 2), "raised")
                if key and action:
                    self.links((key, action))
            stop = "X  Stop" if live else ""
            if d_use:
                used, total = d_use
                body = (p("█" * used, "warn" if d_full else "good") + p("─" * (total - used), "rule") + "  "
                        if total <= 16 else "") + p(f"{used} of {total} slots {d_word}", "ink", True)
                if waiting > 0:
                    body += p(f" · {waiting} waiting", "warn")
                lead_in = "     Held by  "
                names = holder_list(holder_groups(holders), room - cells(body) - cells(lead_in) - cells(stop) - 2)
                if names:
                    body += p(lead_in, "dim") + p(names, "body")
            else:
                body = p("Off · starts on demand" if d_state == "On demand" else d_state, d_tone)
            provider_row("Desktop", body, stop, "x", "dim")
            stop = "S  Stop" if filled else ""
            if not ready or not nums:
                colab = [p(empty if nums else "No slots", "dim")]
            else:
                elsewhere = max(0, sum(int(a.get("running") or 0) for a in accounts) - len(filled))
                rest = ("No more can start" if not unfilled else
                        f"{len(unfilled)} more can start" if filled else
                        f"None started here · {elsewhere} running elsewhere" if elsewhere else "No Colab GPU running")
                # Every running GPU stays on screen: the account tag goes first, then the row takes another line.
                budget = 1 + max(0, (self.rows - 30 - len(attached)) // 4)
                colab = flow([*(cloud(n, True) for n in filled), p(rest, "dim")], room - cells(stop) - 2)
                if len(colab) > budget:
                    colab = flow([*(cloud(n) for n in filled), p(rest, "dim")], room - cells(stop) - 2)
            for i, body in enumerate(colab):
                provider_row("Colab" if i == 0 else "", body, stop if i == 0 else "", "s", "dim")
            if accounts:
                row = p("Accounts   ", "dim") + p("   │   ", "rule").join(acct(a) for a in accounts)
                if cells(row) + cells(pick_note) + 2 <= room:
                    provider_row("", join(row, p(pick_note, "dim"), room, 2))
                elif cells(row) <= room:
                    provider_row("", row)
            who = p(f"Using account {name}   " if name else "Using   ", "body")
            if hourly is not None:
                shared_gpus = "+".join(quote.get("active_targets") or []) if quote.get("reason") == "shared" else ""
                use = who + p(f"{hourly:.2f} CU/h" + (f" ({shared_gpus})" if shared_gpus else "") + " now", "teal", True)
                if quote.get("balance") is not None:
                    use += p(f"  ·  {quote['balance']:,.1f} CU left", "body")
                if hourly == 0 and quote.get("other_burning"):
                    ob = quote["other_burning"][0]
                    ob_g = f" ({'+'.join(ob['active_targets'])})" if ob.get("active_targets") else ""
                    use += p(f"  ·  {ob['profile']} active {ob['rate_cu_hr']:.2f} CU/h{ob_g}", "warn")
            elif checking:
                use = who + p("Checking Colab usage…", "body")
            elif account.get("authenticated") is False:
                use = who + p("Colab sign-in required", "warn")
            else:
                use = who + p("Colab usage unavailable", "warn")
            provider_row("", use, "C  Accounts and runtimes" if ext_n > 0 else "C  Switch account", "c")
            if checking and hourly is None:
                note, note_tone = "Waiting for Colab", "dim"
            elif ext_n > 0:
                ext_g = "+".join(quote.get("external_targets") or [])
                note = (f"{ext_n} Colab runtime{'' if ext_n == 1 else 's'} started elsewhere"
                        + (f" on {name}" if name else "") + (f" ({ext_g})" if ext_g else ""))
                note_tone = "warn"
            elif measured:
                note, note_tone = "Live rate for " + measured["id"].upper(), "dim"
            else:
                note = {"idle":"Rates appear after a GPU starts", "shared":"Only combined usage is available",
                        "unmatched":"Waiting for GPU details", "unassigned":"No quote for an unassigned GPU",
                        "measured":"No quote for an unassigned GPU",
                        "stale":"Reading expired"}.get(quote.get("reason"),"No current usage reading")
                note_tone = "dim"
            stamp = quote.get("checked")
            if not (checking and hourly is None):
                if note == "No current usage reading" and not stamp:
                    note = "Refresh to read Colab usage again"
                provider_row("", p(note, note_tone) + (p(f"  ·  checked {stamp} UTC", "dim") if stamp else ""),
                             "P  Refresh", "p")
            if provider or rentals:
                rent = flow([rented(r) for r in rentals], room - 16)[:2] if rentals else [
                    p("Vast  ·  Nebius", "body") + p("   none rented", "dim")]
                for i, body in enumerate(rent):
                    provider_row("Rentals" if i == 0 else "", body, "B  GPU Rentals" if provider and i == 0 else "", "b")
        for a in attached:
            if a.get("te_orch") or a.get("full"):
                continue
            key = "attach:" + str(a["slot"])
            gpu, free = str(a["target"]).upper(), int(a.get("free_instance_slots") or 0)
            total = int(a.get("instance_slots") or 0)
            use = (f"{max(0, total - free)} of {total} slots in use" if total >= free and total > 0
                   else f"{free} slot{'' if free == 1 else 's'} to spare")
            label = next((s for s in (f"Attach to Colab {a['slot']}  ·  {gpu}  ·  {use}",
                                      f"Attach #{a['slot']} · {gpu} · {use}", f"Attach #{a['slot']} {gpu}")
                          if cells(s)+2<=w),f"#{a['slot']} {gpu}")
            self.pair(p(("▸ " if self.focus == key else "  ") + label, "good", True),
                      p(("Enter  →  TEHarness" if inside else "Enter  →  TESolo") if self.focus == key else "A  Attach", "body"),
                      "focus" if self.focus == key else "good_bg")
            self.bind("focus:"+key,anchor=self.focus==key)
        if roomy:
            self.gap()
        # All columns are measured before painting. Higher widths gain comparison bars.
        full = w >= 104
        width = 0 if w < 82 else min(18, w-75)
        def metrics(name, vram, ram, speed, units, price, *, header=False, pct=0):
            tail = ""
            def col(value, n, color="body"):
                return p(fit(value,n,right=True), "dim" if header else color, not header and color == "teal")
            if w >= 40:
                tail += col(vram, 7)
            if w >= 69:
                tail += col(ram, 8)
            if width:
                tail += "   " + (" " * width if header else self.meter(pct, width))
            if w >= 51:
                tail += col(speed, 11, "teal")
            tail += col(units, 10 if w>=36 else 7 if w>=23 else 5, "ink")
            if w >= 64:
                tail += col(price, 10, "teal" if price=="Live" else "warn" if price=="Denied" else "dim")
            if cells(name)+cells(tail)+1>w:
                name = p(fit(ANSI.sub("",name), w-cells(tail)-1).rstrip(),"body")
            return join(name, tail, w)
        available=max(1,self.rows-len(self.lines)-2)
        focus_index=next((i for i,c in enumerate(cards) if self.focus=="hw:"+c["id"]),0)
        visible=window(cards,focus_index,available)
        column = ("      GPU" if w>=23 else "GPU") if len(visible)==len(cards) else (
            f"GPU  {visible[0][0]+1}–{visible[-1][0]+1}/{len(cards)}")
        self.row(metrics(p(column, "dim", True), "VRAM", "RAM", "Est tok/s", "CU/h", "Status", header=True), "base")
        _unmeasured_engs = ("transformers-packed", "transformers-mixed")
        private_preview = (desk.get("inference_engine","gguf") in _unmeasured_engs or
                           self.params.get("inference_engine","gguf") in _unmeasured_engs)
        peak = max((c["speed"] or 0 for c in cards if not (private_preview and c["id"]=="desktop")), default=1) or 1
        selected = next((c for c in cards if c["id"]==self.target),cards[0])
        for index,c in visible:
            i=index+1
            tid = c["id"]
            focus = self.focus == "hw:" + tid
            checked = tid in race
            hue = "pink" if tid == "desktop" else "blue"
            prefix = "▸ " if focus else "  "
            key = p(prefix + f"[{i}] ", hue, True)
            gpu = DEVICES[tid]
            if w < 57:
                gpu = {"t4":"T4","l4":"L4","g4":"G4","h100":"H100"}.get(tid,gpu)
            if w < 25:
                gpu = {"desktop":"Local GPU","a100":"A100 80G","a100-40":"A100 40G"}.get(tid,gpu)
            if w < 21:
                key = p(("▸" if focus else " ")+f"{i} ",hue,True)
                gpu = {"desktop":"Local","a100":"A100 80","a100-40":"A100 40"}.get(tid,gpu)
            title = key + p(gpu, "ink" if focus else "body", focus)
            if checked:
                title += p(" ✓", "good", True)
            elif c["price"]["eligible"] is False:
                title += p(" ×", "warn", True)
            elif full:
                title += p("  local" if tid == "desktop" else "  cloud", "dim")
            r = c["price"]
            cu = ("0" if tid=="desktop" else f"{r['rate_cu_hr']:.2f}" if r.get("live_now")
                  else "…" if checking and not r.get("checked") else "—")
            rate_state = ("Local" if tid=="desktop" else "Live" if r.get("live_now") else
                          "Checking" if checking and not r.get("checked") else
                          {True:"Eligible",False:"Denied"}.get(r.get("eligible"),"Unknown"))
            speed = None if private_preview and tid=="desktop" else c["speed"]
            line = metrics(title, f"{c['vram_gib']:.0f}G", f"{c['ram_gib']:.0f}G",
                           "—" if speed is None else "~" + str(speed), cu, rate_state, pct=100*(speed or 0)/peak)
            self.row(line, "focus" if focus else "panel", hue if focus else None)
            self.bind("focus:hw:"+tid,anchor=focus)
        if roomy:
            self.gap()
        n = len(race)
        if self.focus.startswith("attach:"):
            label, tip = "Attach", "Use the running model and shared weights."
        elif n:
            label = f"Race {n} GPUs" if n > 1 else "Set up " + race[0].upper()
            tip = ("First available GPU wins, then you set it up. The others are released." if n > 1
                   else "Choose model and settings first. No GPU is requested yet.")
        elif self.target == "desktop" and live:
            label, tip = "Set up", "Running now   ·   Enter shows its settings before you join"
        elif self.target == "desktop":
            label, tip = "Set up", "Local compute   ·   No Colab units"
        elif reuse is not None:
            label, tip = "Set up", f"Reuse Colab {reuse}   ·   No new allocation"
        else:
            label, tip = "Set up", "Choose model and settings first. The GPU starts when you confirm."
        if n and any(c["price"]["eligible"] is False for c in cards if c["id"] in race):
            tip = "An account restriction affects this race. C switches accounts."
        if not n and selected["price"]["eligible"] is False:
            tip = "Marked ineligible for this account. C switches accounts."
        summary = "Race   " + "  +  ".join(k.upper() for k in race) if n else self.device
        if self.focus.startswith("attach:"):
            summary = "Colab " + self.focus.split(":")[-1]
        if self.rows - len(self.lines) >= 6:
            self.rule()
        if self.rows - len(self.lines) >= 2:
            if self.toast and self.rows-len(self.lines)<5:
                self.row(p(fit(self.toast,w).rstrip(),"warn"),"warn_bg")
            else:
                self.pair(p(summary, "ink", True), p(selected["subtitle"] if not n else "Space  Toggle", "dim"))
        if self.rows - len(self.lines) >= 4:
            self.row(p(fit(self.toast or tip,w).rstrip(), "warn" if self.toast or selected["price"]["eligible"] is False else "body"))
        if self.rows - len(self.lines) >= 4:
            self.gap()
        # The key rows name what each key does to the row in focus. Space only shows where it does something.
        can_attach = (self.focus.startswith("attach:") or any(e["target"]==self.target for e in attached)
                      or (self.target=="desktop" and live and desk.get("free_instance_slots",0)))
        at = self.focus[3:] if self.focus.startswith("hw:") else ""
        if at and at != "desktop":
            space = "Space  Remove from race" if at in race else "Space  Add to race"
        else:
            space = "Space  Clear race" if at == "desktop" and n else ""
        new = "" if inside else "N  New window"
        def keys(options, right, tone="body"):
            left = next((s for s in options if cells(s) + cells(right) + (2 if right else 0) <= w), "")
            self.pair(p(left, tone), right, "base")
            self.links(("Space  Remove from race"," "),("Space  Add to race"," "),("Space  Clear race"," "),
                       ("Space  Race"," "),("F  Race fastest three","f"),("F  Fastest 3","f"),
                       ("R  Reset and recovery","r"),("R  Recovery","r"),("X  Stop Desktop","x"),("S  Stop Colab","s"),
                       ("N  New window","n"),("A  Attach to running GPU","a"),("A  Attach","a"),("?  All keys","?"))
        def some(*parts):
            return "    ".join(s for s in parts if s)
        if grid:
            if self.rows - len(self.lines) >= 2:
                attach = "A  Attach to running GPU" if can_attach else ""
                right = p(attach, "teal", True) + ("    " if attach and new else "") + p(new, "dim")
                keys([some(space, "F  Race fastest three", "R  Reset and recovery"),
                      some(space, "F  Race fastest three"), space], right)
        else:
            if self.rows - len(self.lines) >= 3:
                keys([some(space, "F  Race fastest three"), some(space and "Space  Race", "F  Fastest 3"),
                      space and "Space  Race"], p(new, "dim"))
            if self.rows - len(self.lines) >= 2:
                keys(["R  Recovery    X  Stop Desktop    S  Stop Colab", "R  Recovery"],
                     p("A  Attach", "teal", True) if can_attach else p("?  All keys","dim"), "dim")
        action = "Enter   " + label + "  →"
        if w<34:
            action="Enter "+{"Set up":"Setup"}.get(label,label)
        leave = "Close" if inside else "Quit"
        self.footer(action, [f"↑↓  1–7  Choose    Esc  {leave}", f"↑↓  Choose    Esc  {leave}",
                             f"?  Keys   Esc  {leave}", f"Esc  {leave}", "Esc"])
        return self.frame(self.cols,self.rows)

    def capacity(self, est):
        """Expose the four numeric controls on both setup and the live editor."""
        p, w = self.paint, self.room
        ctx, pool, slots, idle = limits(self.params)
        effective = int(est.get("effective_pool") or pool)
        ctx = min(ctx, effective) if effective else ctx
        windows = int(self.params.get("instance_slots") or 1)
        demand = windows * (1 + int(self.params.get("subagents") or 0))
        waiting = bool(slots and slots < demand)
        reply = reply_limit(self.params)
        metered = self.target != "desktop" and (idle == 0 or (idle or 0) > 15)
        stop = idle_label(idle)
        if metered:
            stop += " · Metered"
        elif idle == 0:
            stop += " · Until close"
        count = (f"{slots} · {demand-slots} may wait" if waiting else
                 f"{slots} request{'s' if slots != 1 else ''} at once")
        values = [
            ("Context limit", "Context", "Ctx", ["Unknown"] if not ctx else
             [f"{ctx:,} tokens / window", f"{tokens(ctx)} / window", f"{ctx:,} tokens", tokens(ctx)]),
            ("Concurrent slots", "Slots", "Req", [count, f"{slots} · queue" if waiting else
             f"{slots} request{'s' if slots != 1 else ''}", f"{slots} slots", str(slots)]),
            ("Idle timeout", "Idle", "Min", [stop, idle_label(idle), f"{idle}m" if idle else "Off"]),
            ("Reply limit", "Reply", "Out", [f"{tokens(reply)} / call", tokens(reply)] if reply else ["Auto"]),
        ]
        roles = ("warn" if pool > effective else "teal", "warn" if waiting else "ink",
                 "warn" if metered else "ink", "warn" if ctx and reply and reply >= ctx else "teal")
        fields = list(LIMIT_KEYS.items())
        if w < 46 and self.rows < 17 and w >= 21:
            summary = (("Ctx",tokens(ctx)),("Slots",str(slots)),("Idle",f"{idle}m" if idle else "Off"),
                       ("Reply",tokens(reply) if reply else "Auto"))
            for offset in (0,2):
                parts = []
                spans = ((w-1)//2, w//2)
                for i,span in enumerate(spans,offset):
                    key,field = fields[i]
                    short,number = summary[i]
                    name = next((key+" "+tag for tag in (short,values[i][2])
                                 if 4+cells(tag)+cells(number)<=span),key)
                    on = self.focus == field
                    if cells(number)>span-3:
                        number = number.replace(",","")
                    if cells(number)>span-3:
                        number = fit(number,span-4)+"…"
                    parts.append(self.bg["focus" if on else "raised"]+
                                 p(fit(name,max(2,span-cells(number))),"blue",True)+p(number,roles[i],True))
                self.row((self.bg["raised"]+p("│","rule")).join(parts),"raised")
                self.bind(fields[offset][0],0,spans[0],anchor=self.focus==fields[offset][1])
                self.bind(fields[offset+1][0],spans[0]+1,spans[1],anchor=self.focus==fields[offset+1][1])
            return
        if w >= 74:
            extra = w - 74
            spans = [18 + int(extra*.4), 21 + int(extra*.24), 17 + int(extra*.2)]
            spans.append(w - 3 - sum(spans))
        elif w >= 46:
            spans = [int(w*.29), int(w*.23), int(w*.21)]
            spans.append(w - 3 - sum(spans))
        else:
            spans = [(w-1)//2, w//2]
        for offset in range(0, len(fields), len(spans)):
            for detail in (False, True):
                parts = []
                for i,span in enumerate(spans, offset):
                    key,field = fields[i]
                    on = self.focus == field
                    space = max(1,span-2)
                    choices = values[i][3] if detail else values[i][:3]
                    room = space if detail else max(0, space - 3)
                    tail = " "
                    if not detail and room + 1 == cells(choices[0]):
                        room += 1
                        tail = ""
                    text = next((s for s in choices if cells(s) <= room), choices[-1])
                    if detail:
                        value = p(fit(text,space),roles[i],True)
                    else:
                        value = p(key+" ", "blue", True) + p(fit(text,room),"ink" if on else "body",on)
                    parts.append(self.bg["focus" if on else "raised"]+" "+value+tail)
                self.row((self.bg["raised"]+p("│","rule")).join(parts),"raised")
                start = 0
                for span,(key,field) in zip(spans,fields[offset:]):
                    self.bind(key,start,span,anchor=self.focus==field)
                    start += span + 1

    def configure(self, presets, active, options, controls, est, flash, compatible, price, reuse, model_families=None):
        p, w, f = self.paint, self.room, self.focus
        live = self.state.get("editor")
        controls = [(k,v) for k,v in controls if k not in EDIT_KEYS.values()]
        editing = live and bool(controls)
        if live:
            self.heading("Fine-tune" if editing else "Model presets", "/preset")
        else:
            self.header(2)
        winner = self.state.get("race_winner") or {}
        slot = winner.get("slot") or reuse
        if self.state["winner_esc_confirm"] and winner:
            self.gap()
            self.row(p(f"Colab {slot} is still allocated", "warn", True), "warn_bg", "warn")
            self.row(p(self.device + "   ·   " + price["cost_short"], "ink"), "warn_bg")
            self.gap()
            for key, label in (("B","Stop the GPU and go back to the GPUs"),
                               ("S","Stop the GPU and close" if in_host() else "Stop the GPU and quit"),
                               ("K","Load the fitted start"), ("Esc","Stay in setup")):
                self.row(p(fit(key,6),"blue",True) + p(label))
            self.bind("ESC")
            self.gap()
            return self.frame(self.cols,self.rows)
        local = self.target == "desktop"
        name = ("Desktop " if local else "Colab ") + self.device
        title = "Selected " + name
        race = self.state.get("race_setup") if self.state.get("preconfig_editing") else None
        if race:
            title = f"Race {race['at']+1} of {len(race['order'])}   ·   {name}"
        rate = "Local  ·  0 CU/h" if local else price["cost_wide"]
        if slot:
            title += f"   ·   Reuse slot {slot}"
        if local and not live:
            attached = int(((self.state.get("status") or {}).get("desktop") or {}).get("bound_window_count") or 0)
            if attached:
                rate = f"{attached} attached · 0 CU/h"
        if live:
            title = live["route"] + "   ·   " + self.device
            rate = f"{live['bound']} attached" + ("   ·   No new GPU" if w>=60 else "")
            if not local and price.get("live_now"):
                rate = price["cost_short"] + " · Live"
        elif not local and (self.state.get("cu_syncing") or (self.state.get("price_loading") and not price.get("checked"))):
            rate = "Syncing CU/h from Google…" if self.state.get("cu_syncing") and w >= 56 else "Checking CU/h…"
        if not local and cells(title)+cells(rate)+2 > w:
            title = self.device
            if not price.get("live_now") and price.get("account_rate") is not None:
                rate = f"Account {price['account_rate']:.2f} CU/h"
        tight = self.rows <= 15
        if tight:
            self.lines.clear()
            self.hits.clear()
            self.pair(p(self.device, "pink" if local else "blue", True),p("/preset" if live else "Setup", "body"),"raised")
        else:
            who = str(price.get("profile") or "").strip()
            account_key = "" if local or live else (f"C  Account · {who}" if who else "C  Colab account")
            if account_key and cells(title) + cells(rate) + cells(account_key) + 6 > w:
                account_key = "C  Account" if cells(title) + cells(rate) + 16 <= w else ""
            self.pair(p(title, "pink" if local else "blue", True),
                      p(rate, "body") + (p("    " + account_key, "blue", True) if account_key else ""), "base")
            if account_key:
                self.links((account_key, "c"))
        roomy = self.rows >= 31
        if roomy:
            self.gap()
        cur = int(self.params.get("instance_slots") or 1)
        orch_offered = False
        # TE Orch has no options (owner, 2026-12-26): only the Windows row stays, to leave it again.
        orch_only = (os.getenv("TE_IM_FOR_TEHARNESS") == "1" and not live and cur == 1 and bool(self.state.get("te_orch")))
        def option(text, on, back):
            return self.badge(text, "button" if on else back, "button_ink" if on else "dim", back)
        for key, label in ((("step:instance_slots","I  Windows"),) if orch_only else
                           (("step:model","M  Model"), ("step:instance_slots","I  Windows"))):
            shade = "focus" if f == key or (key == "step:instance_slots" and f == "ctrl:instance_slots") else "panel"
            if editing:
                label = label[3:]
            prefix = p(fit(label, 14 if w >= 55 else 11), "blue", True)
            if key == "step:model":
                active_mf = str(self.params.get("model_family") or ("qwen3.8-flash-next" if flash else "qwen4-35b-base")).strip().lower()
                if model_families:
                    fams = tuple(str(x).strip().lower() for x in model_families if str(x).strip())
                else:
                    fams = ("qwen4-35b-base", "qwen3.8-flash-next", "deepseek-v4.1-flash")
                if active_mf not in fams:
                    fams = fams + (active_mf,)
                if w < 24:
                    prefix = p("M  " if not editing else "", "blue", True)
                _tiers = (
                    {
                        "muse-glimmer-1.5": "Muse Glimmer 1.5",
                        "qwen4-35b-fast": "Qwen4 TEQ1",
                        "qwen4-35b-base": "Qwen4 Base",
                        "qwen3.8-flash-next": "Qwen3.8 Flash-Next",
                        "deepseek-v4.1-flash": "DeepSeek 4.1",
                    },
                    {
                        "muse-glimmer-1.5": "Muse 1.5",
                        "qwen4-35b-fast": "Qwen4 TEQ1",
                        "qwen4-35b-base": "Qwen4 Base",
                        "qwen3.8-flash-next": "Flash-Next",
                        "deepseek-v4.1-flash": "DeepSeek 4.1",
                    },
                    {
                        "muse-glimmer-1.5": "Muse 1.5",
                        "qwen4-35b-fast": "TEQ1",
                        "qwen4-35b-base": "Qwen4 Base",
                        "qwen3.8-flash-next": "Flash-Next",
                        "deepseek-v4.1-flash": "DS 4.1",
                    },
                    {
                        "muse-glimmer-1.5": "Muse",
                        "qwen4-35b-fast": "TEQ1",
                        "qwen4-35b-base": "Base GGUF",
                        "qwen3.8-flash-next": "Flash",
                        "deepseek-v4.1-flash": "DS4.1",
                    },
                    {
                        "muse-glimmer-1.5": "MG",
                        "qwen4-35b-fast": "TQ",
                        "qwen4-35b-base": "Base",
                        "qwen3.8-flash-next": "125B",
                        "deepseek-v4.1-flash": "DS",
                    },
                )
                _hints = {
                    "muse-glimmer-1.5": "Our quant · 1M",
                    "qwen4-35b-fast": "Our quant · 1M",
                    "qwen4-35b-base": "Stock GGUF · Vanilla",
                    "qwen3.8-flash-next": "125B selected",
                    "deepseek-v4.1-flash": "DeepSeek V4.1 · 1M",
                }
                hint = _hints.get(active_mf, active_mf)
                if not compatible and not model_families:
                    hint = "Flash needs 40G"
                model_labels = []
                for idx_t, tmap in enumerate(_tiers):
                    cand = [tmap.get(mf_id, mf_id) for mf_id in fams]
                    need = cells(prefix) + sum(cells(c) + 2 for c in cand) + max(0, len(cand) - 1)
                    reserve = (cells(hint) + 2) if (w >= 72 and idx_t <= 1) else 2
                    if need + reserve <= w or idx_t == len(_tiers) - 1:
                        model_labels = cand
                        break
                line = " ".join(option(cap, mf_id == active_mf, shade) for mf_id, cap in zip(fams, model_labels))
                if cells(prefix) + cells(line) + cells(hint) + 2 > w:
                    hint = ""
            else:
                options = sorted(set(options) | {cur})
                # TE Orch: one window with the whole GPU, offered where TEHarness takes the result.
                orch_offered = os.getenv("TE_IM_FOR_TEHARNESS") == "1" and not live
                orch_on = orch_offered and cur == 1 and bool(self.state.get("te_orch"))
                line = " ".join(option(str(n), n == cur and not orch_on, shade) for n in options)
                if orch_offered:
                    line += " " + option("TE Orch", orch_on, shade)
                pool = est.get("effective_pool",self.params.get("ctx"))
                hint = ((f"{tokens(pool)} shared pool" if cur > 1 else f"{tokens(pool)} token pool")
                        if pool else ("Shared GPU" if cur > 1 else "One window"))
                if est.get("independent"):
                    hint = f"{tokens(pool)} per slot"
                if orch_on:
                    hint = "TE Orch · whole GPU"
                if cells(line) + cells(prefix) + 5 > w:
                    line = p(f"‹  {cur}  ›","ink",True)
                tag = "F5 Custom" if cells(prefix + line) + cells(hint) + 13 <= w else "F5"
                line += p("   " + tag,"blue",True)
            self.pair(prefix + line, p(hint, "dim"), shade, "blue" if f == key else None)
            if not editing:
                if not live:
                    self.bind("focus:"+key,anchor=f==key)
                start = cells(prefix)
                labels = model_labels if key=="step:model" else list(map(str,options)) + (["TE Orch"] if orch_offered else [])
                for i,caption in enumerate(labels):
                    if "‹" in ANSI.sub("",line):
                        self.bind("LEFT" if live else "fewer",start,3)
                        self.bind("RIGHT" if live else "more",start+4,4)
                        break
                    length = cells(caption)+2
                    action = "model:"+str(i) if key=="step:model" else "windows:"+caption
                    self.bind(action,start,length)
                    start += length+1
            if key == "step:instance_slots":
                self.links((tag,"F5"))
        if orch_only:
            self.gap()
            self.row(p("TE Orch sets this GPU up by itself","ink",True))
            self.row(p("Model, memory and the number of agents follow from the GPU.","dim"))
            if self.toast and self.rows - len(self.lines) >= 4:
                self.gap()
                self.row(p(fit(self.toast,w).rstrip(),"warn"))
            cta = "Use in TEHarness"
            if self.state.get("preconfig_editing") and self.target != "desktop":
                race = self.state.get("race_setup")
                cta = "Start GPU" if not race else "Start race" if race["at"] + 1 >= len(race["order"]) else "Set up next GPU"
            self.footer("Enter   " + cta + "  →", ["I  Windows    Esc  Back to GPUs", "Esc  GPUs"])
            return self.frame(self.cols,self.rows)
        self.capacity(est)
        if roomy and self.rows >= 34:
            self.gap()
        if live:
            if live["bound"] > cur:
                changes = "new limit" if cur < live.get("active_windows", cur) else "window limit"
                self.pair(p(f"{live['bound']} attached · {changes} {cur}", "warn",True),
                          p(f"F5  Set {live['bound']} or more", "ink",True),"warn_bg","warn")
                self.links(("F5  Set","F5"))
            elif live["swap"]:
                self.row(p("Switch model on this GPU · shared reload", "warn", True),"warn_bg")
            else:
                affected = live["bound"]
                shared = f"Applies to {affected} windows" if affected > 1 else "On this GPU"
                self.pair(p("Running settings", "good"),p(shared,"dim"))
        # Leave launch, risk and memory readouts visible while scrolling either list.
        half = (len(controls)+1)//2
        columns = 2 if w >= 59 else 1
        total_ctrl = half if columns == 2 else len(controls)
        alerts = est.get("critical_warnings", []) + est.get("possible_warnings", [])
        extra = min(len(alerts), 2) if self.rows >= 27 else 0
        free = self.rows - len(self.lines) - (6 if tight else 7) - extra
        if not controls:
            n_tune = 0
        else:
            n_tune = min(total_ctrl, max(1, free - min(len(presets), max(1,free//2))))
        n_presets = min(len(presets), max(1, free - n_tune))
        anchor = next((i for i,(cp,_) in enumerate(presets) if f == "preset:" + cp["id"]), -1)
        if anchor < 0:
            anchor = next((i for i,(cp,_) in enumerate(presets) if cp["id"] == active), 0)
        self.nav["_page"] = n_presets
        visible = window(presets,anchor,n_presets)
        count = f"  {visible[0][0]+1}–{visible[-1][0]+1}/{len(presets)}" if visible and n_presets < len(presets) else ""
        def stats(ctx, speed, quality, vram, sub, reply, hdr=False):
            items = [(ctx,10,"body"), (speed,9,"teal"), (vram,8,"body")]
            if w >= 63:
                items.insert(2, (quality,9,"body"))
            if w >= 86:
                items.insert(1, (sub,9,"dim"))
            if w >= 73:
                items.insert(1,(reply,8,"teal"))
            if w < 54:
                items = [(ctx if w>=35 else "Ctx" if hdr else ctx,10 if w>=35 else 6,"body")]
            return "".join(p(fit(text, length, right=True),"dim" if hdr else role) for text,length,role in items)
        table_name = "Estimate" if editing else "Presets" if live else "P  Presets" if presets else ""
        if table_name:
            self.pair(p(table_name + count, "ink", True),
                      stats("Per window","Est t/s","Quality","VRAM","Workers","Reply",True), "raised")
        for i,(cp, cost) in visible:
            selected = cp["id"] == active
            focus = f == "preset:" + cp["id"]
            ctx = int(cost.get("per_instance_ctx") or cp.get("per_instance_ctx") or cp["ctx"])
            speed = cost["concurrent_inst_tps"] if cur > 1 else cost["solo_tps"]
            numbers = stats(tokens(ctx), "—" if speed is None else f"~{speed}",
                            "—" if cost.get("independent") else f"{cost['quality_pct']:.1f}%",
                            "—" if cost.get("independent") else f"{cost['vram_pct']:.0f}%",
                            cp["subagents"], tokens(reply_limit(cp)) if reply_limit(cp) else "—")
            prefix = "" if editing else ("▸ " if focus else "  ") + (f"[{i+1}] " if i < 9 else "    ")
            label = "These settings" if editing else str(cp["label"]).replace("3-Bit", "3b").split(" (")[0]
            marker = "" if editing else "● " if selected else "  "
            space = w - cells(numbers) - cells(prefix) - cells(marker) - 2
            item = p(prefix,"blue" if focus else "dim",focus) + p(marker,"good") + p(fit(label,space).rstrip(),"ink" if focus or selected else "body",focus)
            self.pair(item, numbers,"focus" if focus else "panel","blue" if focus else None)
            if not editing:
                self.bind("preset:"+cp["id"],anchor=focus)
        if roomy and self.rows-len(self.lines)-n_tune-extra > 8:
            self.gap()
        if live:
            chosen = presets[anchor][0]
            kv = str(chosen["kv_type"]).replace("f8_e4m3","FP8")
            if est.get("independent"):
                kv = "CPU"
            tune_title = "Fine-tune" if editing else "E  Fine-tune"
            hint = "↑↓  Move    ←→  Edit" if editing else f"{chosen['quant']}   ·   KV {kv}   ·   {chosen['subagents']} workers"
            self.pair(p(tune_title,"ink",True), p(hint,"body"),"raised")
        else:
            self.tuning_header(controls,active)
        if not editing:
            self.bind("e" if live else "t",anchor=f=="toggle:finetune")
        if controls:
            anchor = next((i for i, c in enumerate(controls) if c[0] == f),0) % total_ctrl
            cell_width = (w-3)//2 if columns == 2 else w
            def cell(index):
                if index >= len(controls):
                    return " " * cell_width
                key, raw = controls[index]
                focus = key == f
                label = CONTROLS[key[5:]]
                if key == "ctrl:ctx" and est.get("independent"):
                    label = "Slot context"
                value = str(raw).replace("⚡","").strip()
                if key in ("ctrl:depth","ctrl:spawn_depth"):
                    value = value.removeprefix("Depth ")
                length = cell_width - len(label) - 4
                if len(value) > length:
                    value = re.sub(r"\s*\([^)]*\)", "",value).strip()
                if key == "ctrl:engram" and flash:
                    label = "PLE"
                locked = ("[locked]" in value or
                          key in ("ctrl:child_comp","ctrl:spawn_depth") and not self.params.get("subagents"))
                if locked:
                    value = value.replace(" [locked]","").replace(" (Solo)","")
                text = p("▸ " if focus else "  ", "blue", True) + p(label, "ink" if focus else "dim", focus)
                if locked and cell_width>=cells(text)+10:
                    text += p(" off","dim")
                val = p(fit(value,cell_width-cells(text)-2,right=True),"blue" if focus else "body",focus) + " "
                return self.bg["focus" if focus else "panel"] + join(text,val,cell_width) + self.bg["panel"]
            for i,_ in window(range(total_ctrl),anchor,n_tune):
                self.row(cell(i) + (p(" │ ","rule") + cell(i+half) if columns == 2 else ""))
                for col in range(columns):
                    n = i+col*half
                    if n<len(controls):
                        ctrl = controls[n][0]
                        self.bind("choose:"+ctrl,col*(cell_width+3),cell_width,anchor=ctrl==f)
        if self.rows-len(self.lines)-extra >= 8:
            self.gap()
        preview = est.get("independent")
        if preview:
            self.pair(p(engine_label(est),"ink",True),p("MTP off","dim"),"raised")
            if self.rows-len(self.lines)-extra >= 6:
                self.pair(p("Speed unmeasured","teal"),p(f"CPU cache · {tokens(est['effective_pool'])}/slot","dim"))
        if not preview and self.rows-len(self.lines)-extra >= 8:
            self.pair(p("Resource estimate", "ink", True),
                      p(f"Core  {est['core_gib']:.1f} GiB    KV  {est['kv_gib']:.1f} GiB", "dim"),"raised")
        if not preview and self.rows-len(self.lines)-extra >= 6:
            speed = f"~{est['solo_tps']} tok/s"
            if cur > 1:
                speed += f"  ·  ~{est['concurrent_inst_tps']} per window"
            elif self.params["subagents"] and w >= 65:
                speed += f"  ·  ~{est['per_agent_tps']} per agent"
            self.pair(p(speed, "teal", True),p(f"Quality ~{est['quality_pct']:.1f}%   ·   {est['quant_total_gib']:.1f} GiB", "body"))
        if tight and not preview:
            self.pair(p(f"VRAM {est['vram_pct']:.0f}%","warn" if est["vram_pct"]>=97 else "body"),
                      p(f"RAM {est['ram_pct']:.0f}%","warn" if est["ram_pct"]>=97 else "body"))
        for kind, key, tone in (() if tight or preview else (("VRAM","vram","blue"), ("RAM","ram","purple"))):
            pct = est[key+"_pct"]
            used = est["max_vram_gib"] if key == "vram" else est["host_ram_gib"]
            cap = est[key+"_cap_gib"]
            col = "bad" if pct > 100 else "warn" if pct >= 98 else tone
            readout = f"{used:.1f} / {cap:.1f} GiB" if w >= 48 else f"{used:.1f}G"
            bars = min(35, max(3, w - 37))
            val = p(f"{kind:<6}") + self.meter(pct, bars, col) + p(f"{pct:6.1f}%  ","ink", True) + p(readout)
            more = f"{cap-used:+.1f} GiB free" if used <= cap else f"{used-cap:.1f} GiB over"
            self.pair(val,p(more,col))
        risk = "bad" if est["hard_oom"] or est["risk_level"]=="very_likely_crash" else "warn" if preview or est["risk_level"]=="possible_crash" else "good"
        msg = ("MTP off   ·   " if est.get("g4_draft_off") else "") + est["headline"]
        if est.get("hard_oom"):
            msg = "Estimated use exceeds available memory" if compatible else "Choose a compatible model with M"
        elif est.get("effective_pool") and est["effective_pool"] < est["ctx_pool"]:
            risk = "warn"
            msg = f"Desktop GPU fits {tokens(est['effective_pool'])} of {tokens(est['ctx_pool'])} requested · change KV precision for more"
        elif alerts:
            msg = alerts[0].replace("⚠", "!").replace("—", "·")
        elif self.params.get("per_instance_ctx",0)*cur > self.params.get("ctx",0):
            risk = "warn"
            msg = f"Windows share {tokens(self.params['ctx'])} · they cannot all reach their limits at once"
        elif self.target!="desktop" and self.params.get("idle_timeout")==0:
            risk,msg = "warn","Idle stop is off · Colab keeps billing until you close the last window"
        elif reply_limit(self.params) and reply_limit(self.params) >= int(est.get("per_instance_ctx") or 2**31):
            risk,msg = "warn","Less room for replies after input"
        if live and self.toast and self.rows-len(self.lines)-1 < 2:
            # No room for the hint row on small terminals: show the latest action here instead.
            msg, risk = self.toast, "warn"
        self.row(p(fit(msg,w).rstrip(),risk,True),risk+"_bg",risk)
        for item in [a for a in alerts if a.replace("⚠", "!").replace("—","·") != msg][:extra]:
            self.row(p(fit(item,w).rstrip(),risk),risk+"_bg")
        if live:
            hint = "←→  Edit   M  Model   I  Windows" if editing else "↑↓  Pick    M  Model    I  Windows"
            if self.rows-len(self.lines)>=2:
                self.pair(p(self.toast or hint, "warn" if self.toast else "body"), p(theme_key("D  Theme"),"dim"), "base")
                self.links(("D  Theme","d"),("V / click","v"),("M  Model","m"),("I  Windows","i"))
            keys = (["U  Fitted start    R  Running    Esc  Close","U Fitted  Esc Close"] if editing else
                    ["E  Fine-tune    Esc  Chat", "E Edit  Esc Back"])
            review = editing and est["hard_oom"]
            self.footer("Enter   Review memory" if review else "Enter   Apply",keys)
            return self.frame(self.cols,self.rows)
        if self.rows-len(self.lines) >= 3:
            self.gap()
        if self.rows-len(self.lines) >= 2:
            if f.startswith("ctrl:"):
                hint = "←→  Edit    V / click  Values"
            elif f.startswith("preset:"):
                hint = "Space  Set preset    Tab  Tune" if not self.state.get("preview") else "Preview   Space  Set    Tab  Tune"
            else:
                hint = "↑↓  Move    ←→  Edit    U  Fitted start"
            context = self.toast or hint
            self.pair(p(fit(context,w).rstrip(),"warn" if self.toast else "body"),p(theme_key("D  Theme    ") + "?  Keys", "dim"),"base")
            self.links(("D  Theme","d"),("?  Keys","?"),("V / click","v"),("Tab  Tune","TAB"),
                       ("Space  Set preset"," "),("Space  Set"," "),("Tab  Section","TAB"))
        cta = "Start model" if not self.standalone else "Warm model" if self.warm else "Open TESolo"
        if os.getenv("TE_IM_FOR_TEHARNESS") == "1":
            cta = "Use in TEHarness"
        if self.state.get("preconfig_editing") and self.target != "desktop":
            cta = "Start GPU"
            race = self.state.get("race_setup")
            if race:
                cta = "Start race" if race["at"] + 1 >= len(race["order"]) else "Set up next GPU"
        if f == "toggle:finetune":
            cta = "Show settings"
        help_keys = (["Esc  GPUs"] if os.getenv("TE_IM_FOR_TEHARNESS") == "1"
                     else ["N  New window    Esc  GPUs", "Esc  GPUs"])
        if self.standalone and not self.warm and os.getenv("TE_IM_FOR_TEHARNESS") != "1":
            help_keys = ["W  Warm only    N  New window    Esc  GPUs", "W  Warm    Esc  GPUs"] + help_keys
        if self.state.get("newly_allocated_winner"):
            help_keys = ["W  Warm only    Esc  GPUs" if self.standalone and not self.warm and not in_host() else "Esc  GPUs","Esc  GPUs"]
        help_keys = [help_keys[0].replace("Esc  GPUs", "Esc  Back to GPUs")] + help_keys
        review = est["hard_oom"] and f!="toggle:finetune" and compatible
        self.footer("Enter   Review memory" if review else "Enter   " + cta + "  →",help_keys)
        return self.frame(self.cols,self.rows)

    def tuning_header(self, controls, active):
        p,f = self.paint,self.focus
        tune_title = "T  Fine-tune"
        if not controls:
            tune_title += "   ▸   Show settings"
        hint = "↑↓  Move     ←→  Edit     T  Fold" if controls else "T  Expand"
        self.pair(p(tune_title,"ink", True),p(hint,"dim"),"raised","blue" if f=="toggle:finetune" else None)

    def dialog(self, reset_items, account, *, account_items=None, account_runtimes=None, runtime_acct=""):
        import textwrap
        p, w, s = self.paint, self.room, self.state
        mode = s["mode"]
        self.header(2 if s.get("prev_mode") == "gpu_config" else 1)
        if self.rows >= 20:
            self.gap()
        def wrap(text, tone="body", n=4):
            for line in textwrap.wrap(clean(text), width=max(10,w))[:n]:
                self.row(p(line,tone))
        if mode == "error":
            self.row(p("Could not complete the request","bad",True),"bad_bg","bad")
            wrap(s["error_msg"],"body",max(2,self.rows-6))
            self.footer("Enter   Return", ["Esc  Back"])
        elif mode == "account":
            items = list(account_items or ())
            loading = bool(s.get("account_loading"))
            right_hdr = "Checking…" if loading else (f"1–{len(items)}  Choose" if items else "")
            self.pair(p("Colab account", "ink", True), p(right_hdr, "dim"), "raised")
            current = s.get("account_index", 0) % max(1, len(items)) if items else 0
            for i, item in enumerate(items):
                on = (i == current)
                sel = bool(item.get("selected"))
                eff = bool(item.get("effective"))
                is_def = bool(item.get("is_default"))
                mark = p("● ", "good", True) if sel else (p("◆ ", "teal") if eff else p("  ", "dim"))
                key_t = p(f"[{item['key']}] ", "blue", True)
                name_t = p(fit(item["title"], 5), "ink" if (on or sel) else "body", on or sel)
                def_t = p("★", "warn", True) if is_def else ""
                desc = str(item.get("desc") or "")
                tone = str(item.get("tone") or "dim")
                right = p(desc, tone, tone in ("good", "teal", "warn", "bad"))
                email = str(item.get("email") or "")
                if is_def and email and "default" not in email.lower():
                    email = f"{email} · default"
                left = key_t + mark + name_t + def_t
                if cells(left) + cells(right) + 2 > w and item.get("short_desc"):
                    right = p(str(item["short_desc"]), tone, tone in ("good", "teal", "warn", "bad"))
                show_inline_email = bool(email) and (cells(left) + 1 + cells(email) + cells(right) + 2 <= w)
                if show_inline_email:
                    left = left + p(" " + email, "body" if on else "dim")
                shade = "focus" if on else "panel"
                self.pair(left, right, shade, "blue" if on else ("good" if sel else None))
                self.bind("account:" + str(i), anchor=on)
                if on and email and not show_inline_email and self.rows - len(self.lines) >= 6:
                    self.row(p("      " + fit(email, max(4, w - 6)).rstrip(), "body"), shade)
            rts = list(account_runtimes) if account_runtimes is not None else None
            pending_rt = s.get("account_stop_confirm") if isinstance(s.get("account_stop_confirm"), dict) else None
            active_rt = None
            if rts is not None and self.rows - len(self.lines) >= 6:
                if self.rows - len(self.lines) >= 9:
                    self.gap()
                acct_lbl = clean(runtime_acct or "account")
                if not rts:
                    hdr_l = fit(f"Active runtimes · {acct_lbl}", max(8, w - 14)).rstrip()
                    self.pair(p(hdr_l, "ink", True), p("0 running" if w >= 34 else "0", "dim"), "raised")
                    if self.rows - len(self.lines) >= 5:
                        msg = f"No Colab runtime is active on {acct_lbl}."
                        self.row(p(fit(msg, w).rstrip(), "dim"), "panel")
                else:
                    r_idx = int(s.get("account_runtime_index") or 0) % len(rts)
                    active_rt = rts[r_idx]
                    hdr_r = ("Tab  Cycle   X  Stop" if len(rts) > 1 and w >= 54 else
                             "X  Stop runtime" if w >= 42 else "X  Stop")
                    hdr_l = fit(f"Active runtimes · {acct_lbl} ({len(rts)})", max(8, w - cells(hdr_r) - 2)).rstrip()
                    self.pair(p(hdr_l, "ink", True), p(hdr_r, "blue", True), "raised")
                    self.links(("X  Stop runtime", "x"), ("X  Stop", "x"), ("Tab  Cycle", "TAB"))
                    reserve = 4 if (pending_rt or self.toast) else 3
                    max_rt_rows = max(1, self.rows - len(self.lines) - reserve)
                    for ri, rt in window(rts, r_idx, max_rt_rows):
                        r_on = (ri == r_idx)
                        confirming = bool(
                            pending_rt
                            and pending_rt.get("profile") == rt.get("profile")
                            and pending_rt.get("session") == rt.get("session")
                        )
                        loc_sn = rt.get("local_slot")
                        if type(loc_sn) is int and loc_sn >= 1:
                            port_n = rt.get("port") or 18109 + loc_sn
                            where = f"Colab {loc_sn} :{port_n}" if w >= 52 else f"Colab {loc_sn}"
                            where_tone = "good"
                        else:
                            where = "Started elsewhere" if w >= 66 else "Elsewhere"
                            where_tone = "warn"
                        hw_lbl = clean(rt.get("hw") or "GPU")
                        sid = clean(rt.get("short_id") or rt.get("session") or "")
                        act_txt = ("X  Confirm" if confirming else
                                   ("X  Stop" if r_on and w >= 36 else ("Stop" if r_on else "")))
                        act_p = p(act_txt, "bad" if confirming else "warn", True) if act_txt else ""
                        pfx = p("▸ " if r_on else "  ", "bad" if confirming else "blue", True)
                        left_rt = pfx + p(hw_lbl, "ink" if r_on else "body", r_on) + p("  ·  ", "dim") + p(where, where_tone, True)
                        if sid and w >= 58 and cells(left_rt) + 5 + cells(sid) + cells(act_p) + 2 <= w:
                            left_rt += p("  " + sid, "dim")
                        elif cells(left_rt) + cells(act_p) + 2 > w:
                            left_rt = p(fit(ANSI.sub("", left_rt), max(6, w - cells(act_p) - 2)).rstrip(),
                                        "ink" if r_on else "body", r_on)
                        r_shade = "bad_bg" if confirming else ("focus" if r_on else "panel")
                        r_edge = "bad" if confirming else ("blue" if r_on else None)
                        self.pair(left_rt, act_p, r_shade, r_edge)
                        self.bind("runtime:" + str(ri), anchor=False)
            if self.rows - len(self.lines) >= 4:
                self.gap()
            if pending_rt and active_rt and pending_rt.get("session") == active_rt.get("session"):
                loc_sn = active_rt.get("local_slot")
                if type(loc_sn) is int and loc_sn >= 1:
                    warn_msg = (f"Stop local Colab {loc_sn} ({active_rt.get('hw')})? "
                                f"Press X again to stop and release GPU, or Esc to cancel.")
                else:
                    warn_msg = (f"This runtime ({active_rt.get('hw')} · {active_rt.get('short_id')}) was started elsewhere "
                                f"and may belong to another machine. Press X again to stop it on Colab, or Esc to cancel.")
                wrap(warn_msg, "bad", max(1, self.rows - len(self.lines) - 1))
                self.footer("X   Confirm stop", ["Esc  Cancel", "Esc"], blocked=True)
                self.links(("X   Confirm stop", "x"))
            else:
                default_tip = (
                    "Enter selects account · X stops highlighted runtime · D sets default · P refreshes."
                    if active_rt else
                    "Pick the Colab account for new GPUs. D sets default. P refreshes."
                )
                if self.rows - len(self.lines) >= 2:
                    wrap(self.toast or default_tip, "warn" if self.toast else "body",
                         max(1, min(2, self.rows - len(self.lines) - 1)))
                stop_hint = "    X  Stop runtime" if active_rt else ""
                self.footer(
                    "Enter   Select",
                    [f"↑↓  Move    1–{len(items)}  Choose{stop_hint}    D  Default    P  Refresh    Esc  Back",
                     f"1–{len(items)}  Choose{stop_hint}    D  Default    Esc  Back",
                     "Esc  Back"],
                )
        elif mode == "oauth":
            self.row(p("Connect Colab","ink",True),"raised","blue")
            wrap(f"O opens Google sign-in for {account}. Paste the authorization code here.")
            self.gap()
            self.row(p("Code   " + "•" * min(len(s["oauth_code"]),w-10) + "▏","blue"),"focus")
            message = s["oauth_msg"]
            failure = any(word in message.lower() for word in ("failed","error","invalid"))
            wrap(message, "bad" if failure else "warn" if s["oauth_busy"] else "body")
            self.footer("Connecting…" if s["oauth_busy"] else "Enter   Connect", ["O  Open sign-in    Ctrl+U  Clear    Esc  Back","Esc  Back"])
        elif mode == "reset":
            numbered = [str(i.get("key")) for i in reset_items
                        if i.get("confirm") and i.get("on") and str(i.get("key") or "") not in ("", "0")]
            span = "" if not numbered else numbered[0] if len(numbered) == 1 else f"{numbered[0]}–{numbered[-1]}"
            every = "    0  Stop everything" if any(str(i.get("key")) == "0" for i in reset_items) else ""
            guide = next((g for g in ("1–2  Settings" + (f"    {span}  Stop one GPU" if span else "") + every,
                                      "1–2  Settings" + (f"    {span}  GPUs" if span else ""))
                          if cells(g) + 22 <= w), "")
            self.pair(p("Reset and recovery","ink",True),p(guide,"dim"),"raised")
            pending = str(s.get("reset_confirm") or "")
            selected = None
            current = s.get("reset_index",0)
            for i,item in enumerate(reset_items):
                match = bool(pending) and str(item.get("id") or item.get("key") or "") == pending
                if match:
                    selected = item
                number = str(item.get("key") or "")
                label = p(f"[{number}]  " if number else "     ","bad" if match else "blue", True) + p(item["title"],"ink" if item["on"] else "dim",True)
                shade = "bad_bg" if match else "focus" if i==current else "panel"
                self.pair(label,p(item["desc"],"dim"),shade,"bad" if match else "blue" if i==current else None)
                self.bind("reset:"+str(i),anchor=i==current)
                if i==current and cells(label)+cells(item["desc"])+2>w:
                    for detail in textwrap.wrap(item["desc"],width=max(8,w-5)):
                        self.row(p("     " + detail,"body"),shade)
            self.gap()
            if selected:
                # The key that asked is the key that confirms; any other key cancels.
                via = str(s.get("reset_via") or selected.get("key") or "enter")
                how = "Enter" if via == "enter" else via.upper()
                windows = "window" if selected["uses"] == 1 else "windows"
                wrap(f"{selected['uses']} affected {windows}. Press {how} again to {selected['verb']}.", "bad",3)
                if selected.get("warn"):
                    wrap(str(selected["warn"]), "bad", 2)
                label = f"{how}   Confirm"
                self.footer(label, ["Esc  Cancel"], blocked=True)
                self.bind("ENTER" if via == "enter" else via, 0, cells(label) + 2)
            else:
                wrap(self.toast or "1–2 change settings only. Every other row stops a GPU and asks first.","body",2)
                self.footer("Enter   Select", ["↑↓  Move    0–9  Choose    Esc  Back", "↑↓  Move   Esc  Back"])
        else:
            racing = mode == "racing"
            retry = s.get("busy_stage") == "retry_503"
            seconds = int(max(0,time.monotonic()-(s.get("busy_started") or time.monotonic())))
            spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[int(time.monotonic()*8)%10]
            title = "Requesting Colab compute" if racing else "Waiting for Colab capacity" if retry else s.get("busy_msg") or "Preparing the model"
            long_title = cells(title) > w - 14
            stopping = s.get("busy_stage") == "stopping"
            show_title = ("Verifying release" if stopping else "Preparing " + self.device) if long_title else title
            self.pair(p(f"{spin}  " + show_title, "blue", True),p(duration(seconds),"ink",True),"raised")
            if long_title:
                wrap(title)
            if racing:
                for tid in s.get("race_targets") or []:
                    status = str((s.get("race_status") or {}).get(tid) or "Requesting")
                    low = status.lower()
                    tone = "bad" if "fail" in low or "error" in low else "good" if "won" in low or "ready" in low else "blue"
                    self.row(p(fit(DEVICES.get(tid,tid),20),"ink",True) + p(fit(status,w-20).rstrip(),tone))
            detail = s.get("busy_detail")
            if detail and detail != title:
                wrap(detail)
            self.gap()
            pct = int(s.get("busy_pct") or 0)
            self.row(self.meter(pct,w-8,"warn" if retry else "blue")+p(f"  {pct:3d}%","ink",True))
            if racing:
                wrap("Nothing is reserved yet. The first free GPU starts with the setup you chose.", "dim")
            elif retry:
                wrap("Colab has no capacity right now. Retrying automatically.", "warn")
            self.gap()
            if stopping:
                self.footer("Esc   Close after stop", ["Checking provider status"])
            else:
                self.footer("Esc   Cancel", ["Release pending GPU requests" if racing else "Ctrl+C  Cancel"])
        return self.frame(self.cols, self.rows)


class Menu(Surface):
    """A chat overlay with a fixed title and actions, plus a scrollable selection."""
    def __init__(self, cols, rows, mode, title, command):
        super().__init__(pane_width(cols, 104), mode)
        self.cols, self.rows = cols, rows
        # Instance Manager still names these settings by their old command.
        self.heading(title, "/preset" if command == "/model" else command)

    def finish(self):
        return self.frame(self.cols, self.rows)

    def memory(self, state):
        self.nav = state
        p = self.paint
        e = state["memory_review"]
        self.row(p("This setup may run out of memory", "bad", True), "bad_bg", "bad")
        self.pair(p("Memory", "ink", True), p("Estimated use / capacity", "dim"), "raised")
        for label, used, total in (("GPU VRAM",e["max_vram_gib"],e["vram_cap_gib"]),
                                   ("System RAM",e["host_ram_gib"],e["ram_cap_gib"])):
            role = "bad" if used > total else "good"
            self.pair(p(label),p(f"{used:.1f} / {total:.1f} GiB", role, True))
        self.row(p(f"{tokens(e['per_instance_ctx'])} per window · {tokens(e['effective_pool'])} pool · "
                   f"{e['slots']} concurrent slots", "teal"))
        self.gap()
        self.notice("Try a smaller pool, fewer slots or lower precision. If you continue, the model may fail to load and interrupt other windows on this GPU.")
        if e["target"] != "desktop":
            self.notice("Colab keeps billing while this GPU is allocated.", "warn")
        self.gap()
        self.footer("Enter   Edit settings", ["F  Try anyway    Esc  Back", "F  Try anyway"])
        self.links(("F  Try anyway", "f"))
        return self.finish()

    def choices(self,state,estimate):
        data = state["chooser"]
        p,w = self.paint,self.room
        options,index = data["options"],data["index"]
        self.nav = state
        self.pair(p(data["title"],"ink",True),p(f"{index+1} / {len(options)}","teal"),"raised")
        query = data.get("query")
        if query:
            custom = "numbers" in data and data["index"] >= len(data["numbers"])
            hint = "No match" if data.get("miss") else "Set" if custom else "Find"
            self.pair(p(fit(f"{hint}   {query}", max(10,w-17)), "warn" if data.get("miss") else "blue", True),
                      p("Ctrl+U  Clear","dim"),"base")
            self.links(("Ctrl+U  Clear","CTRL_U"))
        elif self.rows>=15:
            self.notice(data["note"],"body",min(3,self.rows-12))
        field = data["field"]
        if "numbers" in data:
            guide = {"ctrl:idle_timeout":"Type minutes · 0 = Off",
                     "ctrl:device_budget_mib":"Type GPU weight budget in MiB",
                     "ctrl:output_limit":"Type a token count, e.g. 16K",
                     "ctrl:slots":"Type any positive whole number",
                     "ctrl:subagents":"Type workers per window · 0 = Solo",
                     "ctrl:instance_slots":"Type the number of windows",
                     "ctrl:per_instance_ctx":"Type tokens (1K+), e.g. 256K or 1.5M",
                     "ctrl:ctx":"Type tokens (1K+), e.g. 256K or 1.5M",
                     "ctrl:parent_comp":"Type tokens (1K+), e.g. 512K or 1.5M",
                     "ctrl:child_comp":"Type tokens (1K+) or 0 = Off"}[field]
            if cells(guide)>w:
                guide = {"ctrl:idle_timeout":"Minutes · 0 is off","ctrl:instance_slots":"Type windows",
                         "ctrl:device_budget_mib":"Type MiB",
                         "ctrl:subagents":"Type workers",
                         "ctrl:slots":"Type requests"}.get(field,"Type tokens, e.g. 16K")
            self.pair(p(guide,"blue",True),p("K = 1,024   M = 1,048,576","dim") if ("ctx" in field or field in ("ctrl:output_limit","ctrl:parent_comp","ctrl:child_comp")) else "","base")
        preview = estimate.get("independent")
        memory = not preview and field!="ctrl:output_limit" and self.rows>=13
        reserve = 3 + (3 if memory else 0) + int(bool(estimate["hard_oom"]) and memory)
        count = max(1,self.rows-len(self.lines)-reserve)
        data["page"] = count
        for i,(label,delta) in window(options,index,count):
            on = index==i
            if cells(label)>w-4 and "tokens" in label:
                label = label.replace(" tokens","").replace("   ·   "," · ")
                if cells(label)>w-4:
                    label = label.split(" · ")[0]
            prefix = "▸ " if on else "  "
            marker = "● " if delta==0 else "  "
            self.row(p(prefix,"blue",True)+p(marker,"good")+p(fit(label,w-4),"ink" if on else "body",on),
                     "focus" if on else "panel","blue" if on else None)
            self.bind(f"pick:{i}",anchor=on)
        if memory:
            self.pair(p("Memory estimate","ink",True),p(f"~{estimate['solo_tps']} tok/s","teal"),"raised")
        window_text = f"{tokens(estimate['per_instance_ctx'])} / window"
        pool = tokens(estimate["effective_pool"])
        if preview and field not in ("ctrl:output_limit","ctrl:idle_timeout"):
            self.pair(p(engine_label(estimate),"teal"),p(f"{pool}/slot · speed unmeasured","dim"))
        elif field == "ctrl:slots":
            demand,slots = estimate["active_streams"],estimate["slots"]
            msg = f"{slots} {'slot' if slots==1 else 'slots'} · {demand} possible · {max(0,demand-slots)} may wait"
            self.row(p(msg, "warn" if demand>slots else "teal"))
        elif field == "ctrl:instance_slots":
            windows = estimate["instance_slots"]
            shared = estimate["per_instance_ctx"] * windows > estimate["effective_pool"]
            line = f"{windows} × {tokens(estimate['per_instance_ctx'])} · {pool} shared pool"
            self.pair(p(line, "warn" if shared else "teal"), p("Shared capacity" if shared else "Fits pool", "dim"))
        elif field == "ctrl:output_limit":
            value = estimate["output_limit"]
            short = value >= estimate["per_instance_ctx"]
            self.pair(p(f"Up to {tokens(value)} per call", "warn" if short else "teal"),
                      p("Less after input" if short else window_text, "dim"))
        elif field == "ctrl:idle_timeout":
            remote = estimate["target"] != "desktop"
            idle = estimate["idle_timeout"]
            line = ("Colab keeps billing until closed" if remote else "Unload on last close") if not idle else f"Auto-stop after {idle} idle min"
            self.pair(p(line, "warn" if remote and (idle==0 or idle>15) else "teal"),p("Shared GPU", "dim"))
        else:
            cap = estimate["effective_pool"] < estimate["ctx_pool"]
            windows = estimate["instance_slots"]
            self.pair(p(window_text + "  ·  " + pool + " pool", "teal"),
                      p("Desktop GPU limit","warn") if cap else p(f"{windows} {'window' if windows==1 else 'windows'}","dim"))
        for name,key in (() if not memory else (("VRAM","vram_pct"),("RAM","ram_pct"))):
            value = estimate[key]
            color = "bad" if value>100 else "warn" if value>=97 else "blue" if name=="VRAM" else "purple"
            self.row(p(f"{name:<6}")+self.meter(value,max(1,w-15),color)+p(f"{value:8.1f}%","ink",True))
        self.pair(p("●  Current","good"),p("Home / End   ·   PgUp / PgDn","dim"),"base")
        self.links(("Home","HOME"),("End","END"),("PgUp","PAGEUP"),("PgDn","PAGEDOWN"))
        if len(options)==1:
            self.footer("Esc   Return",["Fixed value"])
        else:
            if memory and estimate["hard_oom"]:
                self.row(p("Over memory capacity · try fewer slots or a smaller pool","bad",True),"bad_bg","bad")
            action = "Type a value" if "numbers" in data else "Type to jump"
            self.footer("Check value" if data.get("miss") else "Enter   Set value",
                        [action+"    ↑↓  Browse    Esc  Cancel",action+"   Esc  Cancel","Esc  Cancel"],
                        blocked=data.get("miss",False))
        return self.finish()

    def pending(self, state, label):
        p = self.paint
        if state.get("mode") == "error":
            self.row(p(label + " failed", "bad", True), "bad_bg", "bad")
            self.notice(state.get("error_msg") or "Try again.", "body", self.rows-6)
            self.footer("Enter   Return", ["Esc  Back"])
            return True
        if state.get("mode") != "busy" and not state.get("busy"):
            return False
        elapsed = duration(max(0, int(time.monotonic() - (state.get("busy_started") or time.monotonic()))))
        self.pair(p(label, "blue", True), p(elapsed, "ink"), "raised")
        self.notice(state["busy_msg"])
        pct = int(state["busy_pct"])
        self.row(self.meter(pct, self.room-7, "blue") + p(f"  {pct:3}%", "ink", True))
        self.footer("Esc   Cancel", ["Ctrl+C  Cancel"])
        return True

    def shrink(self, count, limit, slot):
        p = self.paint
        self.row(p("Reduce shared capacity?", "warn", True), "warn_bg", "warn")
        route = f"Colab {slot}" if slot else "Desktop"
        self.pair(p(f"{route}   ·   {count} attached", "ink"), p(f"New limit   {limit}", "bad", True))
        self.notice(f"The new preset has room for {limit} of {count} windows. Others may lose access.")
        self.gap()
        self.footer("Enter   Keep current", ["F  Force apply    Esc  Cancel", "F  Force"])
        self.links(("F  Force", "f"))
        return self.finish()

    def instances(self, state, current):
        p, w = self.paint, self.room
        self.nav = state
        if self.pending(state, "Join instance"):
            return self.finish()
        entries, idx = state["entries"], state["idx"]
        sel = entries[idx]
        current_label = "Desktop" if not current else f"Colab {current}"
        self.pair(p("This window   " + current_label, "ink", True), p("Shared GPU   ·   0 extra CU", "teal"), "base")
        if self.rows >= 20:
            self.gap()
        self.pair(p("Available routes", "ink", True), p("Windows in use", "dim"), "raised")
        notes = state.get("route_notes") or []
        for note in notes:
            self.notice(note if w>=64 else note.split(" · Refresh")[0], "warn", 1)
        if len(entries) == 1 and sel["is_desktop"] and not notes:
            self.notice("No Colab route ready to join. Manage GPUs in instance-manager.", "dim", 2)
        for i,e in enumerate(entries):
            on = i == idx
            status = "Full" if e["full"] else "Joined" if e["already_joined"] else "On demand" if e.get("asleep") else "Can join"
            tone = "bad" if e["full"] else "dim" if e.get("asleep") else "good"
            capacity = f"{e['bound']}/{e['cap']}  {status}"
            if e["bound"] > e["cap"]:
                capacity = f"{e['bound']} in use  {status}"
            name = "Desktop" if e["is_desktop"] else e["gpu_short"]
            prefix = ("▸ " if on else "  ") + f"[{e['key']}] "
            summary = p(prefix, "blue" if on else "dim", on) + p(fit(name, min(21,w-len(capacity)-9)), "ink", on)
            if w >= 68:
                summary += p(fit(e["model_short"], w-48), "body")
            self.pair(summary, p(capacity,tone,True), "focus" if on else "panel", "blue" if on else None)
            self.bind(str(e["key"]),anchor=on)
        if self.rows >= 20:
            self.gap()
        self.pair(p("Selected route", "ink", True),p(f"Port  {sel['port']}", "dim"), "raised")
        preset_label = "Running settings"
        label = sel["model_short"] + "   ·   " + preset_label
        if cells(label)>w:
            self.row(p(fit(sel["model_short"],w),"ink",True))
            self.row(p(fit(preset_label,w),"body"))
        else:
            self.row(p(label,"ink",True))
        self.notice(capacity_text(sel), "teal", 3)
        self.pair(p(f"{sel['subagents']} subagents per window"), p("", "dim"))
        if sel["full"]:
            msg = "All windows are in use. Pick another route or refresh."
        elif sel.get("asleep"):
            msg = "Desktop will start when you connect."
        else:
            msg = "This window shares the GPU settings. Change them in /preset."
        if time.monotonic() < state["toast_until"]:
            self.notice(state["toast"],"warn",2)
        else:
            self.notice(msg, "warn" if sel["full"] else "body", 2)
        if self.rows >= 20:
            self.gap()
        self.pair(p("↑↓ / wheel   0–2  Select"),p(theme_key("D  Theme"), "dim"),"base")
        self.links(("D  Theme","d"))
        self.footer("Full" if sel["full"] else "Enter   Join", ["R  Refresh    Esc  Back", "R Refresh  Esc Back"], blocked=sel["full"])
        return self.finish()

    def projects(self, summary, idx, active, slot, cwd, message):
        p, w = self.paint, self.room
        items = summary.get("vms") or []
        mode = "Switch" if slot or summary.get("live_slots") else "Stage"
        self.pair(p(f"Private mirror   ·   {len(items)} projects", "ink", True),
                  p(str(summary.get("mirror_head") or "Unpushed")[:12],"teal"),"base")
        if items:
            self.pair(p("Project", "ink", True), p(f"{idx+1} / {len(items)}", "dim"), "raised")
            for i,item in window(items,idx,max(1,self.rows-15)):
                on = idx == i
                attached = item.get("attached_slots") or []
                label = ("Attached " + (",".join(map(str,attached)) or str(slot or "")) if attached or active == item["id"]
                         else "Staged" if item.get("selected") else "Mirrored" if item.get("in_mirror") else "Local")
                name = item.get("name") or item["id"]
                detail = (p(fit(item.get("estimated_size_label") or "—",10,right=True),"dim") if w>=62 else "")
                detail += p(fit(label,15,right=True),"good" if label.startswith("Attached") else "blue" if label=="Staged" else "body")
                self.pair(p("▸ " if on else "  ","blue",True)+p(fit(name,w-cells(detail)-4),"ink",on),detail,
                          "focus" if on else "panel","blue" if on else None)
                self.bind("project:"+str(i),anchor=on)
            item = items[idx]
            self.gap()
            self.pair(p(item["id"],"ink",True), p(item.get("base_env") or "Default environment","teal"),"raised")
            path = str(item.get("source_host") or "local") + "  " + str(item.get("source_path") or "")
            self.row(p(fit(path,w,tail=True),"body"))
        else:
            self.notice("Add the current directory to your private mirror to get started.")
            self.row(p(fit(cwd,w,tail=True),"teal"))
        if message:
            self.notice(message,"warn",3)
        elif mode == "Stage":
            self.notice("Stage a project for the next Colab launch.", "dim")
        self.gap()
        self.pair(p("N  Add here    P  Refresh mirror"), p("↑↓  Move","dim"), "base")
        self.links(("N  Add here","n"),("P  Refresh mirror","p"))
        self.row(p("S  Sync back   D  Detach"),"base")
        self.links(("S  Sync back","s"),("D  Detach","d"))
        self.footer("Enter   " + mode if items else "N   Add here", ["Esc  Back"])
        if not items:
            self.links(("N   Add here","n"))
        return self.finish()

    def shell(self, state, leaving, fields):
        p,w = self.paint,self.room
        self.nav=state
        if self.pending(state,"Relaunching TESolo"):
            return self.finish()
        self.row(p("Leave OpenShell?" if leaving else "Resume inside OpenShell?", "ink",True),"raised")
        self.notice("Your model stays connected. Shell and file tools will run " +
                    ("on the host." if leaving else "inside the sandbox."))
        self.gap()
        for key,value in fields:
            self.row(p(fit(key,12),"dim") + p(fit(value,w-12,tail=True),"body"))
        probe = state["probe"]
        ok = probe and probe.get("connected")
        status = "Checking…" if probe is None else "Ready " + str(probe.get("version") or "") if ok else "Unavailable"
        self.row(p(fit("Gateway",12),"dim") + p(status,"good" if ok else "warn",True))
        if probe and not ok and probe.get("error"):
            self.notice(probe["error"],"warn",2)
        self.gap()
        if leaving:
            delete = state["delete_on_exit"]
            self.row(p("D   " + ("[x] Delete sandbox on exit" if delete else "[ ] Delete sandbox on exit"),
                       "bad" if delete else "body",True),"bad_bg" if delete else "panel")
        if state["error"]:
            self.notice(state["error"],"bad",3)
        cancel = state["selected_btn"]
        action = "Retry" if state["error"] else "Leave & resume" if leaving else "Enter sandbox"
        for i,label in enumerate((action,"Cancel")):
            focused = i == int(cancel)
            self.row(p(("▸  " if focused else "   ") + label,"ink" if focused else "body",focused),
                     "focus" if focused else "panel","blue" if focused else None)
            self.bind("button:"+str(i),anchor=focused)
        self.footer("Enter   " + ("Cancel" if cancel else action),["←→  Select    Esc  Back","Esc  Back"])
        return self.finish()

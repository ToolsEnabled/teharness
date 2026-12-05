#!/usr/bin/env python3
"""render_ansi_png.py — Renders true-color 24-bit ANSI terminal output into a crisp PNG screenshot.
Includes a pixel-accurate 2x4 Unicode Braille (U+2800..U+28FF) dot rasterizer so Collective Field
waves and 4x4 quorum glyphs render cleanly even when the monospace TTF lacks Braille glyphs.
"""
import re
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ANSI_SPLIT = re.compile(r'(\x1b\[[0-9;?]*m)')

# Standard Unicode Braille bit-to-(col, row) map in a 2x4 subpixel cell
BRAILLE_DOTS = (
    (0x01, 0, 0),
    (0x02, 0, 1),
    (0x04, 0, 2),
    (0x40, 0, 3),
    (0x08, 1, 0),
    (0x10, 1, 1),
    (0x20, 1, 2),
    (0x80, 1, 3),
)


def find_mono_font(size=15):
    candidates = [
        '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
        '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
        '/usr/share/fonts/truetype/ubuntu/UbuntuMono-R.ttf',
        '/usr/share/fonts/truetype/noto/NotoSansMono-Regular.ttf',
    ]
    for c in candidates:
        if Path(c).exists():
            return ImageFont.truetype(c, size)
    return ImageFont.load_default()


def find_bold_font(size=15):
    candidates = [
        '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf',
        '/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf',
        '/usr/share/fonts/truetype/ubuntu/UbuntuMono-B.ttf',
    ]
    for c in candidates:
        if Path(c).exists():
            return ImageFont.truetype(c, size)
    return find_mono_font(size)


def draw_braille(draw: ImageDraw.ImageDraw, x: int, y: int, codepoint: int, fg_col, scale: int = 1):
    mask = codepoint - 0x2800
    if mask == 0:
        return
    # Uniform pitch across 9x20 cell boundaries: dx=(2,6) (~4.5px), dy=(2,7,12,17) (exact 5px)
    col_x = (2, 6)
    row_y = (2, 7, 12, 17)
    for bit, cx, cy in BRAILLE_DOTS:
        if mask & bit:
            px = x + col_x[cx] * scale
            py = y + row_y[cy] * scale
            draw.rectangle([px, py, px + 2 * scale - 1, py + 2 * scale - 1], fill=fg_col)


def render(ansi_text: str, out_path: str, cols: int = 168, rows: int = 44, scale: int = 1, canvas=(7, 7, 9)):
    # scale=2 renders the identical cell grid at 2x pixel density (HiDPI site shots); scale=1 is byte-identical to before.
    font_reg = find_mono_font(14 * scale)
    font_bold = find_bold_font(14 * scale)
    cell_w = 9 * scale
    cell_h = 20 * scale
    pad_x, pad_y = 12 * scale, 12 * scale
    default_fg = (245, 245, 247)
    # Terminal default background (padding + reset cells). Default Collective Obsidian #070709 (TUI dark bgMain);
    # pass the theme's own bgMain for other themes so the padding matches the canvas (light: #F8F9FB).
    default_bg = tuple(canvas)

    img = Image.new('RGB', (cols * cell_w + pad_x * 2, rows * cell_h + pad_y * 2), default_bg)
    draw = ImageDraw.Draw(img)

    lines = ansi_text.split('\n')[:rows]

    for r_idx, line in enumerate(lines):
        fg_col = default_fg
        bg_col = default_bg
        is_bold = False
        c_idx = 0
        for part in ANSI_SPLIT.split(line):
            if not part:
                continue
            if part.startswith('\x1b[') and part.endswith('m'):
                codes = part[2:-1].split(';')
                i = 0
                while i < len(codes):
                    code = codes[i]
                    if code in ('', '0'):
                        fg_col = default_fg
                        bg_col = default_bg
                        is_bold = False
                    elif code == '1':
                        is_bold = True
                    elif code == '22':
                        is_bold = False
                    elif code == '38' and i + 4 < len(codes) and codes[i + 1] == '2':
                        fg_col = (int(codes[i + 2]), int(codes[i + 3]), int(codes[i + 4]))
                        i += 4
                    elif code == '48' and i + 4 < len(codes) and codes[i + 1] == '2':
                        bg_col = (int(codes[i + 2]), int(codes[i + 3]), int(codes[i + 4]))
                        i += 4
                    i += 1
                continue
            for ch in part:
                if c_idx >= cols:
                    break
                x = pad_x + c_idx * cell_w
                y = pad_y + r_idx * cell_h
                if bg_col != default_bg:
                    draw.rectangle([x, y, x + cell_w, y + cell_h], fill=bg_col)
                cp = ord(ch)
                if 0x2800 <= cp <= 0x28FF:
                    draw_braille(draw, x, y, cp, fg_col, scale)
                elif ch != ' ':
                    draw.text((x, y + scale), ch, font=(font_bold if is_bold else font_reg), fill=fg_col)
                c_idx += 1

    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path)
    print(f'SAVED {out_path} ({img.width}x{img.height})')


if __name__ == '__main__':
    data = sys.stdin.read()
    out = sys.argv[1]
    c = int(sys.argv[2]) if len(sys.argv) > 2 else 168
    r = int(sys.argv[3]) if len(sys.argv) > 3 else 44
    s = int(sys.argv[4]) if len(sys.argv) > 4 else 1
    if s not in (1, 2, 3):
        raise SystemExit(f'unsupported scale {s}')
    canvas = (7, 7, 9)
    if len(sys.argv) > 5:
        h = sys.argv[5].lstrip('#')
        if len(h) != 6:
            raise SystemExit(f'canvas must be #RRGGBB, got {sys.argv[5]!r}')
        canvas = tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
    render(data, out, c, r, s, canvas)

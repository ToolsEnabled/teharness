"""Terminal cell widths for the standard-library build of TESolo."""
from __future__ import annotations

from collections import deque
from unicodedata import category, east_asian_width


def _clusters(text):
    """Keep combining marks, emoji joins, modifiers and flag pairs on one line."""
    start = width = 0
    join = flag = False
    for i, char in enumerate(text):
        point = ord(char)
        if char == "\u200d":
            join = True
            continue
        if char == "\ufe0f" or char == "\u20e3":
            if width:
                width = 2
            continue
        if category(char) in ("Mn", "Me", "Cf", "Cc") or 0x1F3FB <= point <= 0x1F3FF:
            continue
        regional = 0x1F1E6 <= point <= 0x1F1FF
        cells = 2 if east_asian_width(char) in ("W", "F") else 1
        if join or (flag and regional):
            width = max(width, 2 if regional else cells)
            flag = join = False
            continue
        if i > start:
            yield text[start:i], width
        start, width, flag = i, cells, regional
    if text:
        yield text[start:], width


def cell_len(text):
    if text.isascii() and text.isprintable():
        return len(text)
    return sum(width for _, width in _clusters(text))


def fits(text, width):
    """Stop at the first cluster that exceeds the current line."""
    if text.isascii() and text.isprintable():
        return len(text) <= width
    for _, size in _clusters(text):
        width -= size
        if width < 0:
            return False
    return True


def set_cell_size(text, total):
    if total <= 0:
        return ""
    if text.isascii() and text.isprintable():
        return text[:total].ljust(total)
    parts = []
    for cluster, width in _clusters(text):
        if width > total:
            break
        parts.append(cluster)
        total -= width
    return "".join(parts) + " " * total


def chop_cells(text, width):
    width = max(1, width)
    if text.isascii() and text.isprintable():
        return [text[i:i+width] for i in range(0, len(text), width)] or [""]
    lines, row, used = [], [], 0
    for cluster, n in _clusters(text):
        if row and used + n > width:
            lines.append("".join(row))
            row, used = [], 0
        row.append(cluster)
        used += n
    lines.append("".join(row))
    return lines


def input_char(key):
    # Text joiners are meaningful in emoji and several writing systems.
    return len(key) == 1 and (key.isprintable() or key in ("\u200c", "\u200d"))


def tail_cells(text, width):
    """Show a full viewport immediately before the cursor, never a partial cluster."""
    if width < 1:
        return ""
    if text.isascii():
        return text if len(text) <= width else "…" + text[len(text) - width + 1:]
    clipped, used, tail = False, 0, deque()
    for unit, size in _clusters(text):
        used += size
        tail.append((unit, size))
        if used > width:
            clipped = True
        while used + int(clipped) > width:
            used -= tail.popleft()[1]
    return ("…" if clipped else "") + "".join(unit for unit, _ in tail)


def cursor_step(text, index, direction):
    """Return the next or previous input boundary. Display newlines as one cell."""
    if text.isascii():
        return min(len(text), max(0, index + direction))
    text = text.replace("\n", "↵")
    if direction > 0:
        return index + len(next(_clusters(text[index:]), ("", 0))[0])
    length = 0
    for cluster, _ in _clusters(text[:index]):
        length = len(cluster)
    return index - length

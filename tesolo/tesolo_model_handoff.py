"""The conversation as text for a CLI agent that takes over a running chat.

Layout and limits are those of TEHarness: the last 40 messages, a short outline
of the earlier ones and 48,000 characters in all.
"""
from __future__ import annotations

import re

from tesolo_providers import _SENSITIVE_VALUES

MESSAGES = 40
SIZE = 48000


def _clean(text):
    """No secrets, no attached images, no long runs of empty lines."""
    text = re.sub(r"\[image-[a-f0-9]{10}\]", "[image omitted]", text)
    text = _SENSITIVE_VALUES.sub("[redacted]", text.replace("\r\n", "\n").replace("\r", "\n").strip())
    return re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+\n", "\n", text)).strip()


def _clip(text, size, lost=0):
    """The beginning and the end of a long message, and how much is left out."""
    if len(text) <= size and not lost:
        return text
    if size <= 1:
        return text[:max(0, size)]
    room = size - len(f"\n…[{len(text) + lost} chars omitted]…\n")
    if size < 260 or room < 80:
        return text[:size-1] + "…"
    mark = f"\n…[{max(1, len(text) + lost - room)} chars omitted]…\n"
    room = min(size - len(mark), len(text))
    head = int(room * .6)
    return text[:head] + mark + text[len(text) - (room - head):]


def _shares(rows, total):
    """Divide the space. What a short message leaves over goes to the longer ones.

    The last six messages count more, and so do the user's own.
    """
    weights = [(2.5 if i >= len(rows) - 6 else 1) * (1.35 if who == "USER" else 1) for i, (who, _) in enumerate(rows)]
    lengths = [len(text) for _, text in rows]
    sizes, active, left = [0] * len(rows), set(range(len(rows))), max(0, total)
    while active and left > 0:
        weight, settled = sum(weights[i] for i in sorted(active)), False
        for i in sorted(active):
            if lengths[i] <= int(left * weights[i] / weight):
                sizes[i] = lengths[i]
                left -= lengths[i]
                active.discard(i)
                settled = True
        if not settled:
            for i in active:
                sizes[i] = int(left * weights[i] / weight)
            spare = left - sum(sizes[i] for i in active)
            for i in sorted(active, reverse=True)[:spare]:
                sizes[i] += 1
            break
    return sizes


def _outline(rows, size):
    """One line for each earlier message, or for a selection of them."""
    title = (f"Earlier conversation outline ({len(rows)} earlier message{'' if len(rows) == 1 else 's'} "
             "before the verbatim window):\n")
    room = size - len(title)
    if not rows or size < 160 or room < 80:
        return "", 0
    chosen = rows
    if len(rows) > 24:
        chosen = rows[:6] + [row for row in rows[6:-10] if row[0] == "USER"][-8:] + rows[-10:]
    width = max(70, min(220, room // len(chosen) - 14))
    lines, used = [], 0
    for who, text in chosen:
        text = " ".join(_clean(text[:4000]).split())
        line = f"- {who}: " + (text if len(text) <= width else text[:width-1] + "…")
        if used + len(line) + 1 > room:
            break
        lines.append(line)
        used += len(line) + 1
    return (title + "\n".join(lines) + "\n\n", len(lines)) if lines else ("", 0)


def speaker(voices, index):
    """Who answered here. Voices are (first message, name) in order."""
    name = ""
    for first, label in voices:
        if first <= index:
            name = label
    return name


def handoff(messages, source, *, name="", folder="", active=(), voices=(), size=SIZE):
    """Text for the next agent, or an empty string when nothing was said yet."""
    rows = []
    for i, message in enumerate(messages):
        text = str(message.get("content") or "").strip()
        if text:
            who = "USER" if message.get("role") == "user" else f"ASSISTANT ({speaker(voices, i) or source})"
            rows.append((who, text))
    if not rows:
        return ""
    facts = [f"workspace: {folder}"] if folder else []
    facts += ["active /" + mode for mode in active]
    head = f"[Context handoff from {source}" + (f' on chat "{name}"' if name else "") + "]\n"
    if facts:
        head += f"({' · '.join(facts)})\n"
    recent = rows[-MESSAGES:]
    while len(recent) > 1 and (len(head) + 260 + sum(len(who) + 2 for who, _ in recent)
                               + 2 * (len(recent) - 1) + 48 * len(recent) > size):
        recent = recent[1:]
    earlier = rows[:len(rows) - len(recent)]
    outline, count = _outline(earlier, min(3200, int(size * .14)))
    tail = (f"\n[End of handed-off conversation ({len(recent)} of {len(rows)} meaningful "
            f"message{'' if len(rows) == 1 else 's'} inline" + (f", {count} earlier outlined above" if count else "")
            + "). Continue helping the user seamlessly from the prior conversation above.]")
    room = max(40, size - len(head) - len(outline) - len(tail)
               - sum(len(who) + 2 for who, _ in recent) - 2 * (len(recent) - 1))
    # Clean only what can end up here. A chat of several megabytes must not hold up the window.
    lost = [0] * len(recent)
    for i, keep in enumerate(_shares(recent, room)):
        (who, text), keep = recent[i], 2 * keep + 2000
        if len(text) > 2 * keep:
            lost[i], text = len(text) - 2 * keep, text[:keep] + text[-keep:]
        recent[i] = who, _clean(text)
    if any(lost) or sum(len(text) for _, text in recent) > room:
        sizes = _shares([(who, text + " " * lost[i]) for i, (who, text) in enumerate(recent)], room)
        recent = [(who, _clip(text, max(16, sizes[i]), lost[i])) for i, (who, text) in enumerate(recent)]
    body = outline + "\n\n".join(f"{who}: {text}" for who, text in recent)
    room = max(120, size - len(head) - len(tail))
    if len(body) > room:
        body = body[:room-1] + "…"
    return (head + body + tail)[:size]

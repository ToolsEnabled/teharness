"""Foreground TESolo continuation commands. Only the chat loop dispatches model turns."""

from __future__ import annotations

from contextlib import closing
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta, timezone
from functools import lru_cache
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import sqlite3
import time


_NAMES = {"goal": "Goal", "loop": "Loop", "scheduler": "Scheduler", "hillclimb": "Hillclimb", "monitor": "Monitor",
          "event-owner": "Event Owner", "task-owner": "Task Owner", "event-planner": "Event Planner"}
_OWNER_MODES = frozenset(("event-owner", "task-owner", "event-planner"))
_ALIASES = {"sheduler": "scheduler", "hillcimb": "hillclimb"}
CYCLE_COMMANDS = tuple("/" + key for key in (*_NAMES, *_ALIASES))
CYCLE_HELP = (
    ("Goal", "/goal 4t finish the tests works toward an objective for up to four turns. Omit 4t to continue until done or blocked. /goal edit changes the objective."),
    ("Loop", "/loop 5m 3t check progress runs now and five minutes after each reply. The default interval is ten minutes. /loop 5 prepares an interval. /loop --cron \"*/15 * * * *\" check progress uses local time."),
    ("Scheduler", "/scheduler 2h 6t watch the build lets the agent choose each wake time for up to two hours or six turns. Both limits are optional. Add min or max after a time or turn count, such as /scheduler 20m min 200m max or 20t min 200t max; a minimum keeps it going until reached. Add 15m interval for a fixed wake spacing. /scheduler wake requests the next turn now."),
    ("Hillclimb", "/hillclimb 10m 4t 30d refine the tests asks for at least ten minutes and four turns, with a 30-second delay. /hillclimb alone improves the current work."),
    ("Monitor", "/monitor watch the build stays alive continuously without stopping on replies, token limits, tool errors or transient failures. Only /monitor stop, /monitor pause or /stop stops it. /monitor edit changes what to monitor."),
    ("Event Owner", "/event-owner <protocol> owns an event-driven workflow end-to-end with living plan updates and wake triggers. Use /event-owner fire [payload] to trigger an immediate wake, or status|pause|resume|wake|edit|restart|stop."),
    ("Task Owner", "/task-owner <task> owns a task end-to-end with a living plan, self-chosen wake checks, and verification until complete. Subcommands: status|pause|resume|wake|fire|edit|restart|stop."),
    ("Event Planner", "/event-planner <workflow> plans and coordinates event-triggered steps and wake checks. Use /event-planner fire [payload] to trigger an event, or status|pause|resume|wake|edit|restart|stop."),
    ("Controls", "Use status, pause, resume, edit, restart or stop after a command. /sheduler and /hillcimb are aliases. Queued messages go first. Only an open chat runs turns. Reopened chats wait for resume."),
    ("Interrupted tools", "Resume keeps confirmed tool results in the same session. If the results are unavailable, review the work first. Restart can repeat actions. /retry handles one prompt without resuming the cycle."),
)
_DEFAULT_TASK = "Improve the current work in this conversation and workspace. Inspect, measure, make a useful change, verify it and repeat."
_REQUEST = re.compile(r"R(?:0\d|[1-9]\d{0,3})(?:\.[1-9]\d*)*$")
_TOKEN = re.compile(r"""("[^"]*"|'[^']*'|\S+)""")
_NUMBER = r"[0-9]+(?:\.[0-9]+)?"
_UNIT = r"(?:ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)"
_TIME_PART = re.compile(rf"({_NUMBER})\s*({_UNIT})", re.I)
_UNITS = {"s": 1, "m": 60, "h": 3600, "d": 86400}
_SINGLES = {"status": "status", "list": "status", "pause": "pause", "wake": "wake", "now": "wake",
            "stop": "stop", "cancel": "stop", "clear": "stop", "off": "stop", "help": "help"}
_ARG = {"goal": "4t finish the tests", "loop": "5m 3t check progress", "scheduler": "2h 6t watch the build",
        "hillclimb": "10m 4t 30d refine the tests", "monitor": "watch the build and report any errors",
        "event-owner": "watch for build failures and triage", "task-owner": "deliver the release end to end",
        "event-planner": "coordinate checks and trigger follow-ups"}


def _seconds(raw, *, unit=0, allow_zero=False):
    text = raw.lstrip("#").strip().lower()
    if unit and re.fullmatch(_NUMBER, text):
        total = float(text) * unit
    else:
        total = 0.
        end = 0
        for part in _TIME_PART.finditer(text):
            if text[end:part.start()].strip() not in ("", "+", ","):
                raise ValueError("Use a duration such as 30s, 5m or 1h30m.")
            value, suffix = part.groups()
            total += float(value) * (.001 if suffix == "ms" else _UNITS[suffix[0]])
            end = part.end()
        if not end or end != len(text):
            raise ValueError("Use a duration such as 30s, 5m or 1h30m.")
    if not math.isfinite(total) or total > 253402300799 or (not allow_zero and total <= 0):
        raise ValueError("Choose a valid duration.")
    return total


def _turns(raw):
    if not re.fullmatch(r"[0-9]+", raw) or int(raw) < 1:
        raise ValueError("Turn counts must be positive whole numbers.")
    return int(raw)


def _delay(raw):
    return _seconds(re.sub(r"^#?(" + _NUMBER + r")d$", r"\1s", raw.lower()), unit=1, allow_zero=True)


def _duration_label(value):
    for suffix, divisor in (("d", 86400), ("h", 3600), ("m", 60)):
        if value and not value % divisor:
            return f"{int(value // divisor)}{suffix}"
    return f"{value:g}s"


def _when(stamp):
    try:
        return datetime.fromtimestamp(stamp).strftime("%Y-%m-%d %H:%M:%S")
    except (OSError, OverflowError, ValueError) as exc:
        raise ValueError("That date falls outside this computer’s clock range.") from exc


def _wake(text, now):
    s = re.sub(r"^(?:in|after|at)\s+", "", text.strip(), flags=re.I)
    try:
        when = now + _seconds(s)
    except ValueError:
        if re.match(r"^\d{4}-\d\d-\d\d[T ]\d\d:\d\d", s):
            when = datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
        else:
            clock = re.fullmatch(r"(\d{1,2}):(\d\d)(?::(\d\d))?\s*(am|pm)?\s*(utc|z)?", s.lower())
            if not clock:
                raise ValueError("Provide a duration, a wall time or an ISO timestamp.")
            hour, minute, second, ampm, utc = clock.groups()
            h = int(hour)
            if ampm:
                if not 1 <= h <= 12:
                    raise ValueError("Use 1 through 12 for an AM or PM hour.")
                h = h % 12 + (12 if ampm == "pm" else 0)
            stamp = datetime.fromtimestamp(now, timezone.utc if utc else None)
            target = stamp.replace(hour=h, minute=int(minute), second=int(second or 0), microsecond=0)
            if target.timestamp() <= now:
                target += timedelta(days=1)
            when = target.timestamp()
    if when <= now:
        raise ValueError("The next wake must be in the future.")
    _when(when)
    return when


@lru_cache(maxsize=64)
def _cron_fields(expr):
    parts = expr.split()
    if len(parts) != 5:
        raise ValueError('Use five cron fields in quotes, such as "*/5 * * * *".')
    result = []
    for col, (text, bounds) in enumerate(zip(parts, ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7)))):
        values = set()
        for item in text.split(","):
            token = re.fullmatch(r"(\*|\d+)(?:-(\d+))?(?:/(\d+))?", item)
            if not token:
                raise ValueError("Invalid cron field.")
            first, last, step = token.groups()
            if first == "*":
                if last is not None:
                    raise ValueError("Use a numeric start for cron ranges.")
                start, end = bounds
            else:
                start = int(first)
                end = int(last) if last is not None else (bounds[1] if step else start)
            if not bounds[0] <= start <= end <= bounds[1] or step and int(step) < 1:
                raise ValueError("Cron field outside its allowed range.")
            values.update(range(start, end+1, int(step or 1)))
        if col == 4 and 7 in values:
            values.discard(7)
            values.add(0)
        result.append(tuple(sorted(values)))
    return (*result, parts[2] == "*", parts[4] == "*")


def _next_cron(expr, now):
    mins, hours, days, months, weekdays, any_day, any_weekday = _cron_fields(expr)
    start = datetime.fromtimestamp(now).date()
    # Eight years includes the longest gap between valid February 29 occurrences.
    for offset in range(8 * 366 + 1):
        day = start + timedelta(days=offset)
        if day.month not in months:
            continue
        dom, dow = day.day in days, (day.weekday() + 1) % 7 in weekdays
        if not (dom and dow if any_day or any_weekday else dom or dow):
            continue
        best = None
        for hour in hours:
            for minute in mins:
                wall = datetime(day.year, day.month, day.day, hour, minute)
                for fold in (0, 1):
                    candidate = wall.replace(fold=fold).timestamp()
                    if candidate > now and datetime.fromtimestamp(candidate) == wall:
                        best = candidate if best is None else min(best, candidate)
        if best is not None:
            return best
    raise ValueError("This cron expression has no matching date.")


def _sub_minute_only(raw):
    text = raw.lstrip("#").strip().lower()
    parts = list(_TIME_PART.finditer(text))
    if not parts:
        return False
    return all(part.group(2) in ("ms", "s", "sec", "secs", "second", "seconds") for part in parts)


def _parse(mode, body, *, active=False):
    words = list(_TOKEN.finditer(body))
    if not words:
        if mode == "hillclimb" and not active:
            return "start", {}, _DEFAULT_TASK
        return "status", {}, ""
    head = words[0].group().lower()
    if len(words) == 1 and head in _SINGLES:
        return _SINGLES[head], {}, ""
    if head == "edit":
        objective = body[words[0].end():].strip()
        if not objective:
            raise ValueError(f"Use /{mode} edit followed by your new objective.")
        return "edit", {}, objective
    if mode in _OWNER_MODES and head == "fire":
        payload = body[words[0].end():].strip()
        return "fire", {}, payload
    if mode in _OWNER_MODES:
        if head in ("resume", "restart"):
            if len(words) > 1:
                raise ValueError(f"Use /{mode} edit to change the objective.")
            return head, {}, ""
        index = 1 if head == "--" else 0
        objective = body[words[index].start():].strip() if index < len(words) else ""
        if not objective:
            raise ValueError(f"Use /{mode} {_ARG[mode]}.")
        return "start", {}, objective
    if mode == "monitor":
        if head in ("resume", "restart"):
            if len(words) > 1:
                raise ValueError("Use /monitor edit to change the objective.")
            return head, {}, ""
        index = 1 if head == "--" else 0
        objective = body[words[index].start():].strip() if index < len(words) else ""
        if not objective:
            raise ValueError(f"Use /monitor {_ARG['monitor']}.")
        return "start", {}, objective
    start = head in ("resume", "restart") or (mode=="loop" and head=="start")
    action = head if start else "start"
    index = int(start)
    options = {}

    def take(key, value):
        if key in options:
            raise ValueError("A setting was supplied twice.")
        options[key] = value

    def word(pos):
        return words[pos].group() if pos < len(words) else ""

    def after():
        nonlocal index
        index += 1
        if index == len(words):
            raise ValueError(f"Missing value after {word(index-1)}.")
        arg = word(index)
        return arg[1:-1] if arg.startswith(("'",'"')) else arg

    def set_time(value, *, sub_minute=False):
        if mode == "loop":
            take("interval", value)
        elif mode == "hillclimb" and ("duration" in options or
                                     ("turns" in options and "delay" not in options and sub_minute)):
            take("delay", value)
        else:
            take("duration", value)

    while index < len(words):
        token = word(index).lower()
        nxt = word(index + 1).lower()
        if token.startswith(("'", '"')):
            break
        if token == "--":
            index += 1
            break
        if mode == "scheduler" and nxt in ("min", "max", "interval") and (
                re.fullmatch(rf"#?({_NUMBER}{_UNIT})+", token) or re.fullmatch(r"#?\d+t", token)):
            if re.fullmatch(r"#?\d+t", token):
                if nxt == "interval":
                    raise ValueError("Use a time for the interval, such as 15m interval.")
                take("turns" if nxt == "max" else "min_turns", _turns(token.lstrip("#")[:-1]))
            else:
                take({"max": "duration", "min": "min_duration", "interval": "wake_every"}[nxt], _seconds(token))
            index += 1
        elif mode == "goal" and token in ("--standard", "--harness"):
            pass
        elif token in ("-t", "--turns", "--min-turns" if mode == "hillclimb" else "--max-turns"):
            take("turns", _turns(after()))
        elif match := re.fullmatch(r"(?:#?(\d+)t|x(\d+)|(?:(?:min|max)[_-]?)?turns[=:](\d+))", token):
            take("turns", _turns(next(x for x in match.groups() if x)))
        elif token.lstrip("#").isdigit() and nxt in ("turn", "turns"):
            take("turns", _turns(token.lstrip("#")))
            index += 1
        elif mode in ("goal", "loop") and re.fullmatch(r"#\d+", token):
            take("turns", _turns(token[1:]))
        elif mode == "loop" and token in ("cron", "--cron"):
            take("cron", " ".join(after().split()))
        elif mode == "loop" and token in ("--interval", "-m"):
            take("interval", _seconds(after(), unit=60))
        elif mode == "loop" and token.startswith("interval="):
            take("interval", _seconds(token.split("=", 1)[1], unit=60))
        elif mode == "loop" and token == "every":
            raw = after()
            if re.fullmatch(_UNIT, raw, flags=re.I):
                raw = "1" + raw
            elif re.fullmatch(_NUMBER, raw):
                raw += after()
            take("interval", _seconds(raw))
        elif mode == "hillclimb" and token in ("-d", "--delay"):
            take("delay", _delay(after()))
        elif mode == "hillclimb" and (match := re.fullmatch(r"(?:delay|wait|d)[=:](.+)", token)):
            take("delay", _delay(match[1]))
        elif mode == "hillclimb" and re.fullmatch(rf"#?{_NUMBER}d", token):
            take("delay", _delay(token))
        elif mode in ("hillclimb", "scheduler") and token in (
                ("-m", "--min", "--min-time") if mode=="hillclimb" else ("-m", "--max", "--max-time")):
            take("duration", _seconds(after(), unit=60, allow_zero=mode=="hillclimb"))
        elif mode in ("hillclimb", "scheduler") and (match := re.fullmatch(r"(?:min|max|time|(?:max|min)[_-]?time)[=:](.+)", token)):
            take("duration", _seconds(match[1], unit=60, allow_zero=mode=="hillclimb"))
        elif mode != "goal" and re.fullmatch(rf"#?{_NUMBER}", token) and re.fullmatch(_UNIT, nxt):
            combined = token + nxt
            set_time(_seconds(combined, allow_zero=mode=="hillclimb"), sub_minute=_sub_minute_only(combined))
            index += 1
        elif mode!="goal" and re.fullmatch(rf"#?({_NUMBER}{_UNIT})+", token):
            set_time(_seconds(token, allow_zero=mode=="hillclimb"), sub_minute=_sub_minute_only(token))
        elif mode!="goal" and token.isdecimal():
            if not set(options).intersection({"duration","interval","cron"}) and (
                    mode!="scheduler" or nxt.isdecimal()):
                set_time(_seconds(token, unit=60, allow_zero=mode=="hillclimb"))
            elif "turns" not in options and set(options).intersection({"duration","interval","cron"}):
                take("turns", _turns(token))
            elif mode=="hillclimb" and "delay" not in options and "turns" in options:
                take("delay", _seconds(token, unit=60, allow_zero=True))
            else:
                break
        elif (token.startswith("--") or token in ("-m", "-d")
              or re.fullmatch(r"[-+]\d+(?:\.\d+)?[smhdt]?", token)
              or re.match(r"^(?:turns|(?:min|max)[-_]?(?:time|turns)?|delay|interval|wait)[=:]", token)):
            raise ValueError(f"Invalid /{mode} option. Use /{mode} help.")
        else:
            break
        index += 1

    objective = body[words[index].start():].strip() if index < len(words) else ""
    if mode == "loop":
        if "cron" in options and "interval" in options:
            raise ValueError("Choose a cron schedule or a fixed interval.")
        if "cron" in options:
            _cron_fields(options["cron"])
        elif "interval" not in options:
            trail = re.search(rf"\s+every\s+(({_NUMBER})?\s*{_UNIT})$", objective, re.I)
            if trail:
                take("interval", _seconds(("" if trail[2] else "1") + trail[1].strip()))
                objective = objective[:trail.start()].strip()
    if action in ("resume", "restart"):
        if objective:
            raise ValueError(f"Use /{mode} edit to change the objective.")
        return action, options, ""
    if not objective:
        if options and active:
            return "update", options, ""
        if mode == "hillclimb":
            objective = _DEFAULT_TASK
        elif mode == "loop" and options:
            return "setup", options, ""
        else:
            raise ValueError(f"Use /{mode} {_ARG[mode]}.")
    return action, options, objective


_COMMENT = re.compile(r"<!--\s*(?:(GOAL|LOOP|SCHEDULER|HILLCLIMB|EVENT_OWNER|TASK_OWNER|EVENT_PLANNER|OWNER)_)?(DONE|STOP|ACHIEVED|COMPLETE|CANCELLED|BLOCKED|WAKE)(?:\s*:\s*(.*?))?\s*-->", re.I)
_BRACKET = re.compile(r"\[(?:TEHarness|TESolo)\s+wake\s*:\s*(.*?)\]", re.I)
_FENCE = re.compile(r"^ {0,3}(\x60{3,}|~{3,})")


def _outcome(mode, answer):
    """Only standalone control lines outside code are interpreted. Preserve quoted examples."""
    if mode == "monitor":
        return "", "", answer
    norm_mode = mode.replace("-", "_")
    fence = ""
    kept = []
    result = detail = ""
    for line in answer.splitlines(keepends=True):
        opening = _FENCE.match(line)
        if fence:
            if opening and opening[1].startswith(fence) and not line[opening.end():].strip():
                fence = ""
        elif opening:
            fence = opening[1]
        elif not line.startswith(("    ", "\t")):
            marker = _COMMENT.fullmatch(line.strip())
            bracket = _BRACKET.fullmatch(line.strip()) if (mode == "scheduler" or mode in _OWNER_MODES) else None
            if marker or bracket:
                if bracket:
                    prefix, tag, value = norm_mode, "wake", bracket[1]
                else:
                    prefix, tag, value = (marker[1] or "").lower(), marker[2].lower(), marker[3]
                    if tag == "wake" and not prefix:
                        prefix = norm_mode if (mode == "scheduler" or mode in _OWNER_MODES) else "scheduler"
                    if prefix == "owner" and mode in _OWNER_MODES:
                        prefix = norm_mode
                can_wake = mode == "scheduler" or mode in _OWNER_MODES
                valid = (prefix == norm_mode and (tag != "wake" or can_wake) and
                         (tag != "stop" or mode == "loop") and (not value or tag in ("wake","blocked")))
                if valid:
                    if not result or result == "wake" or tag in ("blocked","cancelled"):
                        result, detail = tag, (value or "").strip()
                    continue
        kept.append(line)
    return result, detail, re.sub(r"\r?\n\Z", "", "".join(kept)) if result else answer


def _note(text):
    return " ".join("".join(c for c in text if c.isprintable() or c.isspace()).split())


@dataclass(frozen=True)
class CycleTurn:
    id: str
    label: str
    prompt: str
    mode: str
    retry: bool = False


@dataclass
class _Job:
    objective: str
    request_id: str = ""
    state: str = "active"
    count: int = 0
    turns: int | None = None
    duration: float = 0
    delay: float = 0
    interval: float = 600
    cron: str = ""
    due: float = 0
    began: float = 0
    elapsed: float = 0
    deadline: float = 0
    reminders: int = 0
    note: str = ""
    interrupted: str = ""
    min_turns: int = 0
    min_duration: float = 0
    wake_every: float = 0
    transient_retries: int = 0

    def elapsed_at(self, now):
        return self.elapsed + (max(0., now-self.began) if self.state == "active" else 0.)

    def suspend(self, state, now, note):
        self.elapsed = self.elapsed_at(now)
        self.state, self.note, self.due = state, note, 0.

    def adjust(self, mode, options, now):
        for key, value in options.items():
            setattr(self, key, value)
        if "interval" in options:
            self.cron = ""
        if "duration" in options and mode == "scheduler":
            self.deadline = now + self.duration
            _when(self.deadline)
        if self.delay or self.interval or self.wake_every:
            _when(now + max(self.delay, self.interval, self.wake_every))
        if mode == "scheduler":
            if self.min_duration and self.duration and self.min_duration > self.duration:
                raise ValueError("The minimum time cannot be longer than the maximum time.")
            if self.min_turns and self.turns and self.min_turns > self.turns:
                raise ValueError("The minimum turns cannot be more than the maximum turns.")
        if self.cron:
            _next_cron(self.cron, now)

    def exhausted(self, mode, now):
        if mode == "monitor":
            return ""
        if mode != "hillclimb" and self.turns is not None and self.count >= self.turns:
            return "Turn limit reached."
        if mode == "scheduler" and self.deadline and now >= self.deadline:
            return "Time limit reached."
        return ""

    def floor(self, now):
        return max(0, self.duration-self.elapsed_at(now)), max(0, (self.turns or 0)-self.count)

    def minimum_left(self, now):
        return max(0, self.min_duration-self.elapsed_at(now)), max(0, self.min_turns-self.count)

    def prompt(self, mode, now):
        title = _NAMES[mode]
        turn = f"{title} turn {self.count + 1}"
        if mode not in ("hillclimb", "monitor") and self.turns:
            turn += f" of {self.turns}"
        if mode == "goal":
            instructions = ("Keep working toward the objective and verify the result. When achieved, end with "
                            "<!-- GOAL_ACHIEVED --> on its own line. If you need input, use <!-- GOAL_BLOCKED: reason -->.")
        elif mode == "loop":
            instructions = ("Perform one check now. The chat handles the next interval. "
                            "If further checks are unnecessary, finish with <!-- LOOP_STOP --> on its own line.")
        elif mode == "scheduler":
            instructions = ("Choose the next useful time to continue. End with exactly one separate line, "
                            "<!-- SCHEDULER_WAKE: 15m | reason --> with your chosen duration or ISO time, "
                            "<!-- SCHEDULER_DONE --> when complete, or <!-- SCHEDULER_BLOCKED: reason --> if blocked. "
                            "The chat handles waking. Do not create other timers.")
            if self.deadline:
                instructions += f" The remaining time is {_duration_label(max(0., self.deadline-now))}."
            if self.wake_every:
                instructions += (f" The chat wakes you every {_duration_label(self.wake_every)}, "
                                 "so you do not need to choose a wake time.")
            if self.min_duration or self.min_turns:
                seconds, turns = self.minimum_left(now)
                left = ([_duration_label(math.ceil(seconds))] if seconds else []) + ([f"{turns} turns"] if turns > 1 else [])
                if left:
                    instructions += (" Do not mark this complete yet. The remaining minimum, including this turn, is "
                                     + " and ".join(left) + ".")
            if self.reminders:
                instructions += " The last response did not specify a valid next wake. Provide the required line."
        elif mode == "monitor":
            instructions = (
                "Live monitor mode is active. Do not stop monitoring. "
                "Use your available tools to inspect current state, report any changes, anomalies or status updates concisely, "
                "and keep monitoring continuously. Completion or stop markers are ignored; only the user can stop /monitor."
            )
            if self.reminders:
                instructions += " The previous check hit a temporary error. Re-check live state now and keep monitoring."
        elif mode in _OWNER_MODES:
            tag_prefix = mode.upper().replace("-", "_")
            role_note = {
                "event-owner": "You OWN this event protocol end-to-end. Maintain a clear living plan and respond to event triggers and checks.",
                "task-owner": "You OWN this task end-to-end. Maintain a clear living plan, execute steps, verify results, and schedule follow-up checks as needed.",
                "event-planner": "You are the Event Planner for this workflow. Maintain the living event plan, coordinate triggers, and schedule follow-up checks.",
            }[mode]
            instructions = (
                f"{role_note} End with exactly one separate line: "
                f"<!-- {tag_prefix}_WAKE: 15m | reason --> to schedule your next check, "
                f"<!-- {tag_prefix}_DONE --> when complete, or <!-- {tag_prefix}_BLOCKED: reason --> if user input is required."
            )
            if self.note:
                instructions += f" Event context: {self.note}"
        else:
            seconds, turns = self.floor(now)
            instructions = ("Inspect the current result, improve it and verify the change. "
                            "If further progress requires input, use <!-- HILLCLIMB_BLOCKED: reason --> on its own line. ")
            if self.reminders:
                instructions += (f"Your previous reply signalled done before the minimum floor was met "
                                 f"({_duration_label(seconds)} and {turns} turn(s) remaining). Keep improving and verifying. ")
            if seconds or turns > 1:
                instructions += f"Remaining minimum effort includes this turn, {_duration_label(seconds)} and {turns} turns."
            else:
                instructions += "When verified improvements are complete, end with <!-- HILLCLIMB_DONE --> on its own line."
        if self.transient_retries and mode != "monitor":
            instructions += " The previous turn was interrupted by a temporary connection or hub restart; continue from where you left off."
        return f"{turn}\n{instructions}\n\n{self.objective}"


class Cycles:
    """One foreground chat. No timer, background dispatch, external network or tool execution."""

    def __init__(self, root, sid, scope, clock=time.time, record_goal=None):
        self._clock, self._record_goal = clock, record_goal
        self._sid = str(sid)
        self._scope = _digest(scope)
        self._key = _digest(self._sid + "\0" + self._scope)
        self._file = Path(root)/".cycles"/"state.sqlite3" if root is not None else None
        self._revision = 0
        self._jobs = {}
        self._setup = {}
        self._turn = None
        self._fault = ""
        self._touched = self._clock()
        if self._file is not None and self._file.exists():
            try:
                self._load()
            except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, AttributeError):
                self._fail("Could not open saved continuation settings. No turns will run.")

    def rebind_scope(self, scope):
        # Keep active cycles, SQLite key/revision, and clock intact when the same server reports its model name.
        self._scope = _digest(scope)

    def _db(self):
        self._file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self._file.is_symlink() or self._file.parent.is_symlink():
            raise ValueError("Unsafe continuation settings path.")
        connection = sqlite3.connect(self._file, timeout=.25)
        try:
            if os.name == "posix":
                os.chmod(self._file, 0o600)
            connection.execute("CREATE TABLE IF NOT EXISTS cycles (chat TEXT PRIMARY KEY, rev INTEGER, settings TEXT)")
            return connection
        except BaseException:
            connection.close()
            raise

    def _load(self):
        with closing(self._db()) as db:
            row = db.execute("SELECT rev,settings FROM cycles WHERE chat=?", (self._key,)).fetchone()
        if row:
            self._revision, raw = row
            data = json.loads(raw)
            self._jobs = {mode:_Job(**values) for mode, values in data["jobs"].items() if mode in _NAMES}
            if not isinstance(data["setup"],dict) or not set(data["setup"]).issubset({"interval","cron","turns"}):
                raise ValueError("Invalid saved loop settings.")
            self._setup = data["setup"]
            for job in self._jobs.values():
                if (not isinstance(job.objective,str) or not isinstance(job.note,str) or not isinstance(job.interrupted,str)
                        or job.state not in ("active","paused","blocked","limit","completed","cancelled")
                        or type(job.count) is not int or job.count < 0 or not isinstance(job.cron,str)
                        or (job.turns is not None and (type(job.turns) is not int or job.turns < 1))
                        or any(not math.isfinite(v) or v<0 for v in (job.interval,job.delay,job.duration,job.elapsed,
                                                                 job.min_duration,job.wake_every))
                        or type(job.min_turns) is not int or job.min_turns < 0
                        or type(job.transient_retries) is not int or job.transient_retries < 0):
                    raise ValueError("Invalid saved continuation state.")
                if job.state == "active":
                    job.suspend("paused", data["stamp"], "Chat reopened. Use resume to continue.")

    def _fail(self, message):
        self._jobs.clear()
        self._setup.clear()
        self._turn = None
        self._fault = message
        return False

    def _save(self):
        if self._file is None:
            return True
        try:
            payload = json.dumps({"jobs":{mode:asdict(job) for mode, job in self._jobs.items()},
                                  "setup":self._setup,"stamp":self._clock()},allow_nan=False)
            with closing(self._db()) as db, db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT rev FROM cycles WHERE chat=?", (self._key,)).fetchone()
                if (row[0] if row else 0) != self._revision:
                    return self._fail("The chat changed in another window. Reopen it to continue.")
                db.execute("INSERT OR REPLACE INTO cycles VALUES (?,?,?)",
                           (self._key, self._revision+1, payload))
            self._revision += 1
            return True
        except (OSError, sqlite3.Error, ValueError, TypeError):
            return self._fail("Could not save continuation settings. All automatic turns have paused.")

    def touch(self):
        """Mark a human interaction without changing the chosen cadence or restarting work."""
        self._touched = self._clock()

    def owns(self, turn_id):
        return self._turn is not None and self._turn.id == turn_id

    def mark_actions(self, turn):
        if turn.mode == "monitor":
            return
        # Persist only an opaque marker. The actual results never leave the
        # running app and must still pass the model and workspace checks.
        job = self._jobs.get(turn.mode)
        if self.owns(turn.id):
            job.interrupted = turn.id
        elif job and job.state=="paused" and not job.interrupted:
            # A final CLI tool report can arrive while a mode-specific pause
            # is waiting for the running client to stop.
            job.interrupted = turn.id
            self._save()

    def release_active(self, mode=None):
        """Release an in-flight cycle turn (for live steering) while advancing cadence cleanly."""
        if self._turn is None:
            return
        if mode is not None and self._turn.mode != mode:
            return
        active_mode = self._turn.mode
        self._turn = None
        now = self._clock()
        job = self._jobs.get(active_mode)
        if job and job.state == "active":
            if active_mode == "monitor":
                job.interrupted = ""
                job.due = now
            elif active_mode == "loop":
                try:
                    job.due = _next_cron(job.cron, now) if job.cron else now + job.interval
                except (ValueError, OverflowError, OSError):
                    job.due = now + max(1.0, job.interval)
            elif active_mode == "hillclimb":
                job.due = now + max(0.0, job.delay)
            self._save()

    def observe_manual_turn(self, answer):
        """Honor cycle completion/wake markers emitted on a steered or manual reply."""
        if not answer or not self._jobs:
            return ""
        now = self._clock()
        notices = []
        changed = False
        for mode, job in self._jobs.items():
            if job.state != "active" or mode == "monitor":
                continue
            tag, value, _ = _outcome(mode, answer)
            if not tag:
                continue
            if tag == "cancelled":
                job.suspend("cancelled", now, "Cancelled.")
                notices.append(f"{_NAMES[mode]} cancelled · {job.note}")
                changed = True
            elif tag == "blocked":
                job.suspend("blocked", now, _note(value) or "Waiting for input.")
                notices.append(f"{_NAMES[mode]} blocked · {job.note}")
                changed = True
            elif tag in ("done", "complete", "achieved", "stop"):
                if mode == "hillclimb" and any(job.floor(now)):
                    job.reminders += 1
                    changed = True
                elif mode == "scheduler" and any(job.minimum_left(now)):
                    pass
                else:
                    job.suspend("completed", now, "Complete.")
                    notices.append(f"{_NAMES[mode]} completed · {job.note}")
                    changed = True
            elif tag == "wake" and (mode == "scheduler" or mode in _OWNER_MODES) and not job.wake_every:
                spec, _, reason = value.partition("|")
                try:
                    job.due = _wake(spec, now)
                    job.reminders = 0
                    job.note = _note(reason)
                    changed = True
                except (OSError, ValueError, OverflowError):
                    pass
        if changed:
            self._save()
        return "\n".join(notices)

    def running(self):
        """Names of the continuations that are active now."""
        return [mode for mode, job in self._jobs.items() if job.state == "active"]

    def snapshot(self):
        return {mode:replace(job) for mode, job in self._jobs.items()}, dict(self._setup)

    def adopt(self, saved):
        """Go on with the continuations of the same chat under another model."""
        self._jobs, self._setup = saved
        self._save()

    def has_active_monitor(self):
        job = self._jobs.get("monitor")
        return bool(job and job.state == "active")

    def has_active_cycle(self):
        return bool(self._turn) or any(job.state == "active" for job in self._jobs.values())

    @staticmethod
    def _review(mode):
        return f"Tools may have run. Review their effects before using /{mode} restart."

    def clean(self, answer):
        """Use before finish. Only a currently owned turn can emit control lines."""
        return _outcome(self._turn.mode, answer)[2] if self._turn and answer else answer

    def _cancel(self, mode):
        if self._turn is not None and self._turn.mode == mode:
            self._turn = None

    def _pause(self, mode, now, reason):
        self._cancel(mode)
        self._jobs[mode].suspend("paused", now, reason)

    def pause(self, reason="Paused by user.", *, include_monitor=True):
        changed = False
        for mode, job in self._jobs.items():
            if not include_monitor and mode == "monitor":
                continue
            if job.state == "active":
                self._pause(mode, self._clock(), reason)
                changed = True
        if changed:
            return "Continuations paused." if self._save() else self._fault
        return ""

    def clear(self):
        if not (self._jobs or self._setup):
            return ""
        self._turn = None
        self._jobs.clear()
        self._setup.clear()
        return "Continuations cleared." if self._save() else self._fault

    def _status(self, mode, *, short=False):
        job = self._jobs.get(mode)
        if not job:
            if mode == "loop" and self._setup:
                ready = self._setup.get("cron") or _duration_label(self._setup.get("interval", 600))
                if "turns" in self._setup:
                    ready += f" · {self._setup['turns']} turns"
                return f"Loop setup · {ready}. Use /loop followed by the task to begin."
            return f"No {mode} set. Try /{mode} {_ARG[mode]}."
        parts = [_NAMES[mode], "live" if (mode == "monitor" and job.state == "active") else job.state]
        if job.turns:
            parts.append(f"{job.count}/{job.turns}" + (" minimum" if mode=="hillclimb" else "") + " turns")
        else:
            parts.append(f"{job.count} turns")
        if job.state=="active":
            if self._turn and self._turn.mode==mode:
                parts.append("running")
            elif job.deadline and job.due >= job.deadline:
                parts.append("no wake before the time limit")
            elif job.due > self._clock():
                parts.append("next " + _when(job.due))
            else:
                parts.append("ready")
        if short:
            return " · ".join(parts)
        if job.request_id:
            parts.append(job.request_id)
        if mode == "scheduler" and job.deadline:
            parts.append("until " + _when(job.deadline))
        if mode == "scheduler" and job.min_turns:
            parts.append(f"minimum {job.min_turns} turns")
        if mode == "scheduler" and job.min_duration:
            parts.append("minimum time " + _duration_label(job.min_duration))
        if mode == "scheduler" and job.wake_every:
            parts.append("every " + _duration_label(job.wake_every))
        if mode == "hillclimb":
            parts.append("minimum time " + _duration_label(job.duration))
            parts.append("delay " + _duration_label(job.delay))
        if mode == "loop":
            parts.append("cron " + job.cron if job.cron else "every " + _duration_label(job.interval))
        if mode == "monitor" and job.state == "active":
            parts.append("continuous · /monitor stop to end")
        if job.note:
            parts.append(job.note)
        return " · ".join(parts) + "\n" + job.objective

    def summary(self):
        if self._fault:
            return self._fault
        return "   ".join(self._status(mode, short=True) for mode,job in self._jobs.items()
                          if job.state in ("active","paused","blocked"))


    def command(self, line, *, receipt="", queue_paused=False):
        match = re.fullmatch(r"/([A-Za-z-]+)(?:\s+([\s\S]*))?", line.strip())
        if not match or "/" + match[1].lower() not in CYCLE_COMMANDS:
            return None
        if self._fault:
            raise ValueError(self._fault)
        name = match[1].lower()
        mode = _ALIASES.get(name,name)
        current = self._jobs.get(mode)
        action, options, objective = _parse(mode, (match[2] or "").strip(),
                                           active=bool(current and current.state in ("active","paused","blocked")))
        now = self._clock()
        self.touch()
        if action=="help":
            return next(text for title,text in CYCLE_HELP if title==_NAMES[mode]) + "\n" + "\n".join(
                text for _, text in CYCLE_HELP[-2:])
        if action=="status":
            return self._status(mode)
        if current and current.state=="active":
            running = self._turn and self._turn.mode==mode
            # Resume is idempotent. Only an explicit restart should replace
            # a live turn, and only wake advances a pending timer.
            if ((action=="wake" and running) or
                    (action=="resume" and (running or not current.exhausted(mode,now)))):
                if not options:
                    return self._status(mode)
                action = "update"
        if mode != "monitor" and current and action in ("resume","wake") and current.interrupted and current.interrupted!=receipt:
            raise ValueError(self._review(mode))
        if current and queue_paused and action in ("resume","wake","restart"):
            # Do not arm an invisible second attempt behind a paused retry.
            return f"Queue paused. Review drafts with /queue edit first, then repeat /{mode} {action}."
        if mode=="loop" and action in ("setup","start"):
            defaults = dict(self._setup)
            if "interval" in options or "cron" in options:
                defaults.pop("cron",None)
                defaults.pop("interval",None)
            options = defaults | options
        if action=="setup":
            if "cron" in options:
                _next_cron(options["cron"],now)
            self._setup = options
            self._jobs.pop(mode,None)
            if not self._save():
                raise ValueError(self._fault)
            return "Loop settings saved. Use /loop followed by your task to begin."
        if action=="stop":
            self._cancel(mode)
            self._jobs.pop(mode,None)
            if mode=="loop":
                self._setup.clear()
            if not self._save():
                raise ValueError(self._fault)
            return _NAMES[mode]+" stopped."
        if not current and action!="start":
            raise ValueError(f"No {mode} is set. Use /{mode} {_ARG[mode]}.")
        record = None
        if action=="pause":
            self._pause(mode,now,"Paused by user.")
        elif action=="fire":
            current.state="active"
            current.due=now
            current.reminders=0
            current.note=_note(objective) if objective else "Event fired."
        elif action=="edit":
            current.objective = objective
            if mode == "monitor":
                current.interrupted = ""
                if self._turn and self._turn.mode==mode:
                    self._cancel(mode)
                    current.due = now
            elif current.interrupted:
                current.interrupted = secrets.token_hex(16)
                self._pause(mode,now,self._review(mode))
            elif self._turn and self._turn.mode==mode:
                self._cancel(mode)
                current.due = now
        elif action=="update":
            job = _Job(**asdict(current))
            job.adjust(mode,options,now)
            if mode=="loop" and ("interval" in options or "cron" in options):
                job.due = _next_cron(job.cron,now) if job.cron else now + job.interval
            if mode=="hillclimb" and "delay" in options and job.state=="active" and job.count:
                job.due = now + job.delay
            self._jobs[mode] = job
        else:
            if action=="start":
                rid = ""
                if mode=="goal" and _REQUEST.fullmatch(objective.split(None,1)[0]):
                    words = objective.split(None,1)
                    if len(words)==1:
                        raise ValueError("Add the goal after the request ID.")
                    rid,objective = words
                    record = rid,objective
                job = _Job(objective,request_id=rid,began=now,due=now)
            else:
                job = _Job(**asdict(current))
                if action=="restart":
                    job.interrupted = ""
                    job.elapsed = job.count = 0
                    job.deadline = now+job.duration if mode=="scheduler" and job.duration else 0
                else:
                    if mode == "monitor":
                        job.interrupted = ""
                    job.elapsed = job.elapsed_at(now)
                    if mode == "hillclimb" and "duration" in options and options["duration"] > 0 and job.elapsed >= options["duration"]:
                        options["duration"] = job.elapsed + options["duration"]
                    if mode!="hillclimb" and "turns" in options and options["turns"] <= job.count:
                        options["turns"] += job.count
                    exhausted = job.exhausted(mode,now)
                    if exhausted and action=="wake":
                        raise ValueError(f"{exhausted} Use /{mode} restart to start the same task again.")
                    if mode!="hillclimb" and job.turns and job.count>=job.turns and "turns" not in options:
                        job.count = 0
                    if job.deadline and job.deadline<=now:
                        job.deadline = now+job.duration
                job.began = job.due = now
                job.state,job.note,job.reminders,job.transient_retries = "active","",0,0
            job.adjust(mode,options,now)
            self._cancel(mode)
            if mode=="loop":
                self._setup.clear()
            partners = {"goal":("hillclimb","monitor"),"hillclimb":("goal","monitor"),"monitor":("goal","hillclimb")}.get(mode,())
            for partner in partners:
                if partner in self._jobs and self._jobs[partner].state=="active":
                    self._pause(partner,now,f"Paused when /{mode} started.")
            self._jobs[mode] = job
        if not self._save():
            raise ValueError(self._fault)
        notice = self._status(mode)
        if record:
            if self._record_goal is None:
                notice += "\nThe request ID is saved in this chat only."
            else:
                try:
                    outcome = self._record_goal(*record)
                    if outcome is False:
                        notice += "\nCould not register the request. The goal is saved in this chat."
                except Exception:
                    notice += "\nCould not register the request. The goal is saved in this chat."
        return notice

    def poll(self, scope, ready=True, metered=False, *, receipt="", monitor_ready=None):
        """Reserve at most one turn. The caller owns focus, queue and resource availability."""
        if self._fault:
            return None
        if _digest(scope) != self._scope:
            self.pause("The workspace, model or instance changed.")
            return None
        if self._turn:
            return None
        now = self._clock()
        m_ready = ready if monitor_ready is None else monitor_ready
        dirty = False
        waiting = []
        for mode, job in self._jobs.items():
            if job.state != "active":
                continue
            exhausted = job.exhausted(mode,now)
            if exhausted:
                job.suspend("limit",now,exhausted)
                dirty = True
            elif mode != "monitor" and job.interrupted and job.interrupted!=receipt:
                job.suspend("paused",now,self._review(mode))
                dirty = True
            elif (m_ready if mode == "monitor" else ready) and job.due<=now:
                if mode == "monitor" and job.interrupted:
                    job.interrupted = ""
                    dirty = True
                waiting.append((job.due,mode))
        if dirty and not self._save():
            return None
        if not waiting:
            return None
        mode = min(waiting,key=lambda item:item[0])[1]
        # Move the current mode behind equally due work. Never accumulate missed ticks.
        job = self._jobs.pop(mode)
        self._jobs[mode] = job
        turn = CycleTurn(secrets.token_hex(16),_NAMES[mode],job.prompt(mode,now),mode,
                         False if mode == "monitor" else bool(job.interrupted))
        job.count += 1
        job.note = ""
        if not self._save():
            return None
        self._turn = turn
        return turn

    def finish(self, turn_id, kind, answer="", *, reusable=False, transient=False):
        """Complete an owned turn exactly once. Ignore stale completion events."""
        if not self.owns(turn_id):
            return ""
        mode = self._turn.mode
        self._turn = None
        now = self._clock()
        job = self._jobs[mode]
        if mode == "monitor":
            job.interrupted = ""
            job.transient_retries = 0
            if kind == "done":
                job.reminders = 0
                job.due = now
                job.note = ""
            elif kind in ("length", "partial"):
                job.reminders = 0
                job.due = now
                job.note = "Continuing after reply limit." if kind == "length" else "Continuing after partial reply."
            else:
                job.reminders += 1
                backoff = min(30.0, float(2 ** min(job.reminders - 1, 5)))
                job.due = now + backoff
                job.note = f"Auto-retrying in {int(backoff)}s after {kind} (#{job.reminders})."
            if not self._save():
                return self._fault
            return job.note
        if (kind == "restarted" or (kind == "error" and transient)) and (not job.interrupted or reusable):
            job.transient_retries += 1
            backoff = min(300.0, float(15 * (2 ** min(job.transient_retries - 1, 5))))
            job.due = now + backoff
            job.note = f"Hub/connection interrupted; auto-retrying in {int(backoff)}s (#{job.transient_retries})."
            if not self._save():
                return self._fault
            return job.note
        if kind!="done" or not (answer or "").strip():
            reason = {"length":"Reply limit reached.","cancelled":"Turn stopped.",
                      "error":"The model could not finish this turn."}.get(kind,"No complete reply.")
            self.pause(reason)
            action = f"Use /{mode} resume."
            if job.interrupted:
                action = (f"/{mode} resume keeps completed tool results." if reusable else self._review(mode))
            return self._fault or f"{reason} Continuations paused. {action}"
        acted = bool(job.interrupted)
        job.interrupted = ""
        job.transient_retries = 0
        tag, value, _ = _outcome(mode,answer)
        notice = ""
        if tag=="cancelled":
            job.suspend("cancelled",now,"Cancelled.")
        elif tag=="blocked":
            job.suspend("blocked",now,_note(value) or "Waiting for input.")
        elif tag in ("done","complete","achieved","stop") and (mode!="hillclimb" or not any(job.floor(now))) and (
                mode!="scheduler" or not any(job.minimum_left(now))):
            job.suspend("completed",now,"Complete.")
        elif stop := job.exhausted(mode,now):
            job.suspend("limit",now,stop)
        elif mode=="hillclimb" and tag in ("done","complete","achieved","stop"):
            job.reminders += 1
            job.due = now + job.delay
            rem_s, rem_t = job.floor(now)
            notice = f"Minimum floor not met yet ({_duration_label(rem_s)}, {rem_t} turn(s) remaining). Continuing hillclimb."
        elif mode=="scheduler":
            spec, _, reason = value.partition("|")
            early = tag in ("done","complete","achieved","stop")
            try:
                if job.wake_every or early:
                    job.due = now + (job.wake_every or 300)
                    _when(job.due)
                    job.reminders = 0
                    job.note = ("Minimum not reached yet. Continuing." if early
                                else _note(reason) if tag=="wake" else "")
                else:
                    if tag!="wake":
                        raise ValueError("Missing wake time.")
                    job.due = _wake(spec,now)
                    job.reminders = 0
                    job.note = _note(reason)
            except (OSError,ValueError,OverflowError):
                job.reminders += 1
                if acted:
                    # Repeating the same objective just to obtain a wake
                    # could repeat effects from this otherwise complete turn.
                    job.interrupted = turn_id
                    job.suspend("paused",now,"No valid wake time. " + self._review(mode))
                elif job.reminders <= 2:
                    job.due = now
                    job.note = "Requesting a valid next wake."
                else:
                    job.due = now + 300
                    job.reminders = 0
                    job.note = "No valid wake time. Retrying in five minutes."
            # Keep the requested wake intact. Poll enforces the current deadline,
            # including when a user shortens or extends it during the wait.
            notice = ("The next wake falls outside the selected time limit."
                      if job.deadline and job.due>=job.deadline else job.note)
        elif mode in _OWNER_MODES:
            if tag == "wake":
                spec, _, reason = value.partition("|")
                try:
                    job.due = _wake(spec, now)
                    job.reminders = 0
                    job.note = _note(reason)
                except (OSError, ValueError, OverflowError):
                    job.due = now + 300
                    job.note = "Next check in 5m."
                notice = job.note
            else:
                job.due = now
        elif mode=="loop":
            try:
                job.due = _next_cron(job.cron,now) if job.cron else now + job.interval
                _when(job.due)
            except (ValueError,OverflowError,OSError):
                job.suspend("paused",now,"Cannot determine the next loop time.")
        elif mode=="hillclimb":
            job.due = now + job.delay
        else:
            job.due = now
        if not self._save():
            return self._fault
        if job.state!="active":
            return f"{_NAMES[mode]} {job.state} · {job.note}"
        return notice


def _digest(value):
    return hashlib.sha256(str(value).encode("utf-8","surrogatepass")).hexdigest()

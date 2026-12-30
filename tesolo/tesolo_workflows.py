"""Custom hook-set workflows and foreground prompt sequences."""
from __future__ import annotations

import re

import tesolo_hooks

NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\Z")
HELP = (
    "Custom sets of hooks:\n"
    "/workflows create NAME [description]    create a hook-set workflow\n"
    "/workflows add-hook NAME EVENT ...    add a hook rule into workflow NAME\n"
    "/workflows attach NAME HOOK_ID [...]    link existing /hooks IDs into NAME\n"
    "/workflows detach NAME HOOK_ID    unlink a hook ID from NAME\n"
    "/workflows remove-hook NAME ITEM_ID    remove an inline hook from NAME\n"
    "/workflows enable NAME  ·  /workflows disable NAME  ·  /workflows show NAME\n"
    "Prompt sequences:\n"
    "/workflows add NAME first prompt => second prompt  (supports {{input}})\n"
    "/workflows edit NAME  ·  /workflows run NAME [input]  ·  /workflows remove NAME"
)
OPTIONS = (
    "list", "create ", "add-hook ", "attach ", "detach ", "remove-hook ",
    "enable ", "disable ", "add ", "show ", "edit ", "run ", "remove ", "help",
)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS workflows (
    scope TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
    body TEXT NOT NULL, PRIMARY KEY(scope, name));
CREATE TABLE IF NOT EXISTS hook_workflows (
    scope TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
    enabled INTEGER NOT NULL DEFAULT 1, description TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(scope, name));
CREATE TABLE IF NOT EXISTS hook_workflow_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL, workflow TEXT NOT NULL COLLATE NOCASE,
    hook_id INTEGER,
    event TEXT NOT NULL DEFAULT '', matcher TEXT NOT NULL DEFAULT '*',
    action TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
    timeout_ms INTEGER NOT NULL DEFAULT 60000);
"""


def _ensure_tables(db):
    db.executescript(_SCHEMA)


def enabled_workflow_hooks(db, scope):
    """Return active hook tuples (id, event, matcher, action, body, timeout_ms, enabled)
    from all enabled custom hook-set workflows in this scope."""
    if db is None or not isinstance(scope, str) or not scope:
        return []
    if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='hook_workflows'").fetchone():
        return []
    workflows = db.execute(
        "SELECT name FROM hook_workflows WHERE scope=? AND enabled=1 ORDER BY name", (scope,)
    ).fetchall()
    if not workflows:
        return []
    out = []
    has_hooks_table = bool(db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tesolo_hooks'").fetchone())
    for wf in workflows:
        wname = wf[0]
        items = db.execute(
            "SELECT id,hook_id,event,matcher,action,body,timeout_ms FROM hook_workflow_items "
            "WHERE scope=? AND workflow=? ORDER BY id", (scope, wname)
        ).fetchall()
        for item in items:
            item_id, hook_id, event, matcher, action, body, timeout_ms = tuple(item)
            if hook_id is not None:
                if not has_hooks_table:
                    continue
                ref = db.execute(
                    "SELECT id,event,matcher,action,body,timeout_ms FROM tesolo_hooks WHERE scope=? AND id=?",
                    (scope, hook_id),
                ).fetchone()
                if ref:
                    out.append((*tuple(ref), 1))
            elif event and action and body:
                out.append((-(100000 + item_id), event, matcher, action, body, timeout_ms, 1))
    return out


def _steps(body, check):
    if not body or len(body) > 65536:
        raise ValueError("Enter up to 65,536 characters of workflow steps.")
    items = [item.strip() for item in body.split("=>")]
    for item in items:
        if not item or item.startswith("/"):
            raise ValueError("Each step must be a message. Separate steps with => and leave out slash commands.")
        check(item)
    return items


def _hook_workflow_items(db, scope, name):
    rows = db.execute(
        "SELECT id,hook_id,event,matcher,action,body,timeout_ms FROM hook_workflow_items "
        "WHERE scope=? AND workflow=? ORDER BY id", (scope, name)
    ).fetchall()
    has_hooks_table = bool(db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tesolo_hooks'").fetchone())
    lines = []
    for row in rows:
        item_id, hook_id, event, matcher, action, body, timeout_ms = tuple(row)
        if hook_id is not None:
            ref = db.execute(
                "SELECT id,event,matcher,action,body,timeout_ms,enabled FROM tesolo_hooks WHERE scope=? AND id=?",
                (scope, hook_id),
            ).fetchone() if has_hooks_table else None
            if ref:
                lines.append(f"  hook #{ref[0]} (linked) · {ref[1]} {ref[2]} · {ref[3]} · {ref[4]}")
            else:
                lines.append(f"  hook #{hook_id} (missing)")
        else:
            lines.append(f"  item #{item_id} · {event} {matcher} · {action} · {body}")
    return rows, lines


def command(db, scope, app, rest, check):
    """Manage custom hook-set workflows and prompt sequences."""
    _ensure_tables(db)
    action, *tail = rest.split(None, 2) or ["list"]
    action = action.lower()
    if action in ("list", "ls", "help"):
        if tail:
            raise ValueError("Use /workflows list or /workflows show NAME.")
        entries = []
        if action != "help":
            wf_rows = db.execute(
                "SELECT name,enabled,description FROM hook_workflows WHERE scope=? ORDER BY name", (scope,)
            ).fetchall()
            for wf in wf_rows:
                cnt = db.execute(
                    "SELECT COUNT(*) FROM hook_workflow_items WHERE scope=? AND workflow=?",
                    (scope, wf["name"]),
                ).fetchone()[0]
                state = "on" if wf["enabled"] else "off"
                desc = f" · {wf['description']}" if wf["description"] else ""
                entries.append(f"{wf['name']}  ·  hook workflow ({state})  ·  {cnt} {'hook' if cnt == 1 else 'hooks'}{desc}")
            step_rows = db.execute(
                "SELECT name,body FROM workflows WHERE scope=? ORDER BY name", (scope,)
            ).fetchall()
            for record in step_rows:
                size = len(record["body"].split("=>"))
                entries.append(f"{record['name']}  ·  {size} " + ("step" if size == 1 else "steps"))
        app.add("Workflows", ("\n".join(entries) + "\n\n" if entries else "") + HELP)
        return
    if not tail or not NAME.fullmatch(tail[0]):
        raise ValueError("Use /workflows ACTION NAME with a short name such as review-tests.")
    name = tail[0]
    arg = tail[1].strip() if len(tail) > 1 else ""
    wf_row = db.execute(
        "SELECT name,enabled,description FROM hook_workflows WHERE scope=? AND name=?", (scope, name)
    ).fetchone()
    row = db.execute(
        "SELECT name,body FROM workflows WHERE scope=? AND name=?", (scope, name)
    ).fetchone()

    if action == "create":
        if wf_row or row:
            raise ValueError("A workflow named " + name + " already exists.")
        with db:
            db.execute("INSERT INTO hook_workflows(scope,name,enabled,description) VALUES(?,?,1,?)",
                       (scope, name, arg[:256]))
        app.add("Workflows", f"Created hook workflow {name} (on).\n/workflows add-hook {name} before * block ...  ·  /workflows attach {name} 1")
        return

    if action in ("add-hook", "add_hook", "addhook"):
        if not arg:
            raise ValueError(f"Use /workflows add-hook {name} EVENT ...")
        event, matcher, h_action, body, timeout = tesolo_hooks._parse(arg)
        with db:
            if not wf_row:
                db.execute("INSERT INTO hook_workflows(scope,name,enabled,description) VALUES(?,?,1,'')", (scope, name))
            cur = db.execute(
                "INSERT INTO hook_workflow_items(scope,workflow,hook_id,event,matcher,action,body,timeout_ms) "
                "VALUES(?,?,NULL,?,?,?,?,?)", (scope, name, event, matcher, h_action, body, timeout)
            )
            item_id = cur.lastrowid
        app.add("Workflows", f"Added item #{item_id} to hook workflow {name} ({event} {matcher} · {h_action}). Active on the next turn.")
        return

    if action == "attach":
        ids = [tesolo_hooks._number(tok) for tok in arg.split()]
        if not ids:
            raise ValueError(f"Use /workflows attach {name} HOOK_ID [HOOK_ID ...].")
        has_hooks_table = bool(db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tesolo_hooks'").fetchone())
        with db:
            if not wf_row:
                db.execute("INSERT INTO hook_workflows(scope,name,enabled,description) VALUES(?,?,1,'')", (scope, name))
            for hid in ids:
                if not has_hooks_table or not db.execute(
                        "SELECT 1 FROM tesolo_hooks WHERE scope=? AND id=?", (scope, hid)).fetchone():
                    raise ValueError(f"No hook #{hid} in this workspace.")
                exists = db.execute(
                    "SELECT 1 FROM hook_workflow_items WHERE scope=? AND workflow=? AND hook_id=?",
                    (scope, name, hid),
                ).fetchone()
                if not exists:
                    db.execute("INSERT INTO hook_workflow_items(scope,workflow,hook_id) VALUES(?,?,?)",
                               (scope, name, hid))
        app.add("Workflows", f"Attached {', '.join('#'+str(i) for i in ids)} to hook workflow {name}.")
        return

    if action == "detach":
        if not wf_row:
            raise ValueError("No hook workflow named " + name + " here.")
        hid = tesolo_hooks._number(arg)
        with db:
            res = db.execute(
                "DELETE FROM hook_workflow_items WHERE scope=? AND workflow=? AND hook_id=?",
                (scope, name, hid),
            )
            if not res.rowcount:
                raise ValueError(f"Hook #{hid} is not attached to {name}.")
        app.add("Workflows", f"Detached hook #{hid} from {name}.")
        return

    if action in ("remove-hook", "remove_hook", "rm-hook"):
        if not wf_row:
            raise ValueError("No hook workflow named " + name + " here.")
        iid = tesolo_hooks._number(arg)
        with db:
            res = db.execute(
                "DELETE FROM hook_workflow_items WHERE scope=? AND workflow=? AND id=?",
                (scope, name, iid),
            )
            if not res.rowcount:
                raise ValueError(f"No item #{iid} in workflow {name}.")
        app.add("Workflows", f"Removed item #{iid} from {name}.")
        return

    if action in ("enable", "on", "activate", "disable", "off", "deactivate"):
        if not wf_row:
            raise ValueError("No hook workflow named " + name + " here. Use /workflows list.")
        if arg:
            raise ValueError(f"Use /workflows {action} {name}.")
        enable = action in ("enable", "on", "activate")
        with db:
            db.execute("UPDATE hook_workflows SET enabled=? WHERE scope=? AND name=?", (int(enable), scope, name))
        state = "enabled" if enable else "disabled"
        app.add("Workflows", f"Hook workflow {name} {state}. Changes apply on the next turn.")
        return

    if action in ("add", "new", "save", "set", "update"):
        if action in ("add", "new", "save") and arg.lower() in ("hooks", "hook-set", "hookset"):
            if wf_row or row:
                raise ValueError("This workflow exists. Use /workflows add-hook " + name + " ...")
            with db:
                db.execute("INSERT INTO hook_workflows(scope,name,enabled,description) VALUES(?,?,1,'')", (scope, name))
            app.add("Workflows", f"Created hook workflow {name} (on).\n/workflows add-hook {name} ...")
            return
        if (row or wf_row) and action in ("add", "new", "save"):
            raise ValueError("This workflow exists. Use /workflows edit " + name + ".")
        if not row and action in ("set", "update"):
            raise ValueError("This workflow no longer exists. Use /workflows add " + name + " with its steps.")
        items = _steps(arg, check)
        with db:
            if row:
                result = db.execute("UPDATE workflows SET body=? WHERE scope=? AND name=?", (arg, scope, name))
                if not result.rowcount:
                    raise ValueError("The workflow changed. Refresh /workflows.")
            else:
                db.execute("INSERT INTO workflows(scope,name,body) VALUES(?,?,?)", (scope, name, arg))
        app.add("Workflows", f"Saved {name}  ·  {len(items)} " + ("step" if len(items) == 1 else "steps") +
                f"\n/workflows show {name}    /workflows run {name}")
        return

    if action not in ("show", "preview", "edit", "remove", "rm", "run", "start"):
        raise ValueError(HELP)

    if wf_row and not row:
        if arg and action not in ("run", "start"):
            raise ValueError("Use /workflows " + action + " NAME.")
        if action in ("remove", "rm"):
            with db:
                db.execute("DELETE FROM hook_workflow_items WHERE scope=? AND workflow=?", (scope, name))
                db.execute("DELETE FROM hook_workflows WHERE scope=? AND name=?", (scope, name))
            app.add("Workflows", "Removed hook workflow " + name + ".")
            return
        items, lines = _hook_workflow_items(db, scope, name)
        if action in ("show", "preview"):
            state = "on" if wf_row["enabled"] else "off"
            header = f"{wf_row['name']} ({state}) · {len(items)} {'hook' if len(items) == 1 else 'hooks'}"
            if wf_row["description"]:
                header += f" · {wf_row['description']}"
            app.add("Workflow " + name, header + ("\n" + "\n".join(lines) if lines else "\nNo hooks yet. Use /workflows add-hook " + name + " ..."))
            return
        if action in ("run", "start"):
            with db:
                db.execute("UPDATE hook_workflows SET enabled=1 WHERE scope=? AND name=?", (scope, name))
            app.add("Workflows", f"Activated hook workflow {name} · {len(items)} {'hook' if len(items) == 1 else 'hooks'} active on the next turn.")
            return
        raise ValueError(f"Use /workflows add-hook {name} ... or /workflows remove-hook {name} ITEM_ID to modify a hook workflow.")

    if not row:
        raise ValueError("No workflow named " + name + " here. Use /workflows list.")
    if arg and action not in ("run", "start"):
        raise ValueError("Use /workflows " + action + " NAME.")
    if action in ("remove", "rm"):
        with db:
            db.execute("DELETE FROM workflows WHERE scope=? AND name=?", (scope, name))
        app.add("Workflows", "Removed " + name + ". Already queued messages are unchanged.")
        return
    steps = _steps(row["body"], check)
    if action in ("show", "preview"):
        app.add("Workflow " + name, "\n".join(f"{n}. {s}" for n, s in enumerate(steps, 1)))
        return
    if action == "edit":
        return f"/workflows set {name} " + row["body"]
    if app.turn or app.waiting or app.approvals or getattr(app, "editor", None) or app.controls.job:
        raise ValueError("Finish the current reply and review /queue before starting this workflow.")
    if "{{input}}" in row["body"]:
        if not arg:
            raise ValueError("Supply the input with /workflows run " + name + " INPUT.")
        if len(row["body"]) + len(arg) * row["body"].count("{{input}}") > 65536:
            raise ValueError("Shorten the workflow input.")
        steps = [s.replace("{{input}}", arg) for s in steps]
    elif arg:
        raise ValueError("This workflow has no {{input}} field. Use /workflows run " + name + ".")
    for step in steps:
        if step.lstrip().startswith("/"):
            raise ValueError("Workflow inputs must resolve to ordinary messages.")
        check(step)
    app.begin(steps[0])
    if app.turn:
        app.waiting.extend(steps[1:])
        app.notify("Running " + name + f"  ·  {len(steps)} " + ("step" if len(steps) == 1 else "steps") + "  ·  /queue to review")

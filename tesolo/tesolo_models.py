"""Read the selected CLI's model and effort menu without sending a user turn."""
from dataclasses import dataclass, replace
import re
import subprocess

from tesolo_providers import ProviderError, ProviderTurn, _dict, acp_option, EFFORT_KEYS


@dataclass(frozen=True)
class Model:
    name: str
    efforts: tuple = ()
    default: bool = False
    default_effort: str = ""
    alias: str = ""


def _id(value):
    # Menu entries also become commands. Never insert CLI prose or escapes.
    return value if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._+:/@\[\]-]{0,159}", value) else ""


def _rows(values):
    return [_dict(x) for x in values] if isinstance(values, list) else []


def _levels(values):
    return tuple(dict.fromkeys(v for v in values if isinstance(v, str)
                               and re.fullmatch("[a-z][a-z0-9_-]{0,39}", v) and v != "auto"))


def codex_models(data):
    for row in _rows(data):
        name = _id(row.get("model") or row.get("id"))
        if name and not row.get("hidden"):
            levels = _levels(r.get("reasoningEffort") for r in _rows(row.get("supportedReasoningEfforts")))
            yield Model(name, levels, bool(row.get("isDefault")), _id(row.get("defaultReasoningEffort")))


def claude_models(data):
    for row in _rows(data):
        alias = _id(row.get("value"))
        name = _id(row.get("resolvedModel")) or alias
        if name and name != "default":
            levels = row.get("supportedEffortLevels")
            efforts = _levels(levels) if isinstance(levels, list) and row.get("supportsEffort") is not False else ()
            yield Model(name, efforts, alias == "default", alias=alias)


def acp_models(result):
    models = _dict(result.get("models"))
    options = _rows(result.get("configOptions"))
    model = acp_option(options, "model")
    effort = acp_option(options, *EFFORT_KEYS)
    current = model.get("currentValue") or models.get("currentModelId")
    ids = [_id(r.get("modelId")) for r in _rows(models.get("availableModels"))]
    choices = [_id(r.get("value")) for r in _rows(model.get("options"))]
    levels = _levels(r.get("value") for r in _rows(effort.get("options")))
    # Some agents publish full model-effort IDs alongside two independent
    # selectors. Their level selector belongs to the current model only.
    variants = {name: _levels(v[len(name)+1:] for v in ids if v.startswith(name+"-"))
                for name in choices if name and name not in ids}
    for name in choices or ids:
        if name:
            default = current == name
            allowed = variants.get(name, ()) if variants else levels
            initial = _id(effort.get("currentValue")) if default else ""
            yield Model(name, allowed, default, initial if initial in allowed else "")


def selected(rows, name):
    if not name:
        return next((row for row in rows if row.default), None)
    return next((row for row in rows if name in (row.name, row.alias)), None)


class ModelQuery(ProviderTurn):
    """Reuse profile validation, protocol pipes, timeouts and group shutdown."""
    def __init__(self, provider):
        super().__init__(replace(provider, model=None, effort=None, timeout=18, api_only=False), None, "", lambda *_: None)
        self.rows = {}
        self.cursors = set()

    @property
    def uses_acp(self):
        return self.command in ("agy", "grok", "gemini")

    def open(self):
        if self.command == "claude":
            self.send(dict(type="control_request", request_id="catalog", request=dict(subtype="initialize")))
        else:
            super().open()

    def receive(self, obj):
        obj = _dict(obj)
        result = _dict(obj.get("result"))
        if self.command == "claude":
            response = _dict(obj.get("response"))
            if obj.get("type") != "control_response" or response.get("request_id") != "catalog":
                return
            rows = claude_models(_dict(response.get("response")).get("models"))
        else:
            if obj.get("method"):
                if "id" in obj:
                    self.send(dict(jsonrpc="2.0", id=obj["id"], error=dict(code=-32601, message="Unsupported")))
                return
            if obj.get("id") != self.rpc_pending or "error" in obj or not isinstance(obj.get("result"), dict):
                raise ProviderError("The CLI did not return a model list.")
            if self.rpc_pending == 1:
                if self.uses_acp:
                    self.request(2, "session/new", dict(cwd=str(self.provider.cwd), mcpServers=[]))
                else:
                    self.send(dict(jsonrpc="2.0", method="initialized", params={}))
                    self.request(2, "model/list", {})
                return
            rows = acp_models(result) if self.uses_acp else codex_models(result.get("data"))
        for row in rows:
            old = self.rows.get(row.name)
            if old and (old.default or row.default):
                row = replace(row, default=True, alias=old.alias if row.alias == "default" else row.alias)
            self.rows[row.name] = row
        if self.command == "codex" and result.get("nextCursor"):
            cursor = result["nextCursor"]
            if not isinstance(cursor, str) or cursor in self.cursors or len(self.cursors) >= 32:
                raise ProviderError("Incomplete model list.")
            self.cursors.add(cursor)
            self.request(self.rpc_pending+1, "model/list", {"cursor": cursor})
            return
        self.complete = True

    def read(self):
        self.started.set()
        try:
            if self.cancelled.is_set():
                return ()
            args = [self.provider.executable, "acp"] if self.command == "agy" else self.provider.argv(None)
            self._drive_cli(args)
            if self.complete and self.rows:
                return tuple(self.rows.values())
        except (ValueError, TypeError, RecursionError, OSError, subprocess.SubprocessError):
            pass
        finally:
            self.finished.set()
        raise ProviderError(f"Could not read models from {self.provider.label}. Check /account and reopen /model.")

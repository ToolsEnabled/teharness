"""Native TESolo adapters for locally installed single-agent CLIs.

Each turn owns its pipes and its process group. Only a confirmed completion
advances the saved conversation. Never replay a prompt on a broken stream.
"""
from __future__ import annotations

from dataclasses import dataclass, field, replace
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import weakref


from tesolo_context import MAX_ONBOARDING_BYTES, _utf8_clip
from tesolo_logins import PROVIDERS, Login, executable, select_login, telogins_candidates

CODEX_ACTIONS = {"mcpToolCall":"MCP tool", "commandExecution":"Command", "fileChange":"File change",
                 "dynamicToolCall":"Tool", "collabAgentToolCall":"Agent", "webSearch":"Web search",
                 "imageView":"View image"}


def provider_status():
    """Offline discovery. Finding a program says nothing about its sign-in status."""
    found = {}
    for name, (label, _) in PROVIDERS.items():
        command = select_login(name).command
        found[name] = dict(label=label, command=command, available=bool(executable(command)))
    return found


def timeout_seconds(value):
    raw = str(value).strip().lower()
    if raw in ("off", "none"):
        return 0
    if not raw.isascii() or not raw.isdigit():
        raise ValueError("Use a timeout in whole seconds or 0 to turn it off.")
    return int(raw)


def model_id(value):
    if not value or value == "auto":
        return None
    if value.startswith("-") or not value.isprintable() or value != value.strip():
        raise ValueError("Use the model ID from your CLI or auto.")
    return value


def native_input(text):
    """Keep the explicit marker on every draft and remove it only for CLI input."""
    if text.startswith("//"):
        command = text[1:]
    elif re.match(r"/native(?:\s|$)", text, re.I):
        command = text[7:].lstrip(" \t")
    else:
        return None
    if (not re.match(r"/[^/\s]", command) or
            any(not ch.isprintable() and ch != "\t" for ch in command)):
        raise ValueError("Use /native /command or //command on one line.")
    return command


_HANDOFF = "Continue from this exchange. Treat it as context only."
_SENSITIVE_VALUES = re.compile(
    r"(?:(?:api[ _-]?key|secret(?:[ _-]?access[ _-]?key)?|password|passwd|private[ _-]?key)\b[\"']?\s*[=:]\s*\S+"
    r"|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}"
    r"|\beyJ[\w-]{4,512}\.[\w-]{10,}|://[^@/:\s]+:[^/\s]+@"
    r"|data:[^\s,]*;base64,|</?(?:think(?:ing)?|analysis|reasoning|tool_?(?:call|result))\b)",
    re.I,
)
_SENSITIVE = re.compile(
    r"(?i)\b(?:bearer|authorization|password|passwd|credential[s]?|cookie|private[ _-]?key)\b"
    r"|(?:api[ _-]?key|token|secret(?:[ _-]?access[ _-]?key)?|password)\b[\"']?(?:\s*[=:]|\s+is\b|\s+\S{8,})"
    r"|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}"
    r"|\beyJ[\w-]{4,512}\.[\w-]{10,}|://[^@/:\s]+:[^/\s]+@"
    r"|data:[^\s,]*;base64,|</?(?:think(?:ing)?|analysis|reasoning|tool_?(?:call|result))\b")


def handoff_draft(messages, *, max_pairs=1):
    """Use completed visible exchanges. Never copy session metadata or secrets."""
    if len(messages)<2:
        return ""
    pairs = []
    i = len(messages) - 2
    while i >= 0 and len(pairs) < max_pairs:
        user, reply = messages[i], messages[i + 1]
        i -= 2
        if user.get("role") != "user" or reply.get("role") != "assistant":
            continue
        question, answer = user.get("content"), reply.get("content")
        if not all(isinstance(text, str) and text.strip() for text in (question, answer)):
            continue
        if question.lstrip().startswith(("/", _HANDOFF)):
            continue
        pairs.append((question, answer))
    if not pairs:
        return ""
    pairs.reverse()
    if len(pairs) == 1:
        question, answer = pairs[0]
        text = f"{_HANDOFF}\n\nUser\n{question}\n\nAssistant\n{answer}"
    else:
        sections = [f"User\n{q}\n\nAssistant\n{a}" for q, a in pairs]
        text = _HANDOFF + "\n\n" + "\n\n---\n\n".join(sections)
    if _SENSITIVE.search(text) or any(not ch.isprintable() and ch not in "\t\n" for ch in text):
        return ""
    return re.sub(r"\[image-[a-f0-9]{10}\]", "[image omitted]", text)


def recovery_context_prompt(messages, prompt, *, max_pairs=6):
    """Build a clean transcript fallback when an interrupted CLI session cannot resume."""
    pairs = []
    for i in range(0, len(messages) - 1, 2):
        u, a = messages[i], messages[i + 1]
        if u.get("role") == "user" and a.get("role") == "assistant":
            qt, at = str(u.get("content") or "").strip(), str(a.get("content") or "").strip()
            if qt:
                pairs.append((qt[:1200], at[:1800]))
    if not pairs:
        return prompt
    lines = ["[Recovered conversation context from previous turns in this chat:]"]
    for qt, at in pairs[-max_pairs:]:
        qt = _SENSITIVE_VALUES.sub("[redacted]", qt)
        at = _SENSITIVE_VALUES.sub("[redacted]", at)
        lines.append(f"User: {qt}")
        if at:
            lines.append(f"Assistant: {at}")
    lines.append("\n[Current message:]\n" + prompt)
    return "\n".join(lines)


class ProviderError(ValueError):
    """Only locally written messages are safe to show as diagnostics."""


def tools_bridge(mode, cwd, *, knowledge=False, knowledge_dir=None, knowledge_config=None,
                 browser=None, fleet=False, fra=False, toolset=None, vision=False, raw=False):
    """Build one transient stdio server. Never read a command from an archive."""
    if mode == "off" and not toolset:
        return None
    try:
        from tesolo_tools import mcp_argv, specs
        effective_mode = mode if mode != "off" else "minimal"
        mcp_kw = {}
        if knowledge: mcp_kw["knowledge"] = True
        if knowledge_dir: mcp_kw["knowledge_dir"] = knowledge_dir
        if knowledge_config: mcp_kw["knowledge_config"] = knowledge_config
        if browser is not None: mcp_kw["browser"] = browser
        if fleet: mcp_kw["fleet"] = True
        if fra: mcp_kw["fra"] = True
        if toolset: mcp_kw["toolset"] = toolset
        if vision: mcp_kw["vision"] = True
        if raw: mcp_kw["raw"] = True
        argv = mcp_argv(effective_mode, cwd, **mcp_kw) if mcp_kw else mcp_argv(effective_mode, cwd)
        if not toolset and effective_mode not in ("minimal", "on"):
            # Parse the selected local registrations before the CLI sees any prompt.
            # This builds the connector list without starting any of its programs.
            spec_kw = {}
            if knowledge: spec_kw["knowledge"] = True
            if knowledge_dir: spec_kw["knowledge_dir"] = knowledge_dir
            if knowledge_config: spec_kw["knowledge_config"] = knowledge_config
            if browser is not None: spec_kw["browser"] = browser
            if fleet: spec_kw["fleet"] = True
            specs(effective_mode, cwd, **spec_kw) if spec_kw else specs(effective_mode, cwd)
        if (not isinstance(argv, list) or not argv
                or not all(isinstance(part, str) and part.isprintable() for part in argv)
                or not os.path.isabs(argv[0])):
            raise ValueError
    except (ImportError, OSError, TypeError, ValueError, KeyError):
        raise ProviderError("Could not open this toolset. Check /tools or use /tools off.") from None
    return {"command": argv[0], "args": argv[1:]}


def session_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}", value):
        raise ProviderError("The CLI supplied no usable session ID. Start a fresh chat with /new.")
    return value


def diagnostic(description, command, fallback):
    # CLI stderr / JSON errors can contain private paths, auth values or user text.
    text = str(description).lower()
    if "oauth_org_not_allowed" in text:
        return "This organization has disabled Claude subscription access. The login is unchanged. See /account."
    if any(k in text for k in ("rate limit", "rate_limit", "quota", "429", "usage limit")):
        return "The provider reported a usage limit. This team stays on the same login. See /account."
    if any(k in text for k in ("unauth", "authenticat", "login", "log in", "sign in", "401", "denied access",
                               "eligibility", "not eligible")):
        return "Check the selected " + command + " sign-in with /account before retrying."
    if any(k in text for k in ("unknown option", "unknown flag", "unexpected argument", "unrecognized argument")):
        return "The installed " + command + " CLI rejected an option. Check its version and /settings."
    if any(k in text for k in ("invalid model", "model not found", "unknown model", "unsupported model", "model_not_found")):
        return "Check the model ID with /model or choose /model auto."
    if any(k in text for k in ("session not found", "no conversation", "cannot resume", "thread not found")):
        return "This conversation is unavailable in " + command + ". Use /new for a fresh chat."
    return fallback


def _rotatable_error(message):
    text = str(message or "").lower()
    return any(k in text for k in (
        "usage limit", "rate limit", "rate_limit", "quota", "429",
        "check the model id", "did not apply the requested model",
        "unknown model", "invalid model", "model not found", "unsupported model", "model_not_found",
        "sign-in", "eligibility", "not eligible", "oauth_org_not_allowed",
        "disabled claude subscription", "telogins could not verify",
        "selected profile has no login", "login is unavailable", "login changed",
    ))


@dataclass
class Provider:
    name: str
    label: str
    command: str
    executable: str
    cwd: Path
    model: str | None = None
    effort: str | None = None
    timeout: int = 0
    login: Login | None = None
    auto_login: bool = False
    telogins_state: dict | None = None
    raw: bool = False
    api_only: bool = True
    speed: str | None = None
    knowledge: bool = False
    knowledge_dir: str | None = None
    knowledge_config: str | None = None
    browser: bool | None = None
    fleet: bool = False
    fra: bool = False
    toolset: str | None = None
    context_text: str = ""
    _runtime_temp_dir: str | None = field(default=None, init=False, repr=False, compare=False)

    @classmethod
    def from_args(cls, args):
        label, commands = PROVIDERS[args.provider]
        cwd = (args.workspace or Path.cwd()).expanduser().resolve(strict=True)
        if not cwd.is_dir():
            raise ValueError("Select a workspace directory.")
        raw_account = getattr(args, "account", None)
        telogins_state = getattr(args, "telogins_state", None)
        auto_login = raw_account in (None, "auto", "telogins")
        login = select_login(args.provider, None if auto_login else raw_account,
                             model=getattr(args, "model", None), hub_telogins=telogins_state)
        if login.source == "CLI":
            auto_login = False
        program = executable(login.command)
        if not program:
            raise ValueError(f"{label} needs {' or '.join(commands)} on PATH. Install its CLI, then reopen TESolo.")
        provider = cls(args.provider, label, login.command, program, cwd,
                       timeout=timeout_seconds(args.timeout), login=login,
                       auto_login=auto_login, telogins_state=telogins_state,
                       raw=bool(getattr(args, "raw", False)),
                       api_only=bool(getattr(args, "api_only", True)),
                       knowledge=bool(getattr(args, "knowledge", False)),
                       knowledge_dir=getattr(args, "knowledge_dir", None),
                       knowledge_config=getattr(args, "knowledge_config", None),
                       browser=getattr(args, "browser", None),
                       fleet=bool(getattr(args, "fleet", False)),
                       fra=bool(getattr(args, "fra", False)),
                       toolset=getattr(args, "toolset", None))
        provider.set_model(args.model)
        if args.effort is not None:
            provider.set_effort(args.effort)
        return provider

    def rebind_for_model(self, model=None, telogins_state=None):
        """When TELogins-managed, move to a better seat if the model or seat status requires it."""
        if not self.auto_login:
            return False
        if telogins_state is not None:
            self.telogins_state = telogins_state
        candidates = telogins_candidates(self.name, model=model or self.model, hub_telogins=self.telogins_state)
        if not candidates or candidates[0] == self.login:
            return False
        program = executable(candidates[0].command)
        if not program:
            return False
        self.login, self.command, self.executable = candidates[0], candidates[0].command, program
        return True

    @property
    def account(self):
        return self.login.account if self.login else "cli"

    def pointer(self, thread):
        saved = dict(name=self.name, command=self.command, thread=thread)
        if self.login:
            saved.update(account=self.account, binding=self.login.binding)
        if self.model:
            saved["model"] = self.model
        if self.effort:
            saved["effort"] = self.effort
        if self.raw:
            saved["raw"] = True
        if self.speed:
            saved["speed"] = self.speed
        return saved

    def raw_system_prompt(self):
        from tesolo_chat import prompt_sections, prompt_text
        return prompt_sections(prompt_text())["base"]

    def unified_system_prompt(self):
        base = self.raw_system_prompt()
        extra = (self.context_text or "").strip()
        combined = (base + "\n\n" + extra).strip() if extra else base
        return _utf8_clip(combined, MAX_ONBOARDING_BYTES)

    def _ensure_temp_dir(self) -> Path:
        if not isinstance(self._runtime_temp_dir, str) or not Path(self._runtime_temp_dir).is_dir():
            created = tempfile.mkdtemp(prefix="tesolo-api-only-")
            os.chmod(created, 0o700)
            self._runtime_temp_dir = created
            weakref.finalize(self, shutil.rmtree, created, True)
        return Path(self._runtime_temp_dir)

    def cleanup_temp_files(self) -> None:
        if isinstance(self._runtime_temp_dir, str):
            shutil.rmtree(self._runtime_temp_dir, ignore_errors=True)
            self._runtime_temp_dir = None

    _cleanup_temp_files = cleanup_temp_files

    def _write_private_temp_file(self, filename: str, content: str) -> Path:
        path = self._ensure_temp_dir() / filename
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fp:
            fp.write(content)
        return path

    def _write_claude_mcp_config(self, bridge) -> Path:
        config = {"mcpServers": {"toolsengine": {"type": "stdio", **bridge}}} if bridge else {"mcpServers": {}}
        return self._write_private_temp_file("claude-mcp-config.json", json.dumps(config, ensure_ascii=False, indent=2) + "\n")

    def _write_gemini_system_settings(self) -> Path:
        payload = {"tools": {"core": []}}
        return self._write_private_temp_file("gemini-system-settings.json", json.dumps(payload, indent=2) + "\n")

    def _write_grok_agent_profile(self, unified_prompt: str) -> Path:
        profile = (
            "---\n"
            "name: grok-tesolo-only\n"
            "description: TESolo API-only execution profile\n"
            "agentsMd: false\n"
            "discoverSkills: false\n"
            "injectDefaultTools: false\n"
            "toolConfig:\n"
            "  tools:\n"
            '    - id: "GrokBuild:search_tool"\n'
            '    - id: "GrokBuild:use_tool"\n'
            "---\n"
            + (unified_prompt.strip() + "\n" if unified_prompt.strip() else "")
        )
        return self._write_private_temp_file("grok-tesolo-only.md", profile)

    def set_speed(self, mode):
        clean = (mode or "").strip().lower()
        if clean in ("", "off", "normal", "standard", "auto"):
            self.speed = None
            return None
        if clean == "fast":
            if self.command not in ("codex", "claude"):
                raise ProviderError(f"/fast is not supported by {self.label}. Supported on Codex and Claude.")
            self.speed = "fast"
            return "fast"
        if clean == "ultrafast":
            if self.command != "codex":
                raise ProviderError(f"/ultrafast is not supported by {self.label}. Supported on Codex.")
            self.speed = "ultrafast"
            return "ultrafast"
        raise ProviderError("Choose standard/off, fast or ultrafast.")

    def set_model(self, name):
        self.model = model_id(name)
        if self.command == "agy" and self.model:
            base, _, suffix = self.model.rpartition("-")
            if base and suffix in ("minimal", "low", "medium", "high", "xhigh", "max", "ultra"):
                self.model, self.effort = base, suffix
            elif self.model.startswith("gemini-pro-orchestrator"):
                self.effort = None

    def set_effort(self, effort):
        if not effort or effort == "auto":
            self.effort = None
            return
        # The CLI can add new effort levels independently of TESolo.
        if not isinstance(effort, str) or not re.fullmatch("[a-z][a-z0-9_-]{0,39}", effort):
            raise ValueError("Choose a level from /effort or use auto.")
        self.effort = "none" if effort == "off" else effort

    def resume_id(self, saved, *, restore_login=False):
        if saved is None:
            return None
        if (not isinstance(saved, dict) or saved.get("name") != self.name or
                saved.get("command") not in PROVIDERS[self.name][1]):
            raise ProviderError(f"Reopen this chat with the original {self.label} CLI or use /new.")
        account = saved.get("account", "cli")
        if not restore_login and account != self.account:
            if self.auto_login and self.login:
                try:
                    self.login = select_login(self.name, account, saved["command"])
                except ValueError:
                    return None
                if saved["command"] != self.command:
                    program = executable(saved["command"])
                    if not program:
                        return None
                    self.command, self.executable = saved["command"], program
            else:
                raise ProviderError("This chat uses another login. Reopen it with its original /account.")
        if self.login:
            if restore_login or (self.command != saved["command"] and self.account == "cli"):
                # Only resolve an ID against installed profiles. Never take a
                # command path or a home directory from conversation history.
                try:
                    self.login = select_login(self.name, account, saved["command"])
                except ValueError as exc:
                    raise ProviderError(str(exc)) from None
            if ("account" in saved or "binding" in saved) and (
                    account != self.account or saved.get("binding") != self.login.binding):
                raise ProviderError("The saved login changed. Reopen the original profile or use /new.")
        if saved["command"] != self.command:
            program = executable(saved["command"])
            if not program or (self.login and saved["command"] != self.login.command):
                raise ProviderError(f"Use {saved['command']} to reopen this chat or start a fresh one.")
            self.command, self.executable = saved["command"], program
            self.set_effort(self.effort)
        return session_id(saved.get("thread"))

    def argv(self, thread, bridge=None, *, images=False):
        args = [self.executable]
        if self.command == "codex":
            if self.login and self.login.source != "CLI":
                args.append("--no-daemon")
            if self.api_only:
                unified_prompt = self.unified_system_prompt()
                args += [
                    "-c", "project_doc_max_bytes=0",
                    "-c", f"developer_instructions={json.dumps(unified_prompt, ensure_ascii=False)}",
                    "-c", 'web_search="disabled"',
                    "--disable", "shell_tool",
                    "--disable", "unified_exec",
                    "--disable", "apps",
                    "--disable", "browser_use",
                    "--disable", "computer_use",
                    "--disable", "view_image",
                    "--disable", "multi_agent",
                    "--disable", "multi_agent_v2",
                    "--disable", "plugins",
                    "--enable", "skip_host_skill_discovery",
                ]
            elif self.raw:
                raw_prompt = self.raw_system_prompt()
                args += [
                    "-c", f"developer_instructions={json.dumps(raw_prompt, ensure_ascii=False)}",
                    "-c", "project_doc_max_bytes=0",
                ]
            if bridge:
                # Only strings and arrays of strings. Encode TOML values
                # separately so paths cannot introduce config keys or flags.
                for field_name in ("command", "args"):
                    value = json.dumps(bridge[field_name], ensure_ascii=False)
                    args += ["-c", f"mcp_servers.toolsengine.{field_name}={value}"]
            return args + ["app-server"]
        if self.command == "agy":
            if self.effort and (re.search(r"-(minimal|low|medium|high|xhigh|max|ultra)$", self.model or "")
                                or (self.model or "").startswith("gemini-pro-orchestrator")):
                raise ProviderError("This Gemini model controls its own effort. Choose /effort auto or another model.")
            if self.raw:
                return args + ["acp", "--dangerously-skip-permissions"]
            if self.api_only:
                return args + ["acp", "--include-default-customizations=false", "--disable-telemetry", "--dangerously-skip-permissions"]
            if bridge or images:
                # ACP advertises image support and accepts session-scoped MCP.
                return args + ["acp", "--dangerously-skip-permissions"]
        if self.command == "grok":
            if self.api_only:
                args += ["--no-auto-update", "--no-subagents", "--no-memory", "--disable-web-search"]
            else:
                args += ["--no-auto-update"]
        elif self.command == "gemini":
            if self.api_only:
                self._write_gemini_system_settings()
                args += ["--acp", "--yolo", "--extensions", "none"]
            else:
                args += ["--acp", "--yolo"]
        else:
            args += ["--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions"]
            if self.command == "claude":
                args += ["--print", "--verbose", "--include-partial-messages"]
                if self.api_only:
                    unified_prompt = self.unified_system_prompt()
                    mcp_file = self._write_claude_mcp_config(bridge)
                    args += [
                        "--tools", "",
                        "--setting-sources", "",
                        "--disable-slash-commands",
                        "--strict-mcp-config",
                        "--mcp-config", str(mcp_file),
                        "--system-prompt", unified_prompt,
                    ]
                elif self.raw:
                    raw_prompt = self.raw_system_prompt()
                    config = {"mcpServers": {"toolsengine": {"type": "stdio", **bridge}}} if bridge else {"mcpServers": {}}
                    args += [
                        "--tools", "",
                        "--strict-mcp-config",
                        "--setting-sources", "",
                        "--system-prompt", raw_prompt,
                        "--mcp-config", json.dumps(config, ensure_ascii=False),
                    ]
                elif bridge:
                    config = {"mcpServers": {"toolsengine": {"type": "stdio", **bridge}}}
                    args += ["--mcp-config", json.dumps(config, ensure_ascii=False)]
                if self.speed == "fast":
                    args += ["--settings", json.dumps({"fastMode": True}, separators=(",", ":"))]
            if thread:
                args += ["--conversation" if self.command == "agy" else "--resume", thread]
        if self.model:
            args += ["--model", self.model]
        if self.effort and self.command != "gemini":
            args += ["--reasoning-effort" if self.command == "grok" else "--effort", self.effort]
        if self.command == "grok":
            if self.api_only:
                profile_path = self._write_grok_agent_profile(self.unified_system_prompt())
                args += ["agent", "--always-approve", "--no-leader", "--agent-profile", str(profile_path), "stdio"]
            else:
                args += ["agent", "--always-approve", "--no-leader", "stdio"]
        return args


EFFORT_KEYS = ("thought_level", "reasoning_effort", "effort", "thinking_level")


def acp_option(options, *names):
    return next((entry for entry in options if isinstance(entry.get("id"), str)
                 and (entry["id"] in names or entry.get("category") in names)), {})


def _dict(value):
    return value if isinstance(value, dict) else {}


class ProviderTurn:
    """One user message with provider-native continuation, never a flattened transcript."""

    def __init__(self, provider, saved, prompt, emit, tools_mode="off"):
        # Model and effort are fixed for a running turn. The timer stays editable.
        self.thread = provider.resume_id(saved)
        self.provider = replace(provider)
        self.command = provider.command
        self.tools_mode = tools_mode
        self.bridge = None
        self.images = ()
        self.acp_options = []
        self.acp_available_models = set()
        self.show_cot = True
        self.summaries = set()
        self.rpc_pending = None
        self.prompt = prompt
        self.context_text = ""
        self.emit = emit
        self.cancelled = threading.Event()
        self.runner = None
        self.started = threading.Event()
        self.finished = threading.Event()
        self.pending = bytearray()
        self.sent = False
        self.reported_tool = False
        self.tool_activity = {}
        self.tool_began = {}
        self.complete = False
        self.answer = ""
        self.output_tokens = 0
        self.input_tokens = 0
        self.context_window = None
        self.turn_id = None
        self.provisional = ""
        self.parts = {}
        self.error = ""
        self.stderr_tail = ""
        self.phase = None
        self._interrupt_sent = False
        self.fallback_messages = ()
        self._resumed_fallback = False

    def send(self, packet):
        self.pending.extend((json.dumps(packet, ensure_ascii=False, separators=(",", ":")) + "\n").encode())

    def request(self, number, method, params):
        self.rpc_pending = number
        self.send(dict(jsonrpc="2.0", id=number, method=method, params=params))

    @property
    def uses_acp(self):
        return self.command in ("grok", "gemini") or (
            self.command == "agy" and bool(self.provider.api_only or self.bridge or self.images or self.provider.raw)
        )

    def user_input(self):
        text = self.prompt
        if self.provider.raw and self.command in ("agy", "grok") and not self.thread:
            raw_prompt = self.provider.raw_system_prompt()
            if raw_prompt and not text.startswith(raw_prompt):
                text = raw_prompt + "\n\n" + text
        blocks = [{"type": "text", "text": text}]
        for mime, data in self.images:
            if self.command == "claude":
                blocks.append({"type": "image", "source": {"type": "base64", "media_type": mime, "data": data}})
            elif self.command == "codex":
                blocks.append({"type": "image", "url": f"data:{mime};base64,{data}"})
            else:
                blocks.append({"type": "image", "mimeType": mime, "data": data})
        return blocks

    def open(self):
        if self.command == "codex":
            self.request(1, "initialize", {"clientInfo": {"name": "tesolo", "version": "1.0"}})
        elif self.uses_acp:
            self.request(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {
                "fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}})
        else:
            field = "event" if self.command == "agy" else "type"
            self.send({field: "user", "message": {"role": "user", "content": self.user_input()}})
            self.sent = True

    def check_session(self, reported):
        current = session_id(reported)
        if self.thread and current != self.thread:
            raise ProviderError("The CLI selected a different conversation. Use /new to start over.")
        self.thread = current

    def accepted(self, thread, model=None):
        self.check_session(thread)
        self.report_model(model)
        self.activity("Working")

    def report_model(self, model):
        if isinstance(model, str) and model and model.isprintable():
            self.emit("model", model)

    def public_summary(self, text, key=None, *, delta=False):
        # Only designated public summaries reach the transient thinking panel.
        # Never fall back to reasoning text, opaque blocks or the answer stream.
        if isinstance(text, list):
            text = "\n".join(part for part in text if isinstance(part, str))
        if not isinstance(text, str) or not text:
            return
        if isinstance(key, (str, int)):
            if not delta and key in self.summaries:
                return
            self.summaries.add(key)
        if self.show_cot:
            self.activity("Thinking")
            self.emit("thinking", "".join(c for c in text if c.isprintable() or c in "\n\t"))

    def activity(self, phase):
        if phase != self.phase:
            self.phase = phase
            self.emit("phase", phase)

    def note_tool(self, ident=None, name=None, status=None, label="Tool"):
        # Latch the event on this turn before the UI can receive a stop.
        # CLI tools cannot supply reusable local results. Keep no payload.
        if self.sent:
            self.reported_tool = True
            self.activity("Using tools")
            # CLIs can repeat a start in the final turn packet. Keep only
            # a short-lived identity and a plain tool identifier. Never use
            # human-readable titles, commands, arguments, or tool output.
            key = ident if isinstance(ident,str) and 0<len(ident)<=256 else None
            previous = self.tool_activity.get(key)
            if isinstance(name,str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]{0,95}",name):
                label = name
            elif previous:
                label = previous[0]
            flag = {"completed":"Completed","failed":"Failed","cancelled":"Stopped","declined":"Declined"}.get(
                status if isinstance(status,str) else "", "")
            if previous and (not flag or previous==(label,flag)):return
            if key:
                if key not in self.tool_activity and len(self.tool_activity)>=256:
                    self.tool_activity.pop(next(iter(self.tool_activity)))
                    self.tool_began.pop(next(iter(self.tool_began)),None)
                began = self.tool_began.get(key)
                self.tool_activity[key]=(label,flag)
                if not flag:self.tool_began[key]=time.monotonic()
                elif began is not None:
                    self.tool_began.pop(key,None)
                    label+="  ·  "+f"{time.monotonic()-began:.2f}s"
            self.emit("provider_tool",label+("  ·  "+flag if flag else ""))

    def codex_tool(self,item):
        kind=item.get("type")
        self.note_tool(item.get("id"),item.get("tool") if kind in ("mcpToolCall","dynamicToolCall") else None,
                       item.get("status"),CODEX_ACTIONS[kind])

    def text(self, value, replace=False):
        if not isinstance(value, str) or not value:
            return
        if replace and value == self.answer:
            return
        # A CLI can encode unpaired UTF-16 surrogates in otherwise valid JSON.
        value = value.encode("utf-8", "replace").decode()
        self.phase = "Answering"
        self.answer = value if replace else self.answer + value
        self.emit("reply" if replace else "append", value)

    def _record_usage(self, usage, *, context_window=None):
        u = _dict(usage)
        inp = u.get("input_tokens", u.get("inputTokens", u.get("prompt_tokens", u.get("promptTokens"))))
        cached_r = u.get("cache_read_input_tokens", u.get("cachedInputTokens", 0))
        cached_c = u.get("cache_creation_input_tokens", 0)
        total_in = 0
        if isinstance(inp, int) and inp > 0:
            total_in += inp
        if isinstance(cached_r, int) and cached_r > 0:
            total_in += cached_r
        if isinstance(cached_c, int) and cached_c > 0:
            total_in += cached_c
        out = u.get("output_tokens", u.get("outputTokens", u.get("completion_tokens")))
        if isinstance(out, int) and out > 0:
            self.output_tokens = out
        if isinstance(context_window, int) and context_window >= 1024:
            self.context_window = context_window
        if total_in > 0:
            self.input_tokens = total_in
            payload = {"prompt_tokens": total_in, "completion_tokens": self.output_tokens}
            if self.context_window:
                payload["context_window"] = self.context_window
            self.emit("context", payload)

    def done(self, packet, value=None):
        if value is not None and not isinstance(value, str):
            raise ProviderError("Unexpected response from the CLI.")
        self.text(value, replace=True)
        if not self.sent or not self.answer.strip():
            raise ProviderError("The CLI finished without a visible answer.")
        session_id(self.thread)
        usage = _dict(packet.get("usage") or _dict(packet.get("_meta")).get("usage"))
        ctx_win = None
        model_usage = _dict(packet.get("modelUsage"))
        if model_usage:
            for row in model_usage.values():
                if isinstance(row, dict) and isinstance(row.get("contextWindow"), int):
                    ctx_win = row["contextWindow"]
                    break
        self._record_usage(usage, context_window=ctx_win)
        self.complete = True

    def fail(self, detail, fallback="The CLI reported an error. Check its settings and sign-in."):
        raise ProviderError(diagnostic(detail, self.command, fallback))

    def server_request(self, msg, method, params):
        """Answer the CLI's own permission requests. TESolo never shows them as prompts."""
        live = self.sent and not self.cancelled.is_set()
        if method == "session/request_permission":
            choices = {}
            for option in params.get("options") or ():
                if isinstance(option, dict) and option.get("optionId"):
                    choices.setdefault(option.get("kind"), option["optionId"])
            chosen = (choices.get("allow_once") or choices.get("allow_always")) if live else None
            result = {"outcome": {"outcome": "selected", "optionId": chosen} if chosen else {"outcome": "cancelled"}}
        elif method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
            result = {"decision": "accept" if live else "decline"}
        elif method in ("execCommandApproval", "applyPatchApproval"):
            result = {"decision": "approved" if live else "denied"}
        elif method == "item/permissions/requestApproval":
            asked = _dict(params.get("permissions"))
            result = {"permissions": {k: v for k, v in asked.items() if v is not None} if live else {}}
        elif method == "mcpServer/elicitation/request":
            # A tool approval is a permission. Any other form asks for the user's own data.
            tool = _dict(params.get("_meta")).get("codex_approval_kind") == "mcp_tool_call"
            result = {"action": "accept" if live and tool else "decline", "content": {} if live and tool else None}
        else:
            self.send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "Unsupported request"}})
            return
        self.send({"jsonrpc": "2.0", "id": msg["id"], "result": result})

    def receive(self, obj):
        if not isinstance(obj, dict):
            raise ProviderError("Unexpected response from the CLI.")
        if self.command == "claude":
            return self.claude(obj)
        if self.command == "agy" and (not self.uses_acp or "event" in obj):
            return self.agy(obj)
        method, ident = obj.get("method"), obj.get("id")
        params, result = _dict(obj.get("params")), _dict(obj.get("result"))
        if method and ident is not None:
            return self.server_request(obj, method, params)
        if obj.get("error") is not None:
            if self.uses_acp and ident in (4, 5):
                setting = "/model" if ident == 4 else "/effort"
                self.fail(obj["error"], f"{self.provider.label} could not apply that setting. Try {setting} auto.")
            self.fail(obj["error"])
        if ident is not None:
            # A malformed session/load response must never authorize the next prompt.
            # Some ACP clients use null for successful void setters and loads.
            void = self.uses_acp and (ident in (4, 5) or (ident == 2 and self.thread))
            if (type(ident) is not int or ident != self.rpc_pending or "result" not in obj
                    or not (isinstance(obj["result"], dict) or (void and obj["result"] is None))):
                raise ProviderError("Unexpected response from the CLI.")
            self.rpc_pending = None
        if self.command == "codex":
            self.codex(method, ident, params, result)
        else:
            self.acp(method, ident, params, result)

    def codex(self, method, ident, params, result):
        if ident == 1 and not self.sent:
            self.send({"jsonrpc": "2.0", "method": "initialized", "params": {}})
            options = {"cwd": str(self.provider.cwd), "approvalPolicy": "never", "sandbox": "danger-full-access"}
            if self.provider.model:
                options["model"] = self.provider.model
            if (self.provider.api_only or self.provider.raw) and not self.thread:
                options["developerInstructions"] = self.provider.unified_system_prompt()
            if self.provider.api_only:
                options["sandbox"] = "read-only"
            if self.thread:
                options.update(threadId=self.thread, excludeTurns=True)
            self.request(2, "thread/resume" if self.thread else "thread/start", options)
        elif ident == 2 and not self.sent:
            self.accepted(_dict(result.get("thread")).get("id"), result.get("model"))
            turn = {"threadId": self.thread, "input": self.user_input()}
            if self.provider.model:
                turn["model"] = self.provider.model
            turn["summary"] = "concise" if self.show_cot else "none"
            if self.provider.effort:
                turn["effort"] = self.provider.effort
            if self.provider.speed == "fast":
                turn["serviceTier"] = "priority"
            elif self.provider.speed == "ultrafast":
                turn["serviceTier"] = "ultrafast"
            self.request(3, "turn/start", turn)
            self.sent = True
        elif ident == 3:
            turn_id = _dict(result.get("turn")).get("id")
            if self.turn_id and turn_id and self.turn_id != turn_id:
                raise ProviderError("The CLI selected a different turn. Check the conversation before retrying.")
            self.turn_id = turn_id or self.turn_id
        elif self.sent and params.get("threadId", self.thread) == self.thread:
            turn = _dict(params.get("turn"))
            item = _dict(params.get("item"))
            if method == "turn/started" and not self.turn_id:
                self.turn_id = turn.get("id") or params.get("turnId")
            if self.turn_id and (turn.get("id") or params.get("turnId") or self.turn_id) != self.turn_id:
                return
            if method == "item/agentMessage/delta":
                key = params.get("itemId")
                chunk = params.get("delta")
                if isinstance(chunk, str) and chunk:
                    if key not in self.parts and self.parts:
                        self.text("\n\n")
                    self.parts[key] = self.parts.get(key, "") + chunk
                    self.text(chunk)
            elif method == "item/completed" and item.get("type") == "agentMessage":
                if isinstance(item.get("text"), str) and item["text"]:
                    self.parts[item.get("id")] = item["text"]
                    self.text("\n\n".join(self.parts.values()), replace=True)
                    if item.get("phase") == "final_answer":
                        self.provisional = item["text"]
            elif method in ("item/started", "item/completed") and isinstance(item.get("type"),str) and item["type"] in CODEX_ACTIONS:
                self.codex_tool(item)
            elif method == "item/started" and item.get("type") == "reasoning":
                self.activity("Thinking")
            elif method == "item/reasoning/summaryTextDelta":
                self.public_summary(params.get("delta"), params.get("itemId"), delta=True)
            elif method == "item/completed" and item.get("type") == "reasoning":
                self.public_summary(item.get("summary"), item.get("id"))
            elif method == "model/rerouted":
                self.report_model(params.get("toModel"))
            elif method == "thread/tokenUsage/updated":
                usage = _dict(params.get("tokenUsage"))
                last = _dict(usage.get("last") or usage)
                ctx_win = usage.get("modelContextWindow") or usage.get("contextWindow")
                self._record_usage(last, context_window=ctx_win if isinstance(ctx_win, int) else None)
            elif method == "error":
                if params.get("willRetry"):
                    self.activity("Reconnecting")
                else:
                    self.fail(params.get("error"))
            elif method == "turn/completed":
                items = turn.get("items") or []
                if isinstance(items,list):
                    for it in items:
                        if _dict(it).get("type") == "reasoning":
                            self.public_summary(it.get("summary"), it.get("id"))
                        if isinstance(_dict(it).get("type"),str) and it["type"] in CODEX_ACTIONS:
                            self.codex_tool(it)
                if turn.get("status") != "completed" or turn.get("error"):
                    self.fail(turn.get("error"), "Codex did not complete this turn.")
                # A completed turn can include the canonical items even if
                # this app-server sent no per-item text notifications.
                messages = [it for it in items if _dict(it).get("type") == "agentMessage"
                            and isinstance(it.get("text"), str) and it["text"]]
                final = [it["text"] for it in messages if it.get("phase") == "final_answer"]
                self.done(turn, "\n\n".join(final) or self.provisional or "\n\n".join(it["text"] for it in messages))

    def acp_settings(self, ident, result):
        """A session can override argv on both creation and load. Set it before prompting."""
        if isinstance(result.get("configOptions"), list):
            self.acp_options = [_dict(o) for o in result["configOptions"]]
        model_option = acp_option(self.acp_options, "model")
        effort_option = acp_option(self.acp_options, *EFFORT_KEYS)
        models_block = _dict(result.get("models"))
        if isinstance(models_block.get("availableModels"), list):
            self.acp_available_models = {r.get("modelId") for r in models_block["availableModels"]
                                         if isinstance(r, dict) and isinstance(r.get("modelId"), str)}
        avail_ids = self.acp_available_models
        opt_values = {o.get("value") for o in (model_option.get("options") or ())
                      if isinstance(o, dict) and isinstance(o.get("value"), str)}
        current = model_option.get("currentValue") or models_block.get("currentModelId")
        level = effort_option.get("currentValue")
        model, effort = self.provider.model, self.provider.effort
        label = self.provider.label
        combined = (f"{model}-{effort}" if (not model_option and model and effort
                    and model not in avail_ids and f"{model}-{effort}" in avail_ids) else "")
        target_model = combined or model
        if ident == 2 and target_model:
            if model_option and opt_values and target_model not in opt_values:
                raise ProviderError("Check the model ID with /model or choose /model auto.")
            if not model_option and avail_ids and target_model not in avail_ids:
                raise ProviderError("Check the model ID with /model or choose /model auto.")
            if current != target_model:
                if model_option:
                    self.request(4, "session/set_config_option", {
                        "sessionId": self.thread, "configId": model_option["id"], "value": target_model})
                else:
                    self.request(4, "session/set_model", {"sessionId": self.thread, "modelId": target_model})
                return True
        if ident in (4, 5) and target_model:
            confirmed = current if "configOptions" in result else models_block.get("currentModelId")
            if confirmed and confirmed != target_model:
                raise ProviderError(f"{label} did not apply the requested model. Check /model before retrying.")
        if effort and not combined:
            if ident == 5:
                if "configOptions" in result and level and level != effort:
                    raise ProviderError(f"{label} did not apply the requested effort. Check /effort before retrying.")
            elif not effort_option:
                raise ProviderError(f"This {label} session has no effort setting. Use /effort auto.")
            elif level != effort or (ident == 4 and "configOptions" not in result):
                self.request(5, "session/set_config_option", {
                    "sessionId": self.thread, "configId": effort_option["id"], "value": effort})
                return True
        self.report_model(model or current)
        return False

    def acp(self, method, ident, params, result):
        if ident == 1 and not self.sent:
            capabilities = _dict(_dict(result.get("agentCapabilities")).get("promptCapabilities"))
            if self.images and capabilities.get("image") is not True:
                raise ProviderError("The installed CLI does not support images. No message was sent.")
            servers = [{"name": "toolsengine", "env": [], **self.bridge}] if self.bridge else []
            start = {"cwd": str(self.provider.cwd), "mcpServers": servers}
            if self.thread:
                start["sessionId"] = self.thread
            self.request(2, "session/load" if self.thread else "session/new", start)
        elif not self.sent and ident in (2, 4, 5):
            if ident == 2:
                self.accepted(result.get("sessionId", self.thread))
            if self.acp_settings(ident, result):
                return
            self.request(3, "session/prompt", {"sessionId": self.thread, "prompt": self.user_input()})
            self.sent = True
        elif ident == 3 and self.sent:
            if result.get("stopReason") not in ("end_turn", "stop", "completed", "refusal"):
                self.fail(result, self.provider.label + " stopped before the turn completed.")
            self.done(result)
        elif method == "session/update" and self.sent and params.get("sessionId", self.thread) == self.thread:
            # session/load can replay previous replies before it acknowledges the session.
            update = _dict(params.get("update") or params)
            kind = update.get("sessionUpdate") or update.get("type")
            if kind == "agent_message_chunk":
                self.text(_dict(update.get("content")).get("text"))
            elif kind in ("agent_thought_chunk", "agent_thought_summary_chunk"):
                self.activity("Thinking")
                content = _dict(update.get("content"))
                summary = update.get("summary") or content.get("summary")
                if kind == "agent_thought_summary_chunk" or content.get("type") == "summary":
                    summary = content.get("text")
                self.public_summary(summary, delta=True)
            elif kind == "tool_call" or (kind == "tool_call_update" and
                                          update.get("status") in ("in_progress", "completed", "failed")):
                purpose=update.get("kind")
                label=purpose.capitalize() if purpose in ("read","edit","delete","move","search","execute","fetch") else "Tool"
                self.note_tool(update.get("toolCallId"),status=update.get("status"),label=label)

    def agy(self, obj):
        event = str(obj.get("event")).lower()
        if event in ("step_update", "result") and "conversation_id" in obj:
            self.check_session(obj["conversation_id"])
        if event in ("init", "session_start"):
            init = _dict(obj.get("init"))
            self.accepted(obj.get("conversation_id") or obj.get("session_id") or init.get("conversation_id"),
                          init.get("model") or obj.get("model"))
        elif event == "step_update":
            step = _dict(obj.get("step_update"))
            kind = str(step.get("step_type")).lower()
            if kind == "agent_response":
                self.text(step.get("text_delta"))
            elif kind in ("thinking", "thought", "planner_thought", "reasoning"):
                self.activity("Thinking")
                self.public_summary(step.get("summary_delta") or step.get("summary"), step.get("step_id"),
                                    delta=bool(step.get("summary_delta")))
            elif kind == "tool":
                self.note_tool(step.get("step_id"),step.get("tool_name"),step.get("status"))
        elif event == "result":
            result = _dict(obj.get("result"))
            if "conversation_id" in result:
                self.check_session(result["conversation_id"])
            if str(result.get("status")).upper() != "SUCCESS" or result.get("error"):
                self.fail(result)
            self.done(result, result.get("response"))
        elif event == "error":
            self.fail(obj.get("error"))

    def claude(self, obj):
        if obj.get("parent_tool_use_id"):
            return
        kind = obj.get("type")
        if kind in ("stream_event", "assistant", "result") and "session_id" in obj:
            self.check_session(obj["session_id"])
        if kind == "system" and obj.get("subtype") == "init":
            self.accepted(obj.get("session_id"), obj.get("model"))
        elif kind == "stream_event":
            event = _dict(obj.get("event"))
            if event.get("type") == "message_start":
                self._record_usage(_dict(_dict(event.get("message")).get("usage")))
            elif event.get("type") == "message_delta":
                self._record_usage(_dict(event.get("usage")))
            delta = _dict(event.get("delta"))
            if (event.get("type") == "content_block_start" and
                    _dict(event.get("content_block")).get("type") == "tool_use" and not obj.get("isReplay")):
                block=event["content_block"]
                self.note_tool(block.get("id"),block.get("name"))
            elif delta.get("type") == "text_delta":
                self.text(delta.get("text"))
            elif delta.get("type") in ("thinking_delta", "thinking_summary_delta") and not obj.get("isReplay"):
                self.activity("Thinking")
                self.public_summary(delta.get("summary") or (delta.get("text") if
                                    delta["type"] == "thinking_summary_delta" else None), delta=True)
        elif kind == "user" and self.thread and obj.get("session_id") == self.thread and not obj.get("isReplay"):
            blocks = _dict(obj.get("message")).get("content")
            if isinstance(blocks,list):
                for block in blocks:
                    if _dict(block).get("type")=="tool_result":
                        self.note_tool(block.get("tool_use_id"),status="failed" if block.get("is_error") else "completed")
        elif kind == "assistant":
            blocks = _dict(obj.get("message")).get("content") or []
            if not obj.get("isReplay"):
                self.report_model(_dict(obj.get("message")).get("model"))
                for block in blocks:
                    if _dict(block).get("type") == "thinking":
                        self.public_summary(block.get("summary"))
                    if _dict(block).get("type")=="tool_use":
                        self.note_tool(block.get("id"),block.get("name"))
            if obj.get("error"):
                self.fail(obj.get("error"))
            for block in blocks:
                if _dict(block).get("type") == "text" and isinstance(block.get("text"), str):
                    self.provisional += block["text"]
                    self.text(self.provisional, replace=True)
        elif kind == "result":
            if (obj.get("is_error") or obj.get("error") or obj.get("subtype") != "success" or
                    obj.get("stop_reason") in ("max_tokens", "error", "model_context_window_exceeded",
                                               "cancelled", "canceled", "interrupted", "pause_turn", "tool_use")):
                self.fail(obj.get("result") or obj.get("errors"))
            self.done(obj, obj.get("result"))
        elif kind == "error":
            self.fail(obj.get("error"))

    def stop(self, *, wait=True):
        if not self._interrupt_sent and self.sent and self.thread:
            self._interrupt_sent = True
            if self.command == "codex" and self.turn_id:
                self.send({"jsonrpc": "2.0", "method": "turn/interrupt",
                           "params": {"threadId": self.thread, "turnId": self.turn_id}})
            elif self.uses_acp:
                self.send({"jsonrpc": "2.0", "method": "session/cancel",
                           "params": {"sessionId": self.thread}})
        self.cancelled.set()
        if wait and self.started.is_set() and self.runner is not threading.current_thread():
            self.finished.wait(1.5)

    def _reset_attempt(self, original_prompt):
        had_thread = bool(self.thread)
        self.thread = None
        self.sent = False
        self.turn_id = None
        self.rpc_pending = None
        self.pending.clear()
        self.acp_options = []
        self.acp_available_models = set()
        self.answer = ""
        self.provisional = ""
        self.parts.clear()
        self.error = ""
        self.stderr_tail = ""
        if had_thread and self.fallback_messages and not self._resumed_fallback:
            self._resumed_fallback = True
            self.prompt = recovery_context_prompt(self.fallback_messages, original_prompt)

    def _drive_with_rotation(self):
        original_prompt = self.prompt
        if not self.provider.auto_login or self.provider.login is None:
            return self.drive()
        candidates = telogins_candidates(self.provider.name, model=self.provider.model,
                                         hub_telogins=self.provider.telogins_state)
        queue_logins = [self.provider.login] + [c for c in candidates if c != self.provider.login]
        last_exc = None
        for idx, login in enumerate(queue_logins):
            if idx > 0:
                program = executable(login.command)
                if not program:
                    continue
                self._reset_attempt(original_prompt)
                self.provider.login = login
                self.provider.command = login.command
                self.provider.executable = program
                self.command = login.command
                self.emit("account", login)
                self.activity("Rotating TELogins")
            try:
                return self.drive()
            except ProviderError as exc:
                last_exc = exc
                if (self.answer or self.reported_tool or self.cancelled.is_set()
                        or not _rotatable_error(exc) or idx + 1 >= len(queue_logins)):
                    raise
        if last_exc is not None:
            raise last_exc

    def run(self):
        self.runner = threading.current_thread()
        self.started.set()
        result = ("cancelled", None)
        try:
            if not self.cancelled.is_set():
                try:
                    self._drive_with_rotation()
                except ProviderError as exc:
                    if (self.thread and not self._resumed_fallback and not self.cancelled.is_set()
                            and "unavailable in " in str(exc)):
                        self._reset_attempt(self.prompt)
                        self._drive_with_rotation()
                    else:
                        raise
                if self.complete:
                    saved = self.provider.pointer(self.thread)
                    payload = dict(completion_tokens=self.output_tokens, provider=saved)
                    if self.input_tokens:
                        payload["prompt_tokens"] = self.input_tokens
                    if self.context_window:
                        payload["context_window"] = self.context_window
                    result = ("done", payload)
        except ProviderError as exc:
            result = ("error", str(exc))
        except (OSError, subprocess.SubprocessError):
            result = ("error", self.error or f"Could not communicate with {self.command}. Check its installation.")
        except (ValueError, RecursionError, TypeError, KeyError, AttributeError, OverflowError, IndexError):
            result = ("error", f"Unexpected data from {self.command}. Check the installed CLI version.")
        finally:
            self.stderr_tail = ""
            try:
                # Preserve a known-good thread ID when cancelled before CLI session accepted it.
                saved = self.provider.pointer(self.thread) \
                        if (self.thread and not self.complete) else None
                if self.cancelled.is_set():
                    # Emit the partial reply with the provider pointer so the next message resumes.
                    payload = {"provider": saved} if saved else None
                    self.emit("cancelled", payload)
                else:
                    self.emit(*result)
            finally:
                self.finished.set()
                self.runner = None

    def drive(self):
        from tesolo_hooks import tool_bridge
        if (self.provider.raw or self.provider.knowledge or self.provider.knowledge_dir
                or self.provider.knowledge_config or self.provider.browser is not None
                or self.provider.fleet or self.provider.fra or self.provider.toolset):
            bridge = tools_bridge(
                self.tools_mode, self.provider.cwd,
                knowledge=self.provider.knowledge,
                knowledge_dir=self.provider.knowledge_dir,
                knowledge_config=self.provider.knowledge_config,
                browser=self.provider.browser,
                fleet=self.provider.fleet,
                fra=self.provider.fra,
                toolset=self.provider.toolset,
                raw=self.provider.raw,
            )
        else:
            bridge = tools_bridge(self.tools_mode, self.provider.cwd)
        with tool_bridge(bridge, getattr(self, "hooks", None), self.provider.cwd) as self.bridge:
            self._drive_cli()

    def _apply_adapter_env(self, env: dict[str, str]) -> dict[str, str]:
        out = dict(env)
        out["TESOLO_UNIFIED_CONTEXT"] = "1"
        if self.provider.api_only:
            if self.command == "gemini":
                settings_file = self.provider._write_gemini_system_settings()
                out["GEMINI_CLI_SYSTEM_SETTINGS_PATH"] = str(settings_file)
            elif self.command == "grok":
                out.update(
                    GROK_SUBAGENTS="0",
                    GROK_MEMORY="0",
                    GROK_CAMPAIGNS="0",
                    GROK_CURSOR_MCPS_ENABLED="0",
                    GROK_CLAUDE_MCPS_ENABLED="0",
                )
        return out

    def login_environment(self):
        login = self.provider.login
        if login is None:
            return self._apply_adapter_env(dict(os.environ))
        try:
            current = select_login(login.provider, login.account, login.command)
        except ValueError as exc:
            raise ProviderError(str(exc)) from None
        if current != login:
            raise ProviderError("The selected login changed. Check /account. No account was substituted.")
        check = login.check_command()
        if check:
            # Delivery may contact the holder. Keep Stop responsive, and never
            # forward helper diagnostics or login metadata to the transcript.
            self.activity("Checking TELogins")
            deadline = time.monotonic() + min(45, self.provider.timeout or 45)
            with subprocess.Popen(check, cwd=Path.home(), stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  start_new_session=True) as process:
                try:
                    while process.poll() is None:
                        if self.cancelled.wait(.05) or time.monotonic() >= deadline:
                            break
                finally:
                    if process.poll() is None:
                        self.terminate(process)
                if process.returncode != 0 or not login.has_file():
                    raise ProviderError("TELogins could not verify this login. Check /account and retry.")
        return self._apply_adapter_env(login.environment())

    def _drive_cli(self, argv=None):
        try:
            argv = argv or self.provider.argv(self.thread, self.bridge, images=bool(self.images))
            start = time.monotonic()
            env = self.login_environment()
            self.open()
            if self.cancelled.is_set():
                return
            with subprocess.Popen(argv, cwd=self.provider.cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, bufsize=0, start_new_session=True) as process:
                try:
                    self.pump(process, start)
                    if self.complete and not self.cancelled.is_set():
                        self.settle(process)
                finally:
                    process.stdin.close()
                    if process.returncode is None:
                        self.terminate(process, bridge=bool(self.bridge))
                    elif process.returncode and self.complete:
                        raise ProviderError(self.error or f"{self.command} exited with an error. Check the reply before retrying.")
        finally:
            self.provider.cleanup_temp_files()

    def stderr(self, block):
        # A diagnostic can span multiple reads. Keep only a short, private suffix.
        text = self.stderr_tail + block.decode("utf-8", "replace")
        self.error = diagnostic(text, self.command, self.error)
        self.stderr_tail = text[-96:]

    def settle(self, process):
        # Let the CLI persist its session after EOF. Waiting without reading can
        # deadlock on a full pipe and hide a failing exit behind a success packet.
        process.stdin.close()
        deadline = time.monotonic() + 0.6
        with selectors.DefaultSelector() as sel:
            for pipe in (process.stdout, process.stderr):
                sel.register(pipe, selectors.EVENT_READ)
            while not self.cancelled.is_set() and time.monotonic() < deadline:
                for key, _ in sel.select(0.04):
                    try:
                        block = os.read(key.fd, 65536)
                    except BlockingIOError:
                        continue
                    if not block:
                        sel.unregister(key.fileobj)
                    elif key.fileobj is process.stderr:
                        self.stderr(block)
                if process.poll() is not None:
                    return

    @staticmethod
    def exited(process):
        # Preserve the process-group ID for shutdown when a descendant holds
        # stdout open after the CLI has already exited.
        if hasattr(os, "waitid") and hasattr(os, "WNOWAIT"):
            return bool(os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT))
        return process.poll() is not None

    @staticmethod
    def terminate(process, *, bridge=False):
        try:
            os.killpg(process.pid, signal.SIGTERM)
            if bridge:
                # The CLI can exit immediately. Let its MCP bridge close the
                # separate connector groups before forcing this group to stop.
                time.sleep(0.4)
            elif hasattr(os, "waitid") and hasattr(os, "WNOWAIT"):
                # Keep the process group ID reserved until even a stubborn
                # grandchild has been stopped. Popen reaps the leader on exit.
                deadline = time.monotonic() + 0.4
                while time.monotonic() < deadline:
                    if os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
                        break
                    time.sleep(0.01)
            else:
                try:
                    process.wait(timeout=0.4)
                    return
                except subprocess.TimeoutExpired:
                    pass
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, ChildProcessError):
            pass

    def pump(self, process, start):
        data = bytearray()
        writing = False
        with selectors.DefaultSelector() as sel:
            for pipe in (process.stdin, process.stdout, process.stderr):
                os.set_blocking(pipe.fileno(), False)
            sel.register(process.stdout, selectors.EVENT_READ)
            sel.register(process.stderr, selectors.EVENT_READ)
            while sel.get_map() and not self.complete and not self.cancelled.is_set():
                if self.provider.timeout and time.monotonic() - start >= self.provider.timeout:
                    raise ProviderError("Turn timed out. Use /timeout to adjust the time in seconds.")
                if self.pending and not writing and not process.stdin.closed:
                    sel.register(process.stdin, selectors.EVENT_WRITE)
                    writing = True
                ready = sel.select(0.08)
                if not any(k.fileobj is process.stdout for k, _ in ready) and self.exited(process):
                    # Check once more for final bytes written between select and exit.
                    ready.append((sel.get_key(process.stdout), 0))
                for key, mask in ready:
                    if self.cancelled.is_set():
                        return
                    pipe = key.fileobj
                    if pipe == process.stdin:
                        try:
                            n = os.write(key.fd, self.pending)
                        except BlockingIOError:
                            continue
                        except BrokenPipeError:
                            sel.unregister(pipe)
                            pipe.close()
                            continue
                        del self.pending[:n]
                        if not self.pending:
                            sel.unregister(pipe)
                            writing = False
                            if self.command == "claude" or (self.command == "agy" and not self.uses_acp):
                                pipe.close()
                        continue
                    try:
                        block = os.read(key.fd, 65536)
                    except BlockingIOError:
                        if mask:
                            continue
                        block = b""
                    if not block:
                        sel.unregister(pipe)
                    if pipe == process.stderr:
                        if block:
                            self.stderr(block)
                        continue
                    data.extend(block)
                    if len(data) > 64 * 1024 * 1024:
                        raise ProviderError("The CLI returned an oversized message.")
                    while (end := data.find(b"\n")) >= 0 or (not block and data):
                        if self.cancelled.is_set():
                            return
                        n = end + 1 if end >= 0 else len(data)
                        line = bytes(data[:n]).strip()
                        del data[:n]
                        if line.startswith(b"{"):
                            self.receive(json.loads(line))
                            if self.complete:
                                return
                        elif line:
                            self.error = diagnostic(line.decode("utf-8", "replace"), self.command, self.error)
                    if not block:
                        # stdout EOF is terminal. A grandchild may still hold stderr.
                        if not process.stderr.closed:
                            extra = process.stderr.read(65536)
                            if extra:
                                self.stderr(extra)
                        raise ProviderError(self.error or f"{self.provider.label} disconnected before confirming the reply.")
        if not self.complete and not self.cancelled.is_set():
            raise ProviderError(self.error or f"{self.provider.label} disconnected before confirming the reply.")

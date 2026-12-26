"""Private optional service adapters. This module is excluded from portable distributions."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

from tesolo_commands import CommandJob, CommandResult, _plain, _require_idle
from tesolo_instance import DirectEndpoint

_FLEET_KEYS = ("fleet", "fleet_scope", "fleet_size", "fleet_engine")


def persist_fleet(c, state_root=None):
    """Persist this chat's fleet keys to disk so a reconnect can restore them."""
    if not c.local or not isinstance(getattr(c, "sid", None), str):
        return
    changes = {k: c.state[k] for k in _FLEET_KEYS if k in c.state}
    if not changes and not c.state.get("fleet"):
        return
    try:
        port_id = (c.port.base_url if isinstance(c.port, DirectEndpoint) else c.port)
        changes["fleet_scope_parts"] = [str(c.sid), str(port_id),
                                        str(c.workspace or Path.cwd()),
                                        str(getattr(getattr(c, "window", None), "allocation", "") or "")]
    except Exception:
        pass
    save_fleet_state(c.sid, changes, state_root=state_root)


def rekey_fleet(state, sid, port_id, workspace, allocation):
    """Re-stamp persisted fleet state to the current scope when only the GPU
    allocation changed for the same chat+workspace+port."""
    if not isinstance(state, dict) or state.get("fleet") is not True:
        return state
    parts = state.get("fleet_scope_parts")
    if not isinstance(parts, list) or len(parts) != 4:
        return state
    old_sid, old_port, old_workspace, old_allocation = (str(x) for x in parts)
    if (old_sid != str(sid) or old_port != str(port_id) or old_workspace != str(workspace)):
        return state
    if old_allocation == str(allocation):
        return state
    scope = hashlib.sha256(json.dumps(
        [str(sid), str(port_id), str(workspace), str(allocation)]).encode()).hexdigest()[:32]
    return {**state, "fleet_scope": scope,
            "fleet_scope_parts": [str(sid), str(port_id), str(workspace), str(allocation)]}


_ALIASES = {"colab":"colab-account","colab-accounts":"colab-account","openshell":"open-shell",
            "attach-instance":"join-instance","projectvm":"vmproject","pvm":"vmproject",
            "gpu":"run-instance","instance":"run-instance","im":"run-instance",
            "instance-manager":"run-instance","instances":"run-instance",
            "rentals":"nebius","gpu-rentals":"nebius","vast":"vast-rentals",
            "vm-project":"vmproject","project-vm":"vmproject","qwen-fleet":"fleet",
            "size":"fleet","parallel":"fleet","parallelism":"fleet"}
_MENU = {
    "/fleet":"Manage local workers for this chat",
    "/size":"Set this chat’s concurrent workers with /size 4f",
    "/colab-account":"Show or change Colab profiles",
    "/pricing":"Refresh live Colab or ToolsEnabled GPU Rentals pricing",
    "/rentals":"Check live ToolsEnabled GPU Rentals (Vendors: Nebius, Vast.ai Secure Cloud)",
    "/nebius":"Check live Nebius GPU offers under ToolsEnabled GPU Rentals",
    "/vast":"Check live Vast.ai Secure Cloud GPU offers",
    "/fra":"Show connected computers",
    "/colab-bridge":"Manage the optional Colab tunnel",
    "/vmproject":"Choose a remote project",
    "/join-instance":"Join an existing local, Colab or ToolsEnabled rental GPU",
    "/run-instance":"Check running GPUs and ToolsEnabled GPU Rentals",
    "/open-shell":"Manage a sandbox",
}
_COLAB_SLOTS = (1, 2, 3, 4, 5, 6, 7, 8)
_COLAB_SLOT_STRS = ("1", "2", "3", "4", "5", "6", "7", "8")
_OPTIONS = {
    "/fra":("status","on","off"),"/colab-bridge":("status","on","off"),
    "/fleet":("on","off","status","list","stop","preset","v4","v6"),
    "/size":("status","preset"),"/join-instance":("status","desktop",*_COLAB_SLOT_STRS,"auto"),
    "/pricing":("rentals","nebius","vast","nebius spot","nebius on-demand"),
    "/rentals":("all","nebius","vast","spot","on-demand"),
    "/nebius":("all","nebius","vast","spot","on-demand","eu-north1","eu-west1","eu-south1","us-central1","uk-south2"),
    "/vast":("on-demand",),
    "/run-instance":("status","pricing","rentals","nebius","vast","join "),
    "/open-shell":("status","on","run ","off"),
    "/colab-account":("status",),"/vmproject":("list","status"),
}
_HELP = (
    ("Colab", "/colab-account status lists profiles. /colab-account PROFILE changes the next session. /colab-account free PROFILE SESSION releases a session."),
    ("Join", "/join-instance lists running GPUs in Instance Manager (Local, Colab & active ToolsEnabled GPU Rentals). /join-instance 1, 2, desktop, auto or tegpu-<id> opens another chat. Leave that chat to return here."),
    ("Instances", "/run-instance, /gpu, /instance and /im list available GPUs. Use /run-instance pricing, /run-instance rentals (or nebius/vast), or /run-instance join <slot|tegpu-id>. Run instance-manager in a terminal to start a new GPU."),
    ("Pricing", "/pricing checks the current Colab account’s usage, balance and sample time. /rentals, /nebius, or /vast [all|nebius|vast] [spot|on-demand|all] [--region REGION] checks live ToolsEnabled GPU Rentals (Vendors: Nebius, Vast.ai Secure Cloud) USD/hour rates. Neither starts a GPU."),
    ("Remote projects", "/vmproject list shows projects. Use /vmproject use ID, sync, refresh, create, save-env or off. File tools stay in the local workspace."),
    ("FRA", "/fra lists connected computers. /fra on or /fra off controls remote tools for this user. Pairing stays unchanged."),
    ("Colab tunnel", "/colab-bridge status checks the optional tunnel. /colab-bridge on or off changes it."),
    ("OpenShell", "/open-shell on prepares a sandbox. /open-shell run COMMAND runs your command there. /open-shell status checks it. /open-shell off leaves it."),
)
_FLEET_HELP = (
    ("Fleet", "/fleet on enables local worker tools for this conversation when /tools is on. /fleet list shows workers. /fleet stop ID stops one. /fleet off stops this chat’s workers and disables Fleet."),
    ("Fleet engine", "/fleet v6 selects the Fleet V6 hub engine for this chat. /fleet v4 returns to the default V4 engine."),
    ("Worker count", "/size 4f enables Fleet and requests up to four concurrent workers for this chat. /size preset restores the preset count. /parallel, /parallelism and /fleet accept the same options. Running workers keep their settings."),
)
_BASE = ("colab-account","open-shell","fra","colab-bridge","vmproject","join-instance","pricing","nebius","vast-rentals","run-instance")
_METHODS = {"colab-account":"_account","open-shell":"_shell","fra":"_fra",
            "colab-bridge":"_colab_bridge",
            "vmproject":"_vm","join-instance":"_join","fleet":"_fleet","pricing":"_pricing",
            "nebius":"_nebius","vast-rentals":"_vast","run-instance":"_instances"}
_BIN = {"manager":"tesolo-instance-manager","vm":"tesolo-projectvm",
        "shell":"tesolo-open-shell","fleet":"tesolo-fleet-v4","fleet6":"tesolo-fleet-v6"}
_SOLO_BIN = {
    "manager": ("tesolo-instance-manager", "im_picker.py", "te-instance-manager"),
    "vm": ("tesolo-projectvm",),
    "shell": ("tesolo-open-shell",),
    "fleet": ("tesolo-fleet-v4",),
    "fleet6": ("tesolo-fleet-v6", "fleetV6"),
}
_V6_STATE_ROOT = Path.home()/".local"/"state"/"fleet-v6-tesolo"
_V6_ACTOR = "local"
_PORTS = {18100:0,18110:1,18111:2,18112:3,18113:4,18114:5,18115:6,18116:7,18117:8}


def _default_services_root():
    custom = os.environ.get("TESOLO_SERVICES_ROOT", "").strip()
    if custom:
        return Path(custom).expanduser()
    xdg = Path(os.environ.get("XDG_DATA_HOME") or "")
    share = xdg if xdg.is_absolute() else Path.home() / ".local" / "share"
    solo = share / "tesolo"
    return solo


def _default_manager_bin():
    for candidate in (
        Path.home() / ".local/share/tesolo/bin/tesolo-instance-manager",
        Path.home() / ".local/bin/instance-manager",
    ):
        if candidate.is_file():
            return candidate
    return Path.home() / ".local/bin/instance-manager"


def _word(value):
    return " ".join(_plain(value).split())


def _token(value, label):
    if not isinstance(value,str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.:@-]*",value):
        raise ValueError(f"Choose a valid {label}.")
    return value


def _decode(raw):
    try:
        result = json.loads(raw)
    except ValueError:
        for line in reversed(raw.splitlines()):
            try:
                result = json.loads(line)
            except ValueError:
                continue
            if isinstance(result,dict):
                return result
        raise ValueError("No service response.")
    if not isinstance(result,dict):
        raise ValueError("Invalid service response.")
    return result


def _failure(label,data):
    code = str(data.get("code") or "")
    clean = f" ({code})" if re.fullmatch(r"[A-Z][A-Z0-9_]{1,70}",code) else ""
    return CommandResult(f"{label} could not finish{clean}. Check status before trying again.")


def _counts(data):
    capacity = max(1,int(data.get("instance_slots") or 1))
    attached = data.get("bound_window_count")
    if type(attached)!=int:
        attached = len(data.get("bound_windows") or data.get("attached_windows") or [])
    return f"{max(0,attached)}/{capacity} windows"


def _account_summary(data):
    from tesolo_lens_ui import _design
    auth = data.get("colab_auth") or {}
    mode = data.get("mode") or auth.get("profile_mode") or "auto"
    current = data.get("effective_profile") or auth.get("profile")
    rows = [f"Colab · {_word(mode)}" + (f" · using {_word(current)}" if current else "")]
    burn_total = 0.0
    burn_accts = 0
    bal_total = 0.0
    all_burn_have_bal = True
    for account in data.get("accounts") or []:
        if not isinstance(account,dict):
            continue
        key = _word(account.get("key") or account.get("profile") or "?")
        signed = "signed in" if account.get("authenticated") else "sign-in needed"
        units = account.get("balance_cu")
        has_units = type(units) in (int, float) and units >= 0
        amount = f"{units:.1f} CU" if type(units) in (int,float) else "CU unavailable"
        rate_v = account.get("rate_cu_hr")
        is_burning = type(rate_v) in (int, float) and rate_v > 0
        rate_s = f" · {rate_v:.2f} CU/h" if is_burning else ""
        rw_s = ""
        if is_burning:
            burn_total += float(rate_v)
            burn_accts += 1
            if has_units:
                bal_total += float(units)
                rw_lbl, _ = _design["format_runway"](units, rate_v)
                if rw_lbl:
                    rw_s = f" · {rw_lbl}"
            else:
                all_burn_have_bal = False
        cap = account.get("max_assignments")
        free = account.get("free_slots")
        if free is None and type(cap) is int:
            free = max(0,cap-int(account.get("active_assignments") or 0))
        act_n = account.get("active_assignments")
        loc_slots = account.get("local_slots") if isinstance(account.get("local_slots"), list) else []
        if type(free) is int:
            slot_s = f" · {free} free slots"
        elif type(act_n) is int:
            if act_n == 0:
                slot_s = " · idle"
            elif "session_details" in account:
                ext_n = max(0, act_n - len(loc_slots))
                if loc_slots and ext_n > 0:
                    slot_s = f" · {len(loc_slots)} local + {ext_n} external"
                elif ext_n > 0:
                    slot_s = f" · {ext_n} external"
                else:
                    slot_s = f" · {act_n} local"
            else:
                slot_s = f" · {act_n} active"
        else:
            slot_s = ""
        mark = "● " if (current and key.lower() == str(current).lower()) else "○ "
        rows.append(f"{mark}{key} · {signed} · {amount}{rate_s}{rw_s}{slot_s}")
        details = account.get("session_details")
        if isinstance(details, list) and details:
            valid_dets = [d for d in details if isinstance(d, dict) and isinstance(d.get("name") or d.get("endpoint"), str) and (d.get("name") or d.get("endpoint")).strip()]
            for di, det in enumerate(valid_dets):
                nm = det.get("name") or det.get("endpoint")
                hw = _word(det.get("hardware") or "")
                lsn = det.get("local_slot")
                where = f"Colab {lsn}" if lsn in _COLAB_SLOTS else "external"
                tag = f" ({hw} · {where})" if hw else f" ({where})"
                branch = "  ╰─ " if di == len(valid_dets) - 1 else "  ├─ "
                rows.append(branch + "Session " + _word(nm) + tag)
        else:
            valid_sess = []
            for sess in account.get("sessions") or []:
                name = (sess.get("name") or sess.get("session") or sess.get("id")) if isinstance(sess,dict) else sess
                if isinstance(name,str) and name.strip():
                    valid_sess.append(name)
            for si, name in enumerate(valid_sess):
                branch = "  ╰─ " if si == len(valid_sess) - 1 else "  ├─ "
                rows.append(branch + "Session " + _word(name))
    if burn_accts >= 2 and burn_total > 0:
        pool_rw = ""
        if all_burn_have_bal and bal_total >= 0:
            rw_lbl, _ = _design["format_runway"](bal_total, burn_total)
            if rw_lbl:
                pool_rw = f" · {bal_total:.1f} CU pooled · {rw_lbl}"
        rows.append(f"Total live burn · {burn_total:.2f} CU/h across {burn_accts} active accounts{pool_rw}")
    return CommandResult("\n".join(rows))


def _join_summary(data):
    rows = []
    routes = data.get("slots") or data.get("colab_slots") or {}
    if not isinstance(routes,dict):
        routes = {}
    for slot,info in [("desktop",data.get("desktop")), *routes.items()]:
        if not isinstance(info,dict) or not info.get("active") or not info.get("healthy"):
            continue
        if info.get("launch_active") or info.get("allocated_only"):
            continue
        if str(slot) not in ("desktop",*_COLAB_SLOT_STRS):
            continue
        model = _word(info.get("model_label") or info.get("model") or info.get("model_family") or info.get("preset_id") or "Ready")
        rows.append(f"/join-instance {slot} · {model} · {_counts(info)}")
    return CommandResult("\n".join(rows) or "No running instance is ready to join.")


def _vm_status(data):
    rows = ["Projects on the private mirror"]
    for item in data.get("vms") or []:
        if not isinstance(item,dict):
            continue
        ident = _word(item.get("id") or "?")
        loaded = [str(s) for s in item.get("attached_slots") or [] if str(s) in _COLAB_SLOT_STRS]
        label = "slot " + ", ".join(loaded) if loaded else ("staged" if item.get("selected") else "")
        rows.append(" · ".join(x for x in (ident,_word(item.get("name") or ""),label) if x))
    if len(rows)==1:
        rows.append("No projects yet. Use /vmproject create to add one.")
    return CommandResult("\n".join(rows))


def _vm_result(data):
    action = data.get("action")
    if action=="staged":
        name = _token(data["vm"]["id"],"project ID")
        return CommandResult(f"Project {name} staged for Colab.",dict(vm_id=name, vm_slot=None, vm_staged=True))
    if action=="attach":
        active = data["active"]
        name = _token(active["vm_id"],"project ID")
        slot = int(active["slot"])
        if slot not in _COLAB_SLOTS:
            raise ValueError("Missing Colab slot.")
        return CommandResult(f"Project {name} loaded on slot {slot}. File tools use the local workspace.",
                             dict(vm_id=name,vm_slot=slot,vm_staged=False))
    if action=="detach":
        sync = data.get("sync") or {}
        note = "Changes could not be synced. Check the remote copy." if sync.get("ok") is False else "Detached."
        return CommandResult(f"Remote project · {note}",dict(vm_id=None,vm_slot=None,vm_staged=False))
    raise ValueError("Unknown project response.")


def _bridge(data):
    mode = "on" if data["enabled"] else "off"
    labels = [f"Colab bridge · {mode}"]
    for slot,info in (data.get("slots") or {}).items():
        if str(slot) in _COLAB_SLOT_STRS and isinstance(info,dict):
            labels.append(f"Slot {slot} · " + ("connected" if info.get("tunnel_active") else "disconnected"))
    return CommandResult("\n".join(labels))


class Services:
    instructions = ("AGENTS.md",".tesolo.md")

    def __init__(self, root=None, manager=None, home=None, *, runner=CommandJob, execute=subprocess.run):
        self.root = Path(root) if root else _default_services_root()
        self.manager = Path(manager) if manager else _default_manager_bin()
        self.home = Path(home) if home else (
            self.root / "state" / "qwen4-desktop"
            if (root is not None or self.root.name == "tesolo")
            else Path.home() / ".local" / "state" / "tesolo"
        )
        self.runner = runner
        self.execute = execute

    @staticmethod
    def names(local):
        modes = _BASE + (("fleet",) if local else ())
        return tuple("/"+name for name in (*modes,*(k for k,v in _ALIASES.items() if v in modes)))

    @staticmethod
    def help(local):
        return _HELP + (_FLEET_HELP if local else ())

    @classmethod
    def menu(cls,local):
        names=set(cls.names(local))
        hidden={"/"+name for name in _ALIASES if "/"+name not in _MENU}
        return (hidden & names,{k:v for k,v in _MENU.items() if k in names},
                {k:v for k,v in _OPTIONS.items() if k in names})

    def dispatch(self,c,name,arg,*,busy):
        mode = _ALIASES.get(name,name)
        if c.simulation or "/"+mode not in self.names(c.local):
            raise ValueError("This command is unavailable in this session.")
        return getattr(self,_METHODS[mode])(c,arg,busy)

    def _context(self,c,*,worker_limit=None):
        sid = _token(c.sid,"chat ID")
        home = Path(c.window.home) if c.window else self.home
        data = c.window.record() if c.window else {}
        port = c.window.port if c.window else c.port
        direct_ep = port if isinstance(port, DirectEndpoint) else None
        if not c.local or (direct_ep is None and port not in _PORTS):
            port = None
        if c.window and (port is None or direct_ep is not None or int(c.window.slot)!=_PORTS[port]):
            raise ValueError("The instance changed. Rejoin from Instance Manager.")
        env = {k:v for k,v in os.environ.items()
               if not k.startswith(("TESOLO_WINDOW_","TESOLO_INSTANCE_","TESOLO_WINDOW_","TE_WINDOW_","QWEN_FLEET_"))
               and k not in ("TESOLO_HOME","TESOLO_OPENSHELL_SANDBOX","TESOLO_OPENSHELL_WORKDIR",
                             "TEGPU_NATIVE_DISPATCH","TE_IM_WARM_ONLY","TESOLO_ALLOCATION_ID",
                             "OPENAI_BASE_URL","CUSTOM_BASE_URL","TESOLO_TE_DEPTH","TESOLO_MAX_CONCURRENT_CHILDREN",
                             "TESOLO_MAX_SPAWN_DEPTH","TESOLO_CHILD_COMP_TOKENS",
                             "TOOLSENABLED_COMPUTERS_CONFIG","TOOLSENABLED_CONTRACT_ROUTING_CONFIG")}
        env["TESOLO_HOME"] = str(home)
        label = _fleet_scope(c) if c.local else hashlib.sha256(("tesolo\0"+sid).encode()).hexdigest()[:32]
        env["QWEN_FLEET_STATE_DIR"] = str(home/"fleet-v4-sessions"/("tesolo-"+label))
        if c.local and _fleet_engine(c)=="v6":
            state_root = _fleet_state_root(c)
            env["QWEN_FLEET_STATE_DIR"] = str(state_root)
            comp_cfg = _sync_v6_computers_config(state_root)
            if comp_cfg is not None:
                env["TOOLSENABLED_COMPUTERS_CONFIG"] = str(comp_cfg)
            if worker_limit is not None:
                env["TESOLO_MAX_CONCURRENT_CHILDREN"] = str(worker_limit)
        if direct_ep is not None:
            env["TESOLO_DIRECT_ENDPOINT"] = direct_ep.base_url
            env["TESOLO_INSTANCE_ENDPOINT"] = direct_ep.base_url
            env["TESOLO_INSTANCE_MODEL"] = direct_ep.model
            if depth:=c.depth():
                env["TESOLO_TE_DEPTH"]=str(depth)
            if worker_limit is not None:
                env["TESOLO_MAX_CONCURRENT_CHILDREN"]=str(worker_limit)
        elif port is not None:
            env.update(TESOLO_INSTANCE_ENDPOINT=f"http://127.0.0.1:{port}/v1",TESOLO_INSTANCE_SLOT=str(_PORTS[port]))
            if data.get("child_comp") is None:
                preset=data.get("locked_preset_config") or {}
                if isinstance(preset,dict) and preset.get("child_comp") is not None:
                    data={**data,"child_comp":preset["child_comp"]}
            for src,key in (("subagents","TESOLO_MAX_CONCURRENT_CHILDREN"),("spawn_depth","TESOLO_MAX_SPAWN_DEPTH"),
                            ("child_comp","TESOLO_CHILD_COMP_TOKENS"),("model","TESOLO_INSTANCE_MODEL"),
                            ("model_family","TESOLO_INSTANCE_MODEL_FAMILY"),("preset_id","TESOLO_INSTANCE_PRESET"),
                            ("target","TESOLO_INSTANCE_TARGET")):
                if data.get(src) not in (None,""):
                    env[key] = str(data[src])
            if depth:=c.depth():
                env["TESOLO_TE_DEPTH"]=str(depth)
            if worker_limit is not None:
                env["TESOLO_MAX_CONCURRENT_CHILDREN"]=str(worker_limit)
        return env

    def _program(self,key):
        names = _SOLO_BIN.get(key, (_BIN[key],))
        search_dirs = [self.root / "bin"]
        solo_bin = Path.home() / ".local" / "share" / "tesolo" / "bin"
        if solo_bin != self.root / "bin":
            search_dirs.append(solo_bin)
        for folder in search_dirs:
            for name in names:
                path = folder / name
                if path.is_file():
                    return [str(path)] if key in ("fleet","fleet6") else [sys.executable,"-EsB",str(path)]
        if key=="fleet6":
            raise ValueError("The Fleet V6 runtime is not installed in this session. Use /fleet v4 for the default engine.")
        raise ValueError("The required local service is unavailable in this installation.")

    def _call(self,c,key,action,extra,render,*,timeout=60,worker_limit=None):
        env = self._context(c,worker_limit=worker_limit)
        common = ["--tesolo-home",env["TESOLO_HOME"]]
        if key=="fleet6":
            argv = _fleet_v6_argv(c,action,extra)
            def done6(code,raw):
                try:
                    response = _decode(raw)
                except ValueError:
                    if action == "hub-stop" and not _v6_hub_alive(_fleet_state_root(c), _fleet_tree_key(c))[0]:
                        if c.window:
                            c.window.record()
                        return render({"ok": True, "stopped": True})
                    return CommandResult("Fleet V6 could not finish. Check /fleet status before trying again.")
                if code or response.get("ok") is False:
                    if action == "hub-stop" and not _v6_hub_alive(_fleet_state_root(c), _fleet_tree_key(c))[0]:
                        if c.window:
                            c.window.record()
                        return render({"ok": True, "stopped": True})
                    return _failure("Fleet V6",response)
                if c.window:
                    c.window.record()
                return render(response)
            return self.runner([*self._program(key),*argv],done6,env=env,timeout=timeout)
        if key=="fleet":
            command = [action,*extra,*common,"--json"]
        else:
            command = [*common,"--session-id",c.sid,"--action",action,*extra,"--json"]
        def done(code,raw):
            response = _decode(raw)
            if response.get("cancelled"):
                return CommandResult("No change.")
            if code or response.get("ok") is False:
                return _failure({"shell":"OpenShell","manager":"Instance Manager","vm":"Remote project","fleet":"Fleet"}[key],response)
            if c.window:
                c.window.record()
            return render(response)
        return self.runner([*self._program(key),*command],done,env=env,timeout=timeout)

    def _vast(self, c, arg, busy):
        return self._nebius(c, ("--vendor vast " + arg).strip(), busy)

    def _nebius(self,c,arg,busy):
        words = shlex.split(arg) if arg.strip() else []
        region = None
        tier = "all"
        vendor = "all"
        tier_map = {
            "spot": "preemptible", "preemptible": "preemptible", "--spot": "preemptible", "--preemptible": "preemptible",
            "on-demand": "on-demand", "on_demand": "on-demand", "--on-demand": "on-demand",
            "all": "all", "both": "all", "--all": "all",
        }
        i = 0
        while i < len(words):
            tok = words[i]
            low = tok.lower()
            if low in ("refresh","--refresh","-r","--live","live"):
                i += 1
                continue
            if low in ("nebius", "vast"):
                vendor = low
                i += 1
                continue
            if low in ("--vendor", "--provider") and i + 1 < len(words):
                val = words[i + 1].strip().lower()
                if val not in ("all", "nebius", "vast"):
                    raise ValueError("Choose vendor all, nebius, or vast.")
                vendor = val
                i += 2
                continue
            if low.startswith(("--vendor=", "--provider=")):
                val = tok.split("=", 1)[1].strip().lower()
                if val not in ("all", "nebius", "vast"):
                    raise ValueError("Choose vendor all, nebius, or vast.")
                vendor = val
                i += 1
                continue
            if low in tier_map:
                tier = tier_map[low]
                i += 1
                continue
            if low == "--tier" and i + 1 < len(words):
                val = words[i + 1].strip().lower()
                if val not in tier_map:
                    raise ValueError("Choose on-demand, spot (preemptible), or all.")
                tier = tier_map[val]
                i += 2
                continue
            if low.startswith("--tier="):
                val = tok.split("=", 1)[1].strip().lower()
                if val not in tier_map:
                    raise ValueError("Choose on-demand, spot (preemptible), or all.")
                tier = tier_map[val]
                i += 1
                continue
            if low == "--region" and i + 1 < len(words):
                region = words[i + 1].strip()
                i += 2
                continue
            if low.startswith("--region="):
                region = tok.split("=", 1)[1].strip()
                i += 1
                continue
            if region is None and re.fullmatch(r"[a-z]{2}-[a-z]+[0-9]+", low):
                region = low
                i += 1
                continue
            raise ValueError("Use /rentals [all|nebius|vast] [spot|on-demand|all] [--region REGION] to check live GPU rates.")
        if region is not None:
            if re.fullmatch(r"[a-z]{2}-[a-z]+[0-9]+", region.lower()):
                region = region.lower()
            elif not re.fullmatch(r"Vast · [A-Za-z0-9?]{2,4}", region):
                raise ValueError("Choose a valid Nebius region (e.g. eu-north1) or Vast Secure Cloud region (e.g. 'Vast · US').")
        if not self.manager.is_file():
            raise ValueError("Instance Manager is unavailable.")
        flags = ["nebius", "--live",
                 *(["--vendor", vendor] if vendor != "all" else []),
                 *(["--tier", tier] if tier != "all" else []),
                 *(["--region", region] if region else []), "--json"]
        def done(code,raw):
            try:
                response = _decode(raw)
            except ValueError:
                return CommandResult("ToolsEnabled GPU Rentals live pricing unavailable. Refresh to try again.")
            if code or response.get("ok") is False:
                return _failure("GPU Rentals",response)
            if response.get("source") != "live" or response.get("simulated"):
                return CommandResult("ToolsEnabled GPU Rentals live pricing unavailable. Refresh to try again.")
            from datetime import datetime, timezone
            import math
            import time
            checked = str(response.get("fetched_at") or response.get("checked_at") or "").strip()
            try:
                stamp = datetime.fromisoformat(checked.replace("Z", "+00:00"))
                if stamp.tzinfo is None:
                    raise ValueError
                age = time.time() - stamp.timestamp()
            except ValueError:
                return CommandResult("ToolsEnabled GPU Rentals live pricing unavailable. Refresh to try again.")
            ttl = response.get("refresh_seconds", 30)
            max_age = ttl if type(ttl) in (int, float) and 0 < ttl <= 30 else 30
            if not (-2 <= age < max_age):
                return CommandResult("Last GPU Rentals reading expired. Run /rentals to check current prices.")
            gpus = [g for g in (response.get("gpus") or []) if isinstance(g, dict)]
            offers = []
            for g in gpus:
                g_prov = str(g.get("provider") or g.get("vendor") or ("vast" if g.get("platform") == "vast" else "nebius")).lower()
                if vendor != "all" and g_prov != vendor:
                    continue
                if g_prov == "vast" and (
                    type(g.get("hosting_type")) is not int
                    or g.get("hosting_type") != 1
                    or g.get("secure_cloud") is not True
                ):
                    continue
                g_tier = str(g.get("tier") or "on_demand").lower().replace("-", "_")
                if tier == "on-demand" and g_tier != "on_demand":
                    continue
                if tier == "preemptible" and g_tier != "preemptible":
                    continue
                label = _plain(str(g.get("name") or g.get("label") or g.get("platform") or ""))
                reg = _plain(str(g.get("region") or ""))
                vram = g.get("vram") if g.get("vram") is not None else g.get("vram_gb")
                avail = g.get("available")
                rate = g.get("total_usd_hr")
                if (not label or not reg or type(vram) is not int or vram <= 0
                        or type(avail) is not int or avail <= 0
                        or type(rate) not in (int, float) or not (0 < rate < math.inf)):
                    continue
                tps = g.get("tok_per_sec") if g.get("tok_per_sec") is not None else g.get("tps")
                has_tps = type(tps) in (int, float) and 0 < tps < math.inf
                eff_s = f"{tps / rate:.1f} tok/s/$" if has_tps else f"{vram / rate:.1f} GB/$"
                v_col = "Vast.ai" if g_prov == "vast" else "Nebius"
                reg_disp = reg[7:] if (g_prov == "vast" and reg.startswith("Vast · ")) else reg
                if g_tier == "preemptible":
                    disp = f"{label} [Spot]"
                    extras = []
                    sav = g.get("savings_pct")
                    if type(sav) is int and sav > 0:
                        extras.append(f"Save {sav}%")
                    if g.get("flat_spot") is True:
                        extras.append("flat rate")
                        extras.append("0.0% price-cap evict")
                    else:
                        avg = g.get("avg_30d_usd_hr")
                        if type(avg) in (int, float) and 0 < avg < math.inf:
                            extras.append(f"30d avg ${avg:.2f}/h")
                        ev = g.get("evict_30d_pct")
                        if type(ev) in (int, float) and 0 <= ev <= 100:
                            extras.append(f"30d evict {ev:.1f}%")
                    suffix = ("  (" + " · ".join(extras) + ")") if extras else ""
                    offers.append((disp, v_col, vram, reg_disp, avail, f"${rate:.2f}/h", eff_s, has_tps, suffix))
                else:
                    offers.append((label, v_col, vram, reg_disp, avail, f"${rate:.2f}/h", eff_s, has_tps, ""))
            if not offers:
                scope = f" in {region}" if region else ""
                mode_lbl = " preemptible (spot)" if tier == "preemptible" else (" on-demand" if tier == "on-demand" else "")
                v_lbl = " Vast.ai Secure Cloud" if vendor == "vast" else (" Nebius" if vendor == "nebius" else "")
                return CommandResult(f"No live{v_lbl}{mode_lbl} GPU capacity available{scope} ({stamp.astimezone(timezone.utc).strftime('%H:%M:%S')} UTC).")
            name_w = max(20, max(len(d) for d, *_ in offers))
            reg_w = max(10, max(len(r) for _, _, _, r, *_ in offers))
            rate_w = max(8, max(len(rs) for _, _, _, _, _, rs, *_ in offers))
            eff_w = max(9, max(len(es) for _, _, _, _, _, _, es, *_ in offers))
            eff_hdr = "EFF" if any(ht for *_, ht, _ in offers) else "VALUE"
            rows = [
                f"  {disp:<{name_w}} {v_col:<7}  {vram:>3} GB  {reg_disp:<{reg_w}} {avail:>2} avail  {rate_s:>{rate_w}}  {eff_s:>{eff_w}}{suffix}"
                for disp, v_col, vram, reg_disp, avail, rate_s, eff_s, _, suffix in offers
            ]
            mode_head = " · Spot" if tier == "preemptible" else (" · On-Demand" if tier == "on-demand" else "")
            v_head = "Vast.ai · Secure Cloud" if vendor == "vast" else ("Nebius" if vendor == "nebius" else "All Vendors · Nebius, Vast.ai Secure Cloud")
            head = f"ToolsEnabled GPU Rentals ({v_head}){mode_head} · {len(rows)} offer{'s' if len(rows)!=1 else ''} · ● Live · Checked {stamp.astimezone(timezone.utc).strftime('%H:%M:%S')} UTC"
            if response.get("partial"):
                head += " (partial)"
            col_hdr = f"  {'GPU':<{name_w}} {'VENDOR':<7}  {'VRAM':>6}  {'REGION':<{reg_w}} {'AVAIL':>8}  {'RATE':>{rate_w}}  {eff_hdr:>{eff_w}}"
            divider = "  " + "─" * max(64, len(col_hdr) - 2)
            tail = "Switch views: /rentals vast · /rentals nebius · /nebius spot · Rent: instance-manager rentals"
            return CommandResult("\n".join([head, col_hdr, divider, *rows, tail]))
        return self.runner([str(self.manager), *flags], done, env=self._context(c), timeout=45)

    def _pricing(self,c,arg,busy):
        stripped = arg.strip()
        low_s = stripped.lower()
        if low_s in ("nebius", "rentals", "vast") or low_s.startswith(("nebius ", "rentals ", "vast ")):
            head_tok, _, rest_tok = stripped.partition(" ")
            if head_tok.lower() == "vast":
                return self._vast(c, rest_tok.strip(), busy)
            return self._nebius(c, rest_tok.strip(), busy)
        if low_s not in ("","refresh","--refresh","-r"):
            raise ValueError("Use /pricing, /pricing rentals, /pricing nebius, or /pricing vast to refresh live prices.")
        def shown(data):
            # Use exactly the same freshness and assignment rules as Instance Manager.
            from tesolo_lens_ui import _design
            reading=_design["colab_reading"](data)
            total=reading["account_rate"]
            if total is None:
                return CommandResult(_design["rate_note"](reading))
            count=reading["assignments"]
            shared_s = f" ({'+'.join(reading['active_targets'])})" if count > 1 and reading.get("active_targets") else ""
            rows=[f"Colab account · {total:g} CU/h across {count} runtime{'s' if count!=1 else ''}{shared_s}",
                  f"● Live · Checked {reading['checked']} UTC"]
            if reading["balance"] is not None:
                rw_lbl, _ = _design["format_runway"](reading["balance"], total) if total > 0 else ("", "")
                rem_s = f" · {rw_lbl}" if rw_lbl else ""
                rows.append(f"Balance · {reading['balance']:g} CU{rem_s}")
            others = reading.get("other_burning") or ()
            for ob in others:
                ob_g = f" ({'+'.join(ob['active_targets'])})" if ob.get("active_targets") else ""
                rows.append(f"Other Colab account active · {ob['rate_cu_hr']:g} CU/h across {ob['assignments']} runtime{'s' if ob['assignments']!=1 else ''}{ob_g}")
            if others:
                combined = float(total) + sum(float(ob.get("rate_cu_hr") or 0) for ob in others)
                if combined > 0:
                    rows.append(f"Total live burn · {combined:g} CU/h across {1 + len(others)} active accounts")
            if count!=1:
                rows.append(_design["rate_note"](reading))
            return CommandResult("\n".join(rows))
        return self._call(c,"manager","pricing",["--refresh"],shown,timeout=35)

    def _instances(self,c,arg,busy):
        parts=arg.split(None,1)
        op=parts[0].lower() if parts else "status"
        tail=parts[1] if len(parts)>1 else ""
        hint="To start a new GPU, run instance-manager in a terminal."
        if op in ("list","status") and not tail:
            def shown(data):
                return CommandResult(_join_summary(data).message+"\n"+hint)
            return self._call(c,"manager","join-status",[],shown,timeout=20)
        if op=="pricing":
            return self._pricing(c,tail,busy)
        if op in ("nebius", "rentals"):
            return self._nebius(c,tail,busy)
        if op == "vast":
            return self._vast(c,tail,busy)
        if op=="join" and tail:
            return self._join(c,tail,busy)
        raise ValueError("Use /run-instance status, pricing, rentals, nebius, vast, or join <desktop|1..8|tegpu-id>. "+hint)

    def _account(self,c,arg,busy):
        words = shlex.split(arg)
        if not words or words==["status"]:
            return self._call(c,"manager","account-status",[],_account_summary)
        _require_idle(busy)
        if words[0].lower()=="free":
            if len(words) not in (2,3):
                raise ValueError("Use /colab-account free PROFILE [SESSION].")
            profile = _token(words[1].lower(),"profile")
            args = ["--account",profile]
            if len(words)==3:
                if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._:@/-]*",words[2]):
                    raise ValueError("Choose a session listed by /colab-account status.")
                args += ["--session",words[2]]
            return self._call(c,"manager","account-free",args,
                              lambda _:CommandResult(f"Slot released on {profile}."),timeout=90)
        if len(words)==1:
            key = _token(words[0].lower(),"profile")
            return self._call(c,"manager","account-use",["--account",key],
                              lambda _:CommandResult(f"Colab selection · {key} for the next session."))
        raise ValueError("Use /colab-account status, PROFILE, auto or free PROFILE [SESSION].")

    def _join(self,c,arg,busy):
        words = [x.lower() for x in shlex.split(arg)]
        if words in (["list"],["status"]):
            return self._call(c,"manager","join-status",[],_join_summary,timeout=20)
        _require_idle(busy)
        if words[:1]==["--slot"]:
            if len(words)<2:
                raise ValueError("Choose a slot.")
            words=words[1:]
        replace = words[-1:]==["--replace"]
        if replace:
            words=words[:-1]
        if len(words) == 1 and re.fullmatch(r"tegpu-[a-f0-9]{24}", words[0]) and not replace:
            if not self.manager.is_file():
                raise ValueError("Instance Manager is unavailable.")
            def returned_rental(code, raw):
                return CommandResult("Returned to this chat." if not code else "Instance Manager could not finish joining the rental.")
            return self.runner([str(self.manager), "join", words[0]], returned_rental,
                               env=self._context(c), interactive=True)
        if len(words)>1 or (words and words[0] not in (*_COLAB_SLOT_STRS,"0","desktop","auto")) or (replace and not words):
            raise ValueError("Use /join-instance [1..8|desktop|auto|tegpu-<id>] [--replace].")
        if not self.manager.is_file():
            raise ValueError("Instance Manager is unavailable.")
        # A child chat gets its own lease and release lifecycle. This chat retains its binding.
        def returned(code,raw):
            return CommandResult("Returned to this chat." if not code else "Instance Manager could not finish joining.")
        return self.runner([str(self.manager),"join",*words,*(["--replace"] if replace else [])],returned,
                           env=self._context(c),interactive=True)

    @staticmethod
    def remote_service(root,closed,*,enabled=None):
        import tesolo_fra_access
        return tesolo_fra_access.service(root,closed,enabled_flag=enabled)

    def _fra(self,c,arg,busy):
        mode=arg.strip().casefold() or "status"
        if mode not in ("status","list","on","off","toggle","enable","disable","0","1"):
            raise ValueError("Use /fra status, /fra on or /fra off.")
        update=mode not in ("status","list")
        if update:_require_idle(busy)
        cur_fra=bool(c.state.get("fra",False))
        next_fra=((not cur_fra) if mode=="toggle" else (mode in ("on","enable","1"))) if update else cur_fra
        import tesolo_fra_access
        def reply(code,text):
            if code:return CommandResult("Could not change FRA access. Use /fra status.")
            hint="" if c.tools_enabled else "\n/tools on connects tools in this chat."
            return CommandResult(text.strip()+hint,dict(fra_changed=True,fra=next_fra) if update else {})
        env={**os.environ,"TESOLO_FRA_SESSION":"1" if cur_fra else "0"}
        return self.runner([sys.executable,"-EsB",tesolo_fra_access.__file__,mode],reply,env=env,timeout=25)

    def _colab_bridge(self,c,arg,busy):
        modes = {"":"status","toggle":"toggle","on":"on","1":"on","true":"on","enable":"on",
                 "off":"off","0":"off","false":"off","disable":"off","status":"status"}
        mode = modes.get(arg.lower())
        if not mode:
            raise ValueError("Use /colab-bridge on, off or status.")
        if mode!="status":
            _require_idle(busy)
        flags = ["--fra-mode",mode]
        if c.window and c.window.slot in _COLAB_SLOTS:
            flags.extend(["--slot",str(c.window.slot)])
        return self._call(c,"vm","fra",flags,_bridge)

    def _vm(self,c,arg,busy):
        words = shlex.split(arg)
        sub = words[0].lower() if words else "list"
        rest = words[1:]
        flags = ["--host-cwd",str(c.workspace or Path.cwd())]
        if c.window:
            flags.extend(["--window-token",c.window.token])
        if c.local and c.port in _PORTS:
            flags.extend(["--base-url",f"http://127.0.0.1:{c.port}/v1"])
        current = c.state.get("vm_id")
        if current:
            flags.extend(["--current-vm",_token(current,"project ID")])
        if sub in ("list","status") and not rest:
            return self._call(c,"vm",sub,flags,_vm_status)
        _require_idle(busy)
        slot = _PORTS.get(c.port) if c.local else None
        selected = slot if slot in _COLAB_SLOTS else None
        previous = c.state.get("vm_slot")
        if previous and int(previous) not in _COLAB_SLOTS:
            raise ValueError("Invalid saved project slot.")
        if selected and previous and int(previous)!=selected:
            raise ValueError("Review /vmproject list in the current instance before switching projects.")
        if not selected and previous and sub not in ("refresh","populate-mirror","create"):
            raise ValueError("This chat has left its Colab slot. Rejoin that instance before changing its project.")
        if selected:
            flags.extend(["--slot",str(selected)])
        if sub in ("refresh","populate-mirror") and not rest:
            return self._call(c,"vm","populate-mirror",flags,
                              lambda _:CommandResult("Private project mirror refreshed."),timeout=240)
        if sub=="create" and len(rest)<=2:
            if rest:
                source = Path(rest[0]).expanduser()
                if len(rest)==2 or not source.is_dir():
                    flags += ["--vm-id",_token(rest.pop(0),"project ID")]
                if rest:
                    path = Path(rest[0]).expanduser().resolve(strict=True)
                    if not path.is_dir():
                        raise ValueError("Use a project folder.")
                    flags += ["--path",str(path)]
            def created(data):
                return CommandResult(f"Registered project {_word(data['vm']['id'])} in the private mirror.")
            return self._call(c,"vm","create",flags,created,timeout=120)
        if sub in ("sync","save-env") and not rest:
            if not selected:
                if sub=="save-env":
                    raise ValueError("Join the Colab slot whose environment you want to save.")
                if not current:
                    raise ValueError("Choose a project first or use /vmproject refresh for all projects.")
                return self._call(c,"vm","populate-mirror",[*flags,"--vm-id",current],
                                  lambda _:CommandResult("Selected project synced to the private mirror."),timeout=240)
            def saved(data):
                if data.get("skipped"):
                    return CommandResult("No changes to sync.")
                return CommandResult("Remote environment saved." if sub=="save-env" else "Project changes synced.")
            return self._call(c,"vm",sub,flags,saved,timeout=420)
        if sub in ("off","exit","detach") and not rest:
            if not current:
                return CommandResult("This chat has no remote project.")
            if not selected or c.state.get("vm_staged"):
                return CommandResult("Removed this chat’s staged project.",dict(vm_id=None,vm_slot=None,vm_staged=False))
            return self._call(c,"vm","detach",flags,_vm_result,timeout=180)
        if sub not in ("use","attach","list","status","sync","save-env","create","off","exit","detach","refresh","populate-mirror"):
            rest=words
        elif sub not in ("use","attach"):
            raise ValueError("Use /vmproject list, use ID, create, sync, refresh, save-env or off.")
        if len(rest)==3 and rest[1]=="--slot" and rest[2] in _COLAB_SLOT_STRS:
            if selected and str(selected)!=rest[2]:
                raise ValueError("The requested slot belongs to a different instance.")
            if not selected:
                flags += ["--slot",rest[2]]
                selected = int(rest[2])
            rest=rest[:1]
        if len(rest)!=1:
            raise ValueError("Use /vmproject use ID [--slot 1..8].")
        name = _token(rest[0],"project ID")
        if not selected:
            # The remote helper otherwise picks any live GPU. Keep unbound
            # choices in this chat until the user selects a specific instance.
            def stage(data):
                if not any(isinstance(v,dict) and v.get("id")==name for v in data.get("vms") or []):
                    raise ValueError("Choose a project from /vmproject list.")
                return CommandResult(f"Staged {name} in this chat. Use /vmproject use {name} --slot <1..8> to load it.",
                                     dict(vm_id=name,vm_slot=None,vm_staged=True))
            return self._call(c,"vm","list",flags,stage)
        flags.extend(["--vm-id",name])
        return self._call(c,"vm","attach",flags,_vm_result,timeout=300)

    def _shell(self,c,arg,busy):
        words = arg.split()
        sub = words[0].lower() if words else "status"
        current = c.state.get("sandbox")
        target = "ts-"+hashlib.sha256(c.sid.encode()).hexdigest()[:16]
        if current and current!=target:
            raise ValueError("The saved sandbox does not belong to this conversation.")
        flags = ["--current-sandbox",current or "","--sandbox",target,
                 "--host-cwd",str(c.workspace or Path.cwd())]
        if sub=="status" and len(words)<=1:
            def status(data):
                gateway = "connected" if (data.get("gateway") or {}).get("connected") else "offline"
                return CommandResult(f"OpenShell · {current or 'inactive'} · {gateway}")
            return self._call(c,"shell","status",flags,status)
        _require_idle(busy)
        if sub=="on" and len(words)==1:
            def started(data):
                if data.get("sandbox")!=target or data.get("phase")!="Ready":
                    raise ValueError("OpenShell did not confirm this sandbox.")
                return CommandResult(f"OpenShell · {target} ready. Use /open-shell run COMMAND. Workspace tools stay local.",
                                     {"sandbox":target})
            return self._call(c,"shell","ensure",flags,started,timeout=250)
        if sub in ("off","exit") and words[1:] in ([],["--yes"],["--delete"],["--delete","--yes"],["--yes","--delete"]):
            if not current:
                return CommandResult("No active sandbox in this conversation.")
            flags.extend(["--no-gui","--yes"])
            delete = "--delete" in words
            if delete:
                flags.append("--delete")
            def left(data):
                if delete and not data.get("deleted"):
                    raise ValueError("Sandbox deletion was not confirmed.")
                return CommandResult("Sandbox deleted." if delete else "Left the sandbox.",{"sandbox":None})
            return self._call(c,"shell","off",flags,left,timeout=160)
        if sub in ("run","exec") and len(words)>1:
            if not current:
                raise ValueError("Use /open-shell on to prepare this chat’s sandbox first.")
            flags += ["--cmd",arg.split(None,1)[1]]
            def finished(data):
                return CommandResult(_plain(data.get("stdout") or data.get("stderr") or "Command completed."))
            return self._call(c,"shell","exec",flags,finished,timeout=180)
        raise ValueError("Use /open-shell on, status, run COMMAND or off.")

    def _fleet(self,c,arg,busy):
        parts = shlex.split(arg)
        op = parts[0].lower() if parts else "status"
        selected=_fleet_selected(c)
        capacity=_fleet_capacity(c)
        custom=re.fullmatch(r"([0-9]+)f",op)
        reset=op in ("auto","default","preset")
        if custom:
            count=custom[1].lstrip("0")
            if not count or len(count)>16 or int(count)>2**53-1:
                raise ValueError("Use a positive worker count such as /size 4f.")
            capacity=int(count)
            op="on"
        elif reset:
            capacity=None
            op="on" if selected else "status"
        if op not in ("on","off","list","status","stop","v4","v6") or (op=="stop" and len(parts)>2) or (op not in ("stop",) and len(parts)>1):
            raise ValueError("Use /fleet on, off, status, list, stop [ID], v4, v6, a count such as 4f, or preset.")
        if op in ("on","off","v4","v6") or reset:
            _require_idle(busy)
        cur_engine = _fleet_engine(c)

        def _start_v6(cap=capacity):
            v6_ctx = type(c)(c.sid, workspace=c.workspace, window=c.window,
                             state={**c.state, "fleet_engine": "v6"},
                             private=True, local=c.local, simulation=c.simulation,
                             services=c.services, port=c.port, tools_enabled=c.tools_enabled)
            def started(data):
                if data.get("ok") is False:
                    raise ValueError("Fleet V6 could not start the hub for this chat.")
                changes = dict(fleet=True, fleet_scope=_fleet_scope(v6_ctx), fleet_engine="v6")
                if cap is not None:
                    changes["fleet_size"] = cap
                return CommandResult("Fleet V6 · hub connected for this chat.", changes)
            def verify(data):
                return self._call(v6_ctx, "fleet6", "hub-status", [], started, timeout=30, worker_limit=cap)
            def setup_done(data):
                return self._call(v6_ctx, "fleet6", "hub-start", [], verify, timeout=90, worker_limit=cap)
            state_root = _fleet_state_root(v6_ctx)
            if (state_root/"host-mode.json").is_file():
                if (_v6_needs_rebind(state_root, self._program("fleet6")[0])
                        and not _v6_hub_alive(state_root, _fleet_tree_key(v6_ctx))[0]):
                    return self._call(v6_ctx, "fleet6", "rebind", [], setup_done, timeout=30, worker_limit=cap)
                return self._call(v6_ctx, "fleet6", "hub-start", [], verify, timeout=90, worker_limit=cap)
            _clear_aborted_v6_stub(state_root)
            return self._call(v6_ctx, "fleet6", "setup", [], setup_done, timeout=90, worker_limit=cap)

        if op == "v6":
            if selected and cur_engine == "v4":
                return self._call(c, "fleet", "stop", ["--all"], lambda _data: _start_v6(capacity))
            return _start_v6(capacity)

        if op == "v4":
            v4_ctx = type(c)(c.sid, workspace=c.workspace, window=c.window,
                             state={**c.state, "fleet_engine": "v4"},
                             private=True, local=c.local, simulation=c.simulation,
                             services=c.services, port=c.port, tools_enabled=c.tools_enabled)
            def activate_v4(_data=None):
                endpoint = _endpoint(v4_ctx)
                def v4_ready(data):
                    count = int(data.get("active_workers") or 0)
                    effective = data.get("max_concurrent")
                    detail = f"Fleet V4 · on · {count} active"
                    if type(effective) is int:
                        detail += f" · {effective} concurrent"
                    return CommandResult(detail, dict(fleet=True, fleet_scope=_fleet_scope(v4_ctx),
                                                      fleet_engine="v4", fleet_size=capacity))
                return self._call(v4_ctx, "fleet", "status", ["--endpoint", endpoint], v4_ready, worker_limit=capacity)
            if selected and cur_engine == "v6":
                return self._call(c, "fleet6", "hub-stop", [], activate_v4, timeout=90)
            return activate_v4()

        if op == "off":
            if cur_engine == "v6":
                def stopped6(data):
                    return CommandResult("Fleet V6 · hub stopped for this chat.",
                                         dict(fleet=False, fleet_scope=None, fleet_size=None))
                return self._call(c, "fleet6", "hub-stop", [], stopped6, timeout=90)
            flags = ["--all"]
        elif op == "stop" and len(parts) > 1:
            if cur_engine == "v6":
                raise ValueError("Fleet V6 manages a hub tree, not individual V4 workers. Use /fleet off to stop the V6 hub.")
            flags = ["--id", _token(parts[1], "worker ID")]
        elif op == "stop":
            raise ValueError("Use /fleet stop ID to stop one worker, or /fleet off to stop all and disable Fleet.")
        if op in ("off", "stop"):
            def stopped(data):
                count = len(data.get("stopped_workers") or [])
                prefix = "Fleet disabled. " if op == "off" else ""
                return CommandResult(prefix + f"Stopped {count} worker(s).",
                                     dict(fleet=False, fleet_scope=None, fleet_size=None) if op == "off" else {})
            return self._call(c, "fleet", "stop", flags, stopped)
        if op == "list":
            if cur_engine == "v6":
                def v6listing(data):
                    tasks = data.get("tasks") or {}
                    rows = []
                    for key, item in (tasks.items() if isinstance(tasks, dict) else enumerate(tasks)):
                        if isinstance(item, dict):
                            rows.append(" · ".join(_word(item.get(k) or "?") for k in ("id", "status", "title")))
                    return CommandResult("\n".join(rows) or "No tasks in this chat’s V6 tree.")
                return self._call(c, "fleet6", "control-read", [], v6listing, timeout=90)
            def listing(data):
                rows = []
                for item in data.get("workers") or []:
                    if isinstance(item, dict):
                        rows.append(" · ".join(_word(item.get(k) or "?") for k in ("node_id", "name", "state")))
                return CommandResult("\n".join(rows) or "No workers in this chat.")
            return self._call(c, "fleet", "list", [], listing)
        if cur_engine == "v6":
            if op == "on":
                return _start_v6(capacity)
            def v6status(data):
                hub_alive, hub_pid = _v6_hub_alive(_fleet_state_root(c), _fleet_tree_key(c))
                hub_text = f"hub running (PID {hub_pid})" if hub_alive else "hub stopped"
                rows = [f"Fleet · V6 · {_word(data.get('name') or 'fleetV6')} {_word(data.get('version') or '?')}"]
                if data.get("generation") is not None:
                    rows[0] += f" · generation {_word(data.get('generation'))}"
                rows.append(f"Workers {'enabled' if data.get('workers') is True else 'configured'} · {hub_text}")
                if capacity is not None:
                    rows.append(f"Concurrency · {capacity}f")
                if data.get("workspace"):
                    rows.append(f"Workspace · {_word(data.get('workspace'))}")
                rows.append("Use /fleet v4 or /fleet off to switch.")
                return CommandResult("\n".join(rows))
            return self._call(c, "fleet6", "status", [], v6status, timeout=30)
        endpoint = _endpoint(c)
        def status(data):
            enabled = op == "on" or selected
            mode = "on" if enabled else "off"
            count = int(data.get("active_workers") or 0)
            effective = data.get("max_concurrent")
            if capacity is not None and (type(effective) is not int or effective != capacity):
                return CommandResult(f"Local Fleet could not confirm {capacity} concurrent workers. This chat’s setting is unchanged.")
            detail = f"Fleet · {mode} · {count} active"
            if type(effective) is int:
                detail += f" · {effective} concurrent" + (" for this chat" if capacity else " from preset")
            if enabled and not c.tools_enabled:
                detail += "\nUse /tools on to make worker tools available."
            if data.get("active_endpoint_healthy") is False and not _fleet_still_routable(data, count):
                detail += "\nThe selected local endpoint is offline."
            if effective == 0:
                detail += "\nUse /size 4f for four workers or change the GPU settings in /preset."
            changes = dict(fleet=True, fleet_scope=_fleet_scope(c), fleet_size=capacity) if op == "on" else {}
            return CommandResult(detail, changes)
        return self._call(c, "fleet", "status", ["--endpoint", endpoint], status, worker_limit=capacity)

    def stop_v6_hub_sync(self, c):
        """Best-effort synchronous shutdown of this chat's V6 hub on session exit."""
        if _fleet_engine(c) != "v6":
            return
        root = _fleet_state_root(c)
        if not root.is_dir():
            return
        try:
            cmd = [*self._program("fleet6"), *_fleet_v6_argv(c, "hub-stop")]
            env = {k: v for k, v in os.environ.items()
                   if k not in ("TOOLSENABLED_COMPUTERS_CONFIG", "TOOLSENABLED_CONTRACT_ROUTING_CONFIG")}
            subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, env=env, timeout=10)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass

    def fleet_tools(self,commands):
        return fleet_tools(commands)

    def fleet_call(self,commands,name,args):
        return fleet_call(commands,name,args)

    def fleet_status(self,c):
        """Cheap read-only Fleet snapshot for the header badge. Returns "" when unavailable."""
        if not c.local or c.services is None:
            return ""
        selected = _fleet_selected(c)
        engine = _fleet_engine(c)
        try:
            if not selected:
                return "fleet · off"
            if engine == "v6":
                root = _fleet_state_root(c)
                if not (root/"workers").is_dir():
                    return "fleet v6 · off"
                cmd = [*self._program("fleet6"), "call",
                       "--state-root", str(root), "--actor", _V6_ACTOR,
                       "--tree-key", _fleet_tree_key(c), "--timeout", "5",
                       "fleet.work", '{"action":"read"}']
                env = {k: v for k, v in os.environ.items()
                       if k not in ("TOOLSENABLED_COMPUTERS_CONFIG", "TOOLSENABLED_CONTRACT_ROUTING_CONFIG")}
                done = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=8)
                if done.returncode != 0:
                    return "fleet · ?"
                data = json.loads(done.stdout)
                summary = data.get("queueSummary") or {}
                slots = summary.get("slots") or {}
                active = slots.get("active")
                ceiling = slots.get("widthCeiling")
                badge = "fleet v6 · on"
                if type(active) is int and type(ceiling) is int:
                    badge = f"fleet v6 · {active}/{ceiling}"
                elif type(active) is int:
                    badge = f"fleet v6 · {active} running"
                held = summary.get("heldItemsCount") or 0
                waiting = summary.get("waitingContractsCount") or 0
                if held:
                    badge += f" · {held} held"
                if waiting:
                    badge += f" · {waiting} waiting"
                asks = summary.get("openAskCount") or 0
                if asks:
                    badge += f" · {asks} ask{'s' if asks > 1 else ''} open"
                return badge
            if not selected:
                return "fleet · off"
            env = self._context(c, worker_limit=_fleet_capacity(c))
            cmd = [*self._program("fleet"), "status", "--tesolo-home", env["TESOLO_HOME"], "--json"]
            try:
                ep = _endpoint(c)
                if ep:
                    cmd[2:2] = ["--endpoint", ep]
            except ValueError:
                pass
            done = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=8)
            data = json.loads(done.stdout)
            active = int(data.get("active_workers") or 0)
            effective = data.get("max_concurrent")
            badge = f"fleet · {active}/{effective}" if type(effective) is int else f"fleet · {active} active"
            if data.get("active_endpoint_healthy") is False and not _fleet_still_routable(data, active):
                badge += " · endpoint offline"
            return badge
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return "fleet · ?"

    def fleet_connector(self,c):
        if not _enabled(c) or _fleet_engine(c)!="v6":return None
        return dict(command=self._program("fleet6")[0],
                    args=["serve","--attach","--state-root",str(_fleet_state_root(c)),
                          "--actor",_V6_ACTOR,"--tree-key",_fleet_tree_key(c),
                          "--tool-names","underscore","--result-view","lead"],
                    extension=True)

    def fleet_engine(self,c):
        return _fleet_engine(c)


def _endpoint(c):
    if not c.local:
        raise ValueError("Connect to a local instance before using Fleet.")
    if isinstance(c.port, DirectEndpoint):
        return c.port.base_url
    if c.port not in _PORTS:
        raise ValueError("Connect to a local instance before using Fleet.")
    return f"http://127.0.0.1:{c.port}/v1"


def _fleet_still_routable(data, active):
    """True when the badge must NOT say 'endpoint offline' even though the selected
    endpoint's own probe failed (e.g. probe timeout under load or alternate live slot)."""
    if active > 0:
        return True
    probes = data.get("endpoints")
    if isinstance(probes, dict):
        for probe in probes.values():
            if isinstance(probe, dict) and probe.get("healthy") is True:
                return True
    return False


def _fleet_scope(c):
    port_id = c.port.base_url if isinstance(c.port, DirectEndpoint) else c.port
    scope = [c.sid,port_id,str(c.workspace or Path.cwd()),str(getattr(c.window,"allocation",""))]
    return hashlib.sha256(json.dumps(scope).encode()).hexdigest()[:32]


def fleet_persist_root(state_root=None):
    """Durable per-chat fleet state, beside the chat archives."""
    if state_root is not None:
        return Path(state_root)/"fleet"
    base = Path(os.environ.get("XDG_STATE_HOME") or (Path.home()/".local"/"state"))/"tesolo"
    return base/"fleet"


def fleet_persist_path(sid, state_root=None):
    if not isinstance(sid,str) or not re.fullmatch(r"[0-9a-f]{24}",sid):
        raise ValueError("Invalid chat ID for fleet persistence.")
    return fleet_persist_root(state_root)/(sid+".fleet.json")


def save_fleet_state(sid, changes, state_root=None):
    """Merge fleet keys into the chat's durable record. Best-effort; never raises."""
    try:
        path=fleet_persist_path(sid, state_root=state_root)
        try:
            data=json.loads(path.read_text())
            if not isinstance(data,dict):data={}
        except (OSError,ValueError):
            data={}
        data.update({k:v for k,v in changes.items() if k.startswith("fleet")})
        path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent,delete=False,mode="w") as fp:
            json.dump(data,fp)
            os.replace(fp.name,path)
        os.chmod(path,0o600)
    except (OSError,ValueError):
        pass


def load_fleet_state(sid, state_root=None):
    """Read the chat's durable fleet record. Returns {} when absent or corrupt."""
    try:
        data=json.loads(fleet_persist_path(sid, state_root=state_root).read_text())
        if isinstance(data,dict):
            return {k:v for k,v in data.items() if k.startswith("fleet")}
    except (OSError,ValueError):
        pass
    return {}


def clear_fleet_state(sid, state_root=None):
    try:
        fleet_persist_path(sid, state_root=state_root).unlink(missing_ok=True)
    except (OSError,ValueError):
        pass


def _fleet_engine(c):
    """Per-chat engine selection. Only 'v6' is stored; anything else means default v4."""
    return "v6" if c.state.get("fleet_engine")=="v6" else "v4"


def _fleet_key(c):
    return "fleet6" if _fleet_engine(c)=="v6" else "fleet"


_V6_COMPUTER_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,62}")
_V6_PAIR_ID = re.compile(r"pair-[A-Za-z0-9._-]{1,64}")
_V6_PLATFORMS = {"linux": "linux", "windows": "win32", "macos": "darwin"}


def _v6_hub_alive(state_root, tree_key=None):
    candidates = []
    tree_root = state_root / "workers" / "openshell-tree"
    if tree_key:
        candidates.append(tree_root / tree_key / "hub.json")
    elif tree_root.is_dir():
        try:
            candidates.extend(sorted(tree_root.glob("*/hub.json")))
        except OSError:
            pass
    candidates.extend((state_root / "hub" / "hub.json", state_root / "hub.json"))
    for candidate in candidates:
        try:
            info = json.loads(candidate.read_text(encoding="utf-8"))
            pid = int(info.get("pid") or 0)
            if pid > 0:
                os.kill(pid, 0)
                return True, pid
        except (OSError, ValueError, TypeError):
            continue
    return False, 0


def _clear_aborted_v6_stub(state_root):
    try:
        if state_root.is_symlink() or not state_root.is_dir() or (state_root / "host-mode.json").is_file():
            return
        entries = list(state_root.iterdir())
        if any(
            entry.is_symlink() or not entry.is_file()
            or not (entry.name == "fleet-computers.json"
                    or (entry.name.startswith(".fleet-computers.") and entry.name.endswith(".tmp")))
            for entry in entries
        ):
            return
        for entry in entries:
            entry.unlink()
        state_root.rmdir()
    except OSError:
        pass


def _v6_needs_rebind(state_root, program):
    try:
        info = json.loads((state_root / "host-mode.json").read_text(encoding="utf-8"))
        saved = info.get("installRoot")
        if not isinstance(saved, str) or not saved:
            return False
        prog = Path(program)
        if prog.name == "tesolo-fleet-v6":
            runtime = Path.home() / ".local" / "share" / "tesolo" / "toolkits" / "current" / "fleet" / "runtime"
        elif prog.name == "fleetV6.js":
            runtime = prog.resolve().parent.parent
        else:
            return False
        if not runtime.is_dir():
            return False
        return Path(saved).resolve() != runtime.resolve()
    except (OSError, ValueError, TypeError):
        return False


def _sync_v6_computers_config(state_root):
    """Materialize FRA computers into a Fleet V6 v1 computers config file outside state_root."""
    try:
        import tesolo_fra
        cfg = tesolo_fra._configuration()
        comps = cfg.get("computers")
        if not comps:
            return None
        local_entry = next((e for e in comps if isinstance(e, dict) and e.get("local") is True), None)
        local_id = (local_entry.get("id") or local_entry.get("pairId") or "") if local_entry else ""
        if not isinstance(local_id, str) or not _V6_COMPUTER_ID.fullmatch(local_id):
            return None
        rows = []
        seen = set()
        for entry in comps:
            if not isinstance(entry, dict):
                continue
            cid = entry.get("id") or entry.get("pairId") or ""
            if not isinstance(cid, str) or not _V6_COMPUTER_ID.fullmatch(cid) or cid in seen:
                continue
            seen.add(cid)
            is_local = cid == local_id
            row = {
                "computerId": cid,
                "enrolled": True,
                "allowWorkers": is_local,
            }
            platform = _V6_PLATFORMS.get(entry.get("os", "linux"))
            if platform:
                row["platform"] = platform
            pair_id = entry.get("pairId")
            if isinstance(pair_id, str) and _V6_PAIR_ID.fullmatch(pair_id):
                row["connectedPairId"] = pair_id
            folder = entry.get("root")
            if isinstance(folder, str) and folder.strip():
                row["folder"] = folder.strip()
            rows.append(row)
        if local_id not in seen:
            return None
        resolved_root = state_root.resolve()
        parent = resolved_root.parent
        parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        dest = parent / f"{resolved_root.name}.computers.json"
        payload = json.dumps({
            "version": 1,
            "localComputerId": local_id,
            "fleetStateRoot": str(resolved_root),
            "computers": rows,
        }, indent=2) + "\n"
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(
                dir=parent, prefix=f".{resolved_root.name}.computers.", suffix=".tmp",
                delete=False, mode="w", encoding="utf-8",
            ) as fp:
                tmp_path = fp.name
                fp.write(payload)
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, dest)
            tmp_path = None
        finally:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
        return dest
    except Exception:
        return None


def _fleet_state_root(c):
    return (_V6_STATE_ROOT/("state-"+_fleet_scope(c))).resolve()


def _fleet_tree_key(c):
    return "tesolo-"+_fleet_scope(c)[:16]


def _fleet_v6_argv(c,action,extra=()):
    root = _fleet_state_root(c)
    tree = _fleet_tree_key(c)
    common = ["--state-root",str(root),"--actor",_V6_ACTOR,"--tree-key",tree]
    if action=="status":
        return ["status","--state-root",str(root),"--actor",_V6_ACTOR]
    if action=="rebind":
        return ["rebind","--state-root",str(root)]
    if action=="hub-status":
        return ["hub","status",*common]
    if action=="hub-start":
        return ["hub","start",*common]
    if action=="hub-stop":
        return ["hub","stop",*common]
    if action=="setup":
        ws = str(Path(c.workspace or Path.cwd()).resolve())
        return ["setup","--workspace",ws,"--state-root",str(root),"--actor",_V6_ACTOR]
    if action=="control-read":
        return ["call","--admin",*common,"fleet.control",'{"action":"read"}']
    raise ValueError("Fleet V6 cannot do that here yet.")


def _fleet_selected(c):
    return c.state.get("fleet") is True and c.state.get("fleet_scope")==_fleet_scope(c)


def _fleet_capacity(c):
    value=c.state.get("fleet_size") if _fleet_selected(c) else None
    return value if type(value) is int and 0<value<=2**53-1 else None


def _enabled(c):
    valid_port = isinstance(c.port, DirectEndpoint) or c.port in _PORTS
    return (not c.simulation and c.local and valid_port and c.services is not None
            and c.tools_enabled and _fleet_selected(c))


_STRING = {"type":"string","minLength":1}
_BOOLEAN = {"type":"boolean"}
_DELAY = {"type":"integer","minimum":0,"maximum":600}
_WAIT = {"type":"integer","minimum":1,"maximum":600}
_ROLES = ["WORKER","IMPLEMENTER","INVESTIGATOR","TESTER","VERIFIER","PLANNER","REVIEWER"]
_EFFORT = {"type":"string","enum":["low","medium","high","xhigh"]}
_DEPTH = {"type":"integer","minimum":1,"maximum":16}
_TURN = {"wait_seconds":_DELAY,"effort":_EFFORT,"depth":_DEPTH}
_TOOLS = {
    "status":("Check this session’s local worker capacity, activity and outstanding questions.",{},()),
    "spawn":("Start a local worker in the selected workspace on the current instance.",
             dict(task=_STRING,name=_STRING,role={"type":"string","enum":_ROLES},**_TURN),("task",)),
    "send":("Send a follow-up to a worker in this session.",dict(id=_STRING,message=_STRING,**_TURN),("id","message")),
    "wait":("Wait for a worker report, completion or question.",dict(id=_STRING,timeout_seconds=_WAIT),()),
    "read":("Read the current worker report, status and outstanding questions.",
            dict(id=_STRING,full=_BOOLEAN,transcript=_BOOLEAN),()),
    "answer":("Answer a worker question and optionally resume its work.",
              dict(ask_id=_STRING,answer=_STRING,resume=_BOOLEAN,wait_seconds=_DELAY),("ask_id","answer")),
    "list":("List the workers and their statuses in this chat.",dict(status=_STRING),()),
    "stop":("Stop a worker by ID, or all workers belonging to this chat when all is true.",
            dict(id=_STRING,all=_BOOLEAN),()),
}


def fleet_tools(commands):
    if not _enabled(commands) or _fleet_engine(commands)=="v6":
        return []
    schemas = []
    for op,(desc,properties,required) in _TOOLS.items():
        read = op in ("status","list","wait","read")
        schemas.append(dict(name="qwen_fleet_"+op,description=desc,
                            inputSchema=dict(type="object",properties=properties,required=list(required),
                                             additionalProperties=False),
                            annotations=dict(readOnlyHint=read,destructiveHint=op=="stop",
                                             idempotentHint=read,openWorldHint=not read)))
    # A caller changing a displayed schema must not alter the validator's contract.
    return json.loads(json.dumps(schemas))


def _fleet_args(c,name,args):
    if not isinstance(name,str) or not name.startswith("qwen_fleet_") or not isinstance(args,dict):
        raise ValueError("Invalid worker request.")
    op = name.removeprefix("qwen_fleet_")
    if op not in _TOOLS:
        raise ValueError("Unknown worker action.")
    _,columns,required = _TOOLS[op]
    if set(args)-columns.keys() or set(required)-args.keys():
        raise ValueError("Worker arguments do not match this tool.")
    if op=="stop" and bool(args.get("id")) == bool(args.get("all")):
        raise ValueError("Specify either a worker ID or all=true.")
    flags = []
    for key,value in args.items():
        spec = columns[key]
        kind = spec["type"]
        flag = "--" + ("timeout" if key=="timeout_seconds" else key.replace("_","-"))
        if kind=="boolean":
            if type(value) is not bool:
                raise ValueError("Expected a boolean worker option.")
            if key=="resume":
                if not value:
                    flags.append("--no-resume")
            elif value:
                flags.append(flag)
            continue
        if kind=="integer":
            if type(value) is not int or not spec["minimum"]<=value<=spec["maximum"]:
                raise ValueError("Invalid numeric worker setting.")
        elif (not isinstance(value,str) or not value.strip() or "\0" in value
              or ("enum" in spec and value not in spec["enum"])):
            raise ValueError("Invalid worker option.")
        flags.extend([flag,str(value)])
    if op in ("status","spawn"):
        flags += ["--endpoint",_endpoint(c)]
    if op=="spawn":
        flags += ["--cwd",str(c.workspace or Path.cwd())]
    timeout = int(args.get("timeout_seconds",120) if op=="wait" else args.get("wait_seconds",0)) + 60
    return [op,*flags],timeout


def _reports(value):
    if isinstance(value,list):
        return [_reports(v) for v in value]
    if isinstance(value,dict):
        return {k:_reports(v) for k,v in value.items() if k not in (
                "tesolo_home","state_dir","sqlite_file","cwd","endpoint","active_endpoint","endpoints",
                "active_target","pid","running_worker_pids","openshell_sandbox","reasoning","reasoning_content",
                "auth","headers","environment","env","token","key","secret","credentials","api_key","apiKey")}
    return value


def fleet_call(commands,name,args):
    """Run a validated local worker action only through an enabled and approved tool dispatch."""
    if not _enabled(commands):
        raise ValueError("Fleet tools are disabled in this chat.")
    if _fleet_engine(commands)=="v6":
        # V6 is hub/contract-based; the V4 worker-tool surface does not exist there yet.
        raise ValueError("Fleet V6 does not expose these worker tools yet. Use /fleet v4 for worker tools.")
    argv,timeout = _fleet_args(commands,name,args)
    services = commands.services
    env = services._context(commands,worker_limit=_fleet_capacity(commands))
    try:
        result = services.execute([*services._program("fleet"),*argv,"--tesolo-home",env["TESOLO_HOME"],"--json"],
                                  capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=timeout,env=env)
        data = _decode(result.stdout)
    except (OSError,ValueError,subprocess.SubprocessError,RecursionError):
        raise ValueError("Fleet could not confirm this action. Check /fleet status before retrying.") from None
    if result.returncode or data.get("ok") is False:
        return _failure("Fleet",data).message
    if commands.window:
        commands.window.record()
    return json.dumps(_reports(data),ensure_ascii=False)

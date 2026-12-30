"""Native command dispatch for one active TESolo chat. No background scheduling."""
from __future__ import annotations

from pathlib import Path
import hashlib
import re
import sys

from tesolo_actions import Actions, COMMANDS as ACTIONS, HELP as ACTION_HELP
from tesolo_commands import Commands, CommandJob, available_commands, available_help, service_menu
from tesolo_context import MAX_ONBOARDING_BYTES, MAX_ONBOARDING_TOKENS, _utf8_clip, dedup_and_budget_sections
from tesolo_cycles import Cycles, CYCLE_COMMANDS, CYCLE_HELP

CHANGES=("status","pause","resume","stop","edit ","restart","help")
ALIASES={"/amend","/agentsmd","/proj","/sheduler","/hillcimb"}
OPTIONS={
    "/rewind":("undo",),"/attach":("clear",),
    "/workspace":("list","back"),"/resume":("list","page "),"/files":("..","page "),
    "/agents.md":("view","status","edit"),"/project":("list","off"),
    "/system-prompt":("view","edit","path"),
    "/depth":("auto","preset","1","2","4","8","16"),
    "/scheduler":(*CHANGES,"wake"),"/loop":(*CHANGES,"wake","--cron "),
    "/goal":(*CHANGES,"wake"),"/hillclimb":(*CHANGES,"wake"),
    "/monitor":(*CHANGES,"wake"),
    "/event-owner":(*CHANGES,"wake","fire "),
    "/task-owner":(*CHANGES,"wake","fire "),
    "/event-planner":(*CHANGES,"wake","fire "),
}

class Controls:
    def __init__(self,home,**options):
        self.options=options
        self.actions=Actions(home)
        self.state={}
        self.tool_epoch=object()
        self.job=None
        self.label=""
        self.active=None
        self.cycles=None
        self.bound=None
        self.carry=False
        self.local=options.get("local",False)
        private=options.get("private",False)
        names=available_commands(private,self.local)
        hidden,self.descriptions,extra_options=service_menu(private,self.local)
        items=tuple(dict.fromkeys((*CYCLE_COMMANDS,*names,*ACTIONS)))
        self.choices=tuple(c for c in items if c not in ALIASES and c not in hidden)+tuple(
            name+" "+s for name,choices in {**OPTIONS,**extra_options}.items()
            if name in items or name+" " in items for s in choices)
        self.choices+=("/help all","/help goal","/help loop","/help scheduler","/help hillclimb","/help monitor")
        self.help=(*CYCLE_HELP,*ACTION_HELP,*available_help(private,self.local))

    @property
    def interactive(self):
        return self.job is not None and self.job.interactive

    def commands(self,app):
        return Commands(app.book.id,workspace=app.tool_root,state=self.state,port=app.port,
                        tools_enabled=app.tool_mode!="off",**self.options)

    def scope(self,app):
        model=app.agent.model if app.provider else app.model
        return (app.book.id,str(app.tool_root),app.provider,model,str(app.port),
                str(getattr(self.options.get("window"),"allocation","")))

    def sync_discovered_model(self,app):
        # Update bound scope in-place when /health discovers the model of the same live server.
        if not self.bound or not self.cycles:
            return
        key=self.scope(app)
        if self.bound==key:
            return
        if (self.bound[0],self.bound[1],self.bound[2],self.bound[4],self.bound[5])==(key[0],key[1],key[2],key[4],key[5]):
            self.bound=key
            if getattr(self,"_bound_ref",None) is not None:
                self._bound_ref[0]=key
            self.cycles.rebind_scope(key)

    def bind(self,app):
        key=self.scope(app)
        # Goals and loops go on when only the model of this chat was changed.
        carry,self.carry=self.carry,False
        if self.bound==key:return
        # Discovering the model name on an already-bound server must never pause/wipe cycles or _clock.
        if (not carry and self.bound and self.cycles
                and (self.bound[0],self.bound[1],self.bound[2],self.bound[4],self.bound[5])==(key[0],key[1],key[2],key[4],key[5])
                and self.bound[3] in ("", "Unknown model", "local", "CLI default")):
            self.bound=key
            if getattr(self,"_bound_ref",None) is not None:
                self._bound_ref[0]=key
            self.cycles.rebind_scope(key)
            return
        kept=None
        if self.cycles:
            if carry:kept=self.cycles.snapshot()
            self.cycles.pause("This chat went on with another model." if carry else
                              "Conversation, workspace or model changed.")
        self.active=None
        self.bound=key
        scope_ref=[key]
        self._bound_ref=scope_ref
        def record_goal(request_id,objective):
            if self.scope(app)!=scope_ref[0]:return False
            return self.actions.record_goal(app,request_id,objective)
        self.cycles=Cycles(app.book.root,app.book.id,key,record_goal=record_goal)
        if kept:self.cycles.adopt(kept)

    def close(self):
        self.revoke_tools()
        if self.job:self.job.close()
        if self.cycles:self.cycles.pause("Chat closed.")
        self.actions.close()

    def new_chat(self):
        # Project and local depth remain selected. A new conversation must never
        # inherit other services, a remote project binding or a worker tool set.
        keep={"workspace","workspace_previous","project","project_root","project_previous","depth"}
        for key in self.state.keys()-keep:
            self.state.pop(key)
        self.carry=False
        self.actions.picks.clear()
        self.revoke_tools()

    def revoke_tools(self):
        self.tool_epoch=object()

    def apply(self,app,result):
        changes=result.changes
        if "workspace" in changes:
            folder=Path(changes["workspace"] or Path.cwd()).resolve(strict=True)
            if not folder.is_dir():raise ValueError("The project folder is no longer available.")
            if folder!=app.tool_root:
                # Never pass a prior folder's transcript or provider thread to a new project.
                limit=app.limit_override
                app.new(workspace=folder)
                app.limit_override=limit
        elif "fleet" in changes or "fleet_engine" in changes or "fra_changed" in changes or "fra" in changes:
            if "fra" in changes:
                try:
                    app.fra_enabled=bool(changes["fra"])
                    if getattr(app,"agent",None) is not None:
                        app.agent.fra=app.fra_enabled
                except AttributeError:
                    pass
            app.close_tools()
        changes.pop("fra_changed",None)
        self.state.update(changes)
        self._persist_fleet(app)
        app.add(self.label,result.message)

    @staticmethod
    def _state_root(app):
        book_root = getattr(getattr(app, "book", None), "root", None)
        return book_root.parent if book_root is not None else None

    def _persist_fleet(self,app):
        """Write fleet keys to <state>/fleet/<sid>.fleet.json after any change."""
        if not any(key.startswith("fleet") for key in self.state):
            return
        try:
            from tesolo_command_services import persist_fleet
            context=self.commands(app)
            persist_fleet(context, state_root=self._state_root(app))
        except Exception:
            pass

    def restore_fleet(self,app,sid):
        """Load durable fleet state when resuming a chat."""
        try:
            from tesolo_command_services import load_fleet_state, rekey_fleet
            saved=load_fleet_state(sid, state_root=self._state_root(app))
            if not saved:
                return
            from tesolo_instance import DirectEndpoint
            port=getattr(app,"port",None)
            port_id=port.base_url if isinstance(port,DirectEndpoint) else port
            saved=rekey_fleet(saved,sid,port_id,app.tool_root,
                              getattr(getattr(app,"window",None),"allocation","") or "")
            self.state.update(saved)
            if saved.get("fleet") is True:
                app.notify("Fleet restored for this chat.",6)
        except Exception:
            pass

    def command(self,app,line,name,rest):
        self.cycles.touch()
        if self.job:
            if name in ("/stop","/interrupt"):
                self.job.cancel()
                return True,None
            if name not in ("/help","/exit","/quit","/end","/settings","/queue","/unqueue","/thinking","/trace"):
                raise ValueError("A command is running. Use /stop to cancel it.")
            return False,None
        if not line.startswith("/"):return False,None
        if name in CYCLE_COMMANDS:
            self.capture_actions(app)
            self.bind(app)
            was_running = bool(app.turn and not self.active)
            try:
                message=self.cycles.command(line,receipt=self.receipt(app),
                                            queue_paused=bool(app.waiting and not app.turn))
            finally:
                if self.active and not self.cycles.owns(self.active.id):
                    previous,self.active=self.active,None
                    if app.turn:
                        app.cancel(pause=False)
                        if app.retry_needs_fresh:self.cycles.mark_actions(previous)
            if (was_running and app.turn and not self.active
                    and getattr(app, "enter_busy_mode", "steer") == "steer"
                    and self.cycles.has_active_cycle()):
                head = rest.split(None, 1)[0].lower() if rest.strip() else ""
                if head not in ("status", "list", "pause", "stop", "cancel", "clear", "off", "help"):
                    app.cancel(pause=False)
            if message:app.add("Continuation",message)
            return True,None
        handled,draft=self.actions.command(app,name,rest)
        if handled:
            if name in ("/rewind","/fork"):self.bind(app)
            if name=="/interrupt" and not app.turn:
                note=self.cycles.pause()
                if note:app.notify(note)
            return True,draft
        result=self.commands(app).command(line,busy=bool(app.turn))
        if result is None:return False,None
        self.label=name.lstrip("/").replace("-"," ").capitalize()
        if isinstance(result,CommandJob):
            self.job=result
            app.notify(self.label+"  ·  Ctrl+C to cancel")
        else:self.apply(app,result)
        return True,None

    def prepare(self,app,turn):
        context=self.commands(app)
        instructions=context.instructions()
        sandbox=getattr(app,"sandbox","off") or "off"
        agents,global_text=context.context_files(sandbox=sandbox)
        link=getattr(app,"teharness_link",None)
        if isinstance(link,dict):
            overlay=str(link.get("globalRules") or (link.get("services") or {}).get("globalRules") or "").strip()
            if overlay:
                global_text=(overlay+"\n\n"+global_text).strip() if global_text else overlay
        if not app.provider:
            turn.depth=context.depth()
            sys_msg=str(turn.messages[0].get("content") or "")
            if len(sys_msg.encode("utf-8"))>MAX_ONBOARDING_BYTES:
                sys_msg=_utf8_clip(sys_msg,MAX_ONBOARDING_BYTES)
                turn.messages[0]["content"]=sys_msg
            sys_bytes=len(sys_msg.encode("utf-8"))
            reserve=min(sys_bytes+2,MAX_ONBOARDING_BYTES) if sys_bytes else 0
            context_block=dedup_and_budget_sections(
                [("AGENTS.md",agents),("GLOBAL.md",global_text),("Selected project instructions",instructions)],
                max_bytes=MAX_ONBOARDING_BYTES,
                reserve_bytes=reserve,
            )
            if context_block:
                combined=sys_msg+"\n\n"+context_block if sys_msg else context_block
                turn.messages[0]["content"]=_utf8_clip(combined,MAX_ONBOARDING_BYTES)
        else:
            prov=getattr(turn,"provider",None) or getattr(app,"agent",None)
            sys_bytes=0
            if prov is not None and callable(getattr(prov,"raw_system_prompt",None)):
                try:
                    sys_bytes=len(prov.raw_system_prompt().encode("utf-8"))
                except Exception:
                    sys_bytes=0
            reserve=min(sys_bytes+2,MAX_ONBOARDING_BYTES//2) if sys_bytes else 0
            context_block=dedup_and_budget_sections(
                [("AGENTS.md",agents),("GLOBAL.md",global_text),("Selected project instructions",instructions)],
                max_bytes=MAX_ONBOARDING_BYTES,
                reserve_bytes=reserve,
            )
            turn.context_text=""
            if context_block:
                thread=getattr(turn,"thread",None)
                book_id=getattr(getattr(app,"book",None),"id",None)
                digest=hashlib.sha256(context_block.encode("utf-8")).hexdigest()
                prev=getattr(app,"_provider_ctx_hash",None)
                already_sent=False
                if isinstance(prev,tuple) and len(prev)==3:
                    prev_book,prev_thread,prev_digest=prev
                    if prev_book==book_id and prev_digest==digest:
                        if thread is not None and (prev_thread is None or prev_thread==thread):
                            already_sent=True
                            try:
                                app._provider_ctx_hash=(book_id,thread,digest)
                            except AttributeError:
                                pass
                if not already_sent:
                    turn.context_text=context_block
                    turn.prompt=context_block+"\n\nCurrent request\n"+turn.prompt
                    try:
                        app._provider_ctx_hash=(book_id,thread,digest)
                    except AttributeError:
                        pass
        self.actions.prepare(app,turn)

    def extra_tools(self,app):
        if not self.state.get("fleet") or not self.local or app.tool_mode=="off":return ()
        context=self.commands(app)
        service=context.services
        if not service or getattr(service,"fleet_engine",lambda c:"v4")(context)=="v6":return ()
        epoch=self.tool_epoch
        scope=self.scope(app)
        def dispatch(name,args):
            if (app.closed or app.tool_mode=="off" or self.tool_epoch is not epoch
                    or self.scope(app)!=scope or not self.state.get("fleet")):
                raise ValueError("These worker tools are no longer active in this chat.")
            # Re-read the selected depth, workspace and instance at call time.
            current=self.commands(app)
            return service.fleet_call(current,name,args)
        return [(row,dispatch) for row in service.fleet_tools(context)]

    @staticmethod
    def receipt(app):
        return getattr(getattr(app,"retry_tools",None),"cycle_id","")

    def capture_actions(self,app):
        if not self.active or not app.tool_actions():return False
        self.cycles.mark_actions(self.active)
        progress=app.completed_tools()
        if progress is not None:progress.cycle_id=self.active.id
        return progress is not None

    def release_active(self):
        if self.active and self.cycles:
            self.cycles.release_active(self.active.mode)
        self.active=None

    def monitor_active(self):
        return bool((self.active and self.active.mode=="monitor")
                    or (self.cycles and self.cycles.has_active_monitor()))

    def has_active_cycle(self):
        return bool(self.active or (self.cycles and self.cycles.has_active_cycle()))

    def fire_hook_event(self, app, event, subject="*"):
        try:
            import tesolo_hooks
            hooks = getattr(getattr(app, "turn", None), "hooks", None)
            if hooks is None:
                db = self.actions._hooks_db(app)
                hooks = tesolo_hooks.snapshot(db, self.actions._workspace_key(app))
            notes, ctx = hooks.fire(event, subject, execute=self.actions._hook_executor(app))
            if notes:
                app.add("Hooks", notes)
            return ctx
        except Exception:
            return ""

    _TRANSIENT_ERROR_RE = re.compile(
        r"(?:hub restarted|connection ?(?:refused|reset|aborted|closed)|broken ?pipe|"
        r"remote ?(?:end closed|disconnected)|could not reach|temporarily unavailable|"
        r"bad gateway|service unavailable|gateway timeout|\bhttp\s*(?:429|502|503|504)\b|"
        r"timed? ?out|timeout ?error|stream interrupted|unexpected eof|"
        r"server (?:restarted|disconnected|closed)|network is unreachable|try again)",
        re.I,
    )

    @classmethod
    def is_transient_error(cls, detail="") -> bool:
        return isinstance(detail, str) and bool(detail.strip()) and bool(cls._TRANSIENT_ERROR_RE.search(detail))

    def finish(self,app,kind,detail=""):
        status = "success" if kind=="done" else "stopped" if kind=="cancelled" else "error"
        self.turn_notice(app,status)
        if kind=="error":
            self.fire_hook_event(app,"error",kind)
        if self.active:
            raw=app.answer
            reusable=self.capture_actions(app)
            job,self.active=self.active,None
            app.answer=self.cycles.clean(raw)
            segments=getattr(app,"_continued_segments",None) or ()
            full_raw="\n\n".join([*segments,*([raw] if raw else [])]) if segments else raw
            transient = kind == "restarted" or (kind == "error" and self.is_transient_error(detail))
            return self.cycles.finish(job.id,kind,full_raw,reusable=reusable,transient=transient)
        if kind=="done":
            raw=app.answer
            segments=getattr(app,"_continued_segments",None) or ()
            full_raw="\n\n".join([*segments,*([raw] if raw else [])]) if segments else raw
            note=self.cycles.observe_manual_turn(full_raw)
            if note:
                return note
            return ""
        if kind!="done":
            return self.cycles.pause("The latest turn could not finish.",include_monitor=False)
        return ""

    def turn_notice(self,app,status):
        hooks=getattr(app.turn,"hooks",None)
        if hooks is not None:
            text=hooks.turn(status, execute=self.actions._hook_executor(app))
            if isinstance(text,str) and text:app.add("Hooks",text)

    def drain(self,app):
        if self.job:
            interactive=self.job.interactive
            result=self.job.poll()
            if result is None:return
            self.job=None
            if interactive:
                sys.stdout.write("\033[?25l\033[?2004h\033[?1000h\033[?1002h\033[?1006h\033[2J")
                sys.stdout.flush()
                app.redraw=True
            if isinstance(result,CommandJob):
                self.job=result
                return
            try:self.apply(app,result)
            except (OSError,ValueError) as exc:app.add("Command",str(exc))
        if app.closed or app.turn or self.active or getattr(getattr(app,"models",None),"busy",False):return
        self.bind(app)
        ready=not (app.waiting or app.text or app.focus or app.search is not None or app.pasting or app.approvals)
        monitor_ready=not (app.waiting or app.approvals)
        job=self.cycles.poll(self.bound,ready=ready,monitor_ready=monitor_ready,metered=bool(app.rental),receipt=self.receipt(app))
        if not job:return
        self.active=job
        err_detail=""
        try:
            app.begin(job.prompt,cycle=job,retry=job.retry)
        except (ValueError,OSError) as exc:
            err_detail=str(exc)
            app.add("Error",err_detail)
        if not app.turn:
            self.active=None
            note=self.cycles.finish(job.id,"error",transient=self.is_transient_error(err_detail))
            if note:app.add(job.label,note)

"""Asynchronous decision samples and generation-bound controls for the TESolo J-Lens."""
from __future__ import annotations

import threading
import time
from collections import deque
from dataclasses import dataclass


def identity(frame):
    layer=frame.get("layer")
    if frame.get("state")=="waiting" and layer==-1:
        layer=None
    return frame.get("completion"),layer,frame.get("revision"),frame.get("checkpoint")


def matches(frame, origin):
    cid, layer, revision, checkpoint = origin
    return (bool(cid) and cid == frame.get("completion") and revision == frame.get("revision")
            and (layer is None or layer == frame.get("layer"))
            and (checkpoint is None or checkpoint == frame.get("checkpoint")))


def observed(frame):
    return frame.get("ok") and frame.get("state") == "observed"


def phase_name(frame):
    return {"thinking":"Thinking", "answer":"Answering", "tool":"Tool call",
            "prefill":"Reading prompt"}.get(frame.get("phase"), "")


@dataclass(frozen=True)
class Snapshot:
    current: dict
    recent: tuple = ()
    notice: str = ""
    busy: bool = False
    queued: bool = False
    error: bool = False
    step: int = 0
    paused: bool = False
    acknowledged: tuple = ()


@dataclass
class DepthRead:
    # Each request owns its result. A late response cannot overwrite a newer snapshot.
    result: dict | None = None


class LiveSession:
    """No network or fitting work on the terminal thread. All requests belong to one chat."""

    def __init__(self, request):
        self._request = request
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._command = None
        self._epoch = 0
        self._current = {}
        self._recent = deque(maxlen=96)
        self._notice = ""
        self._until = 0
        self._error = False
        self._queued = None
        self._busy = False
        self._depth = None
        self._preview = None
        self._paused=False
        self._retired=deque(maxlen=32)
        self._step=0
        self._acknowledged=()
        self._since=0.
        self.persistent=True
        self._saved=[]
        self._generation=[]
        self._lifetime=0
        self._restore=deque()
        self._model=None

    def forget(self):
        with self._lock:
            self._lifetime+=1
            self._saved.clear()
            self._generation.clear()
            self._restore.clear()
            self._queued=None
            self._model=None

    def mode(self,persistent):
        with self._lock:
            self.persistent=persistent
            if not persistent:self.forget()

    @staticmethod
    def model_key(frame):
        return frame.get("checkpoint"),tuple((a.get("name"),a.get("scale")) for a in frame.get("active_adapters") or ())

    @property
    def looping(self):
        with self._lock:
            return bool(self._saved)

    def _remember(self,request):
        """Only a confirmed loop can promote a generation's edits to chat scope."""
        action=request.get("action")
        if action in ("clear","loop-stop"):
            self.forget()
            return
        if not self.persistent:return
        entry={k:v for k,v in request.items() if k not in ("completion","revision","_once")}
        if action=="undo":
            if self._generation:self._generation.pop()
            self._saved=self._generation.copy() if any(r.get("action")=="loop-start" for r in self._generation) else []
            return
        if action=="loop-start":
            # "current" explicitly adopts the active layer. A recipe or gap
            # supplies its own vectors, so unrelated edits must expire.
            base=[]
            if request.get("target_action")=="loop-current":
                base=[r for r in self._generation if r.get("layer")==entry["layer"]
                      and not str(r.get("action")).startswith("loop-")]
            self._generation=base
            self._saved=[]
            if request.get("_once"):return
            self._generation.append(entry)
            self._model=self.model_key(self._current)
            self._saved=self._generation.copy()
            return
        if action in ("loop-pause","loop-resume","loop-restart","loop-tune"):
            if not self._saved:return
            if action=="loop-restart":action=entry["action"]="loop-resume"
            for plan in (self._generation,self._saved):
                if action in ("loop-pause","loop-resume"):
                    plan[:]=[r for r in plan if r.get("action") not in ("loop-pause","loop-resume")]
                    if action=="loop-resume":continue
                plan.append(entry)
            return
        if action in ("remove","toggle","scale"):
            rows=self._current.get("vectors") or []
            index=next((i for i,v in enumerate(rows) if v.get("id")==request.get("id")),None)
            if index is None:
                self.forget()
                return
            entry.pop("id")
            entry["_index"]=index
        elif "edit" not in request and action not in ("steer","gap","preset-apply","preset-use","scope"):
            return
        if action in ("preset-apply","preset-use","gap"):
            self._generation=[r for r in self._generation if r.get("layer")!=entry["layer"]]
        self._generation.append(entry)

    def loop_state(self):
        with self._lock:
            return dict(enabled=self.persistent,plan=self._saved,model=self._model)

    def restore_loop(self,state):
        with self._lock:
            self.persistent=state["enabled"]
            self._saved=state["plan"]
            if state["model"]:
                checkpoint,adapters=state["model"]
                self._model=checkpoint,tuple(tuple(a) for a in adapters)

    def start(self):
        threading.Thread(target=self._poll, name="jlens-read", daemon=True).start()

    def wake(self):
        self._wake.set()

    def boundary(self, active, request=None):
        """Only the native client knows exactly when a model request starts and ends."""
        with self._lock:
            self._step+=1
            self._acknowledged=()
            self._epoch+=1
            self._paused=not active
            self._generation=self._saved.copy() if active and self.persistent else []
            self._restore=deque(self._generation)
            if request is not None:
                self._request=request
            self._since=time.monotonic()
            self._queued=None
            self._notice=""
            self._error=self._busy=False
            cid=self._current.get("completion")
            if cid:self._retired.append(cid)
            self._current={}
            if active:
                self._recent.clear()
        self.wake()

    def close(self):
        with self._lock:
            self._stop.set()
            self._queued = None
        self._wake.set()

    def finish_popup(self):
        """Hand a pending classic action to the proxy before the helper exits."""
        with self._lock:
            self._paused=True
            queued,self._queued=self._queued,None
            writing=self._command if self._busy else None
        # Poll responses can no longer claim this command. The proxy checks the
        # exact generation and revision again before acting on a first sample.
        try:
            if queued:
                command,origin=queued
                if not origin or not matches(self._current,origin):
                    return dict(ok=False,error="Generation changed. Pending command cancelled.")
                return self._fetch(dict(command,completion=origin[0],revision=origin[2],defer=True))
            if writing:
                writing.join(timeout=33)
                with self._lock:
                    if self._busy:
                        return dict(ok=False,error="No acknowledgement. Check /jlens status before retrying.")
                    return dict(ok=False,error=self._notice) if self._error else dict(ok=True,message=self._notice)
            return dict(ok=True)
        finally:
            self.close()

    def read_depth(self, ids, origin):
        """A read-only request must never take the steering command slot."""
        with self._lock:
            if self._stop.is_set() or not observed(self._current) or not matches(self._current, origin):
                return DepthRead({"error":"The selected decision changed. Press Z to capture another."})
            if self._depth is not None and self._depth.result is None:
                return DepthRead({"error":"An earlier capture is finishing. Press Z to retry."})
            ticket = self._depth = DepthRead()
            cid,layer,revision,checkpoint = origin
            req = dict(action="depth",ids=list(ids),checkpoint=checkpoint,completion=cid,layer=layer,revision=revision)
            transport=self._request
            def read():
                result = self._fetch(req,transport)
                if result.get("ok") and (not matches(result,origin) or result.get("ids")!=req["ids"]
                        or not result.get("layers") or len(result.get("labels",()))!=len(ids)):
                    result = {"error":"Layer snapshot did not match the requested tokens."}
                ticket.result = result
            threading.Thread(target=read,name="jlens-depth",daemon=True).start()
            return ticket

    def preview_recipe(self, spec, origin):
        """Isolate slider reads from the steering queue and discard late replies."""
        with self._lock:
            if self._stop.is_set() or not observed(self._current) or not matches(self._current,origin):
                return DepthRead({"error":"A current decision is required. Reopen G."})
            if self._preview is not None and self._preview.result is None:
                return DepthRead({"error":"Finishing the last preview. Press V to retry."})
            ticket=self._preview=DepthRead()
            cid,layer,revision,checkpoint=origin
            req=dict(action="preset-preview",spec=spec,completion=cid,layer=layer,revision=revision)
            transport=self._request
            def read():
                result=self._fetch(req,transport)
                if result.get("ok") and (not matches(result,origin) or not result.get("tokens")
                                         or len(result.get("shifts",{}).get("estimate",()))!=10):
                    result={"error":"Preview unavailable for this generation."}
                ticket.result=result
            threading.Thread(target=read,name="jlens-preview",daemon=True).start()
            return ticket

    def snapshot(self):
        with self._lock:
            show = self._busy or self._queued or time.monotonic() < self._until
            return Snapshot(self._current, tuple(self._recent), self._notice if show else "",
                            self._busy, bool(self._queued), bool(show and self._error),self._step,self._paused,
                            self._acknowledged)

    def inform(self, text, error=False):
        with self._lock:
            self._notice = text
            self._error = error
            self._until = time.monotonic() + (7 if error else 4)

    def cancel(self):
        with self._lock:
            if self._queued:
                self._queued = None
                self.inform("Pending command cancelled.")
                return True
            if self._current.get("deferred") and not self._busy:
                req = dict(action="cancel",completion=self._current["completion"],revision=self._current["revision"])
                self._busy = True
                self.inform("Withdrawing queued slash command…")
                self._command=threading.Thread(target=self._send,args=(req,self._step,self._request),name="jlens-cancel",daemon=True)
                self._command.start()
                return True
        return False

    def _fetch(self, request, transport=None):
        try:
            result = (transport or self._request)(**{k:v for k,v in request.items() if k!="_once"})
            if not isinstance(result, dict):
                raise ValueError("Invalid live response")
            return result
        except Exception as exc:
            return {"ok": False, "error": str(exc) or "Decoder unavailable"}

    def _publish(self, result):
        # The native fresh-read timeout carries a completion and revision,
        # but no layer. Retain only the matching frame and its original age.
        old=self._current
        if (observed(old) and result.get("ok") and result.get("state")=="waiting"
                and matches(old,identity(result)) and old.get("session")==result.get("session",old.get("session"))):
            frame=dict(old,refreshing=True)
            for k in ("deferred","deferred_message","deferred_error"):
                if k in result:frame[k]=result[k]
                else:frame.pop(k,None)
            self._current=frame
            return
        last = self._recent[-1] if self._recent else {}
        if result.get("completion") and last and result["completion"] != last["completion"]:
            self._recent.clear()
            last = {}
        if observed(result):
            same = (identity(last) == identity(result) and last.get("position") == result["position"]
                    and last.get("captures")==result.get("captures"))
            age=max(0,result.get("capture_age_ms",0))/1000.
            result = {**result, "_at": last["_at"] if same else time.monotonic()-age}
            if same:
                self._recent[-1] = result
            else:
                self._recent.append(result)
        self._current = result

    def receive(self, result, epoch):
        with self._lock:
            if self._stop.is_set() or self._epoch != epoch or self._paused or result.get("completion") in self._retired:
                return
            self._publish(result)
            if observed(result) and self._restore and not self._busy and not self._queued:
                if self.model_key(result)!=self._model:
                    self.forget()
                    self.inform("Model changed. Steering cleared.",True)
                else:
                    command=dict(self._restore.popleft())
                    index=command.pop("_index",None)
                    if index is not None:
                        rows=result.get("vectors") or []
                        if index>=len(rows):
                            self.forget()
                            self.inform("Vector changed. Steering restore stopped.",True)
                            return
                        command["id"]=rows[index]["id"]
                    self.submit(command,identity(result),replaying=True)
                return
            if self._queued:
                command, origin = self._queued
                if origin is None:
                    if not observed(result):
                        return
                    origin=identity(result)
                if not matches(result, origin):
                    self._queued = None
                    self.inform("Generation changed. Pending command cancelled.", True)
                elif observed(result):
                    self._queued = None
                    self.submit(command, identity(result))

    def _poll(self):
        evidence={}
        while not self._stop.is_set():
            with self._lock:
                epoch = self._epoch
                paused=self._paused
                transport=self._request
                current=self._current
            if paused:
                self._wake.wait()
                self._wake.clear()
                continue
            started=time.monotonic()
            etag=evidence.get("evidence_etag")
            query={"evidence_etag":etag} if etag else {}
            if current.get("completion"):
                query["seen"]=dict(completion=current["completion"],revision=current.get("revision"),
                                   captures=current.get("captures",0) if observed(current) else 0)
            result = self._fetch(query,transport)
            if observed(result) and result.get("evidence_etag"):
                if "layer_stats" in result:
                    evidence={k:result[k] for k in ("evidence_etag","layer_stats","checkpoint")}
                elif result["evidence_etag"]==etag and result.get("checkpoint")==evidence.get("checkpoint"):
                    result["layer_stats"]=evidence["layer_stats"]
                else:
                    evidence={}
            self.receive(result, epoch)
            wait=.1 if result.get("state")=="waiting" else .30 if observed(result) else .65
            if self._step and not observed(result) and started-self._since<3:
                wait=.04
            if observed(result) and result.get("read_version")==1:
                # At most four reads a second. No backlog if the network or model slows down.
                wait=max(.08,.25-(time.monotonic()-started))
            self._wake.wait(wait)
            self._wake.clear()

    def first_decision(self,command,step):
        """An early draft may bind only to the native request it was opened in."""
        with self._lock:
            if not step or self._step!=step or self._paused or self._stop.is_set():
                self.inform("That model call ended. Open the control again during a turn.", True)
                return False
            if self._current.get("completion") and observed(self._current):
                return self.submit(command,identity(self._current))
            if self._queued or self._busy or self._current.get("deferred"):
                self.inform("A command is already pending. Backspace cancels a queued command.", True)
                return False
            self._queued=(dict(command),None)
            self.inform("Queued for the first decision. /jlens cancel withdraws it.")
            self.wake()
            return True

    def submit(self, command, origin, *, replaying=False):
        """Submit relative to what the user saw, including if a refresh raced a keystroke."""
        with self._lock:
            current = self._current
            if self._stop.is_set():
                return False
            if current.get("deferred"):
                self.inform("A slash command is queued. Backspace cancels it.", True)
                return False
            if self._busy or self._queued:
                self.inform("A command is pending. Backspace cancels a queued command." if self._queued
                            else "Sending the previous command. Retry when it finishes.", True)
                return False
            if not origin[0]:
                self.inform("Waiting for this chat to start decoding. No change sent.", True)
                return False
            if not matches(current, origin):
                self.inform("The generation, layer or edit changed. Return to Live and try again.", True)
                return False
            if current.get("state") == "waiting":
                self._queued = (dict(command), origin)
                self.inform("Pending this generation’s first sample. Backspace cancels.")
                return True
            if not observed(current):
                self.inform("No current activation. No change sent.", True)
                return False
            request = dict(command, completion=current["completion"], revision=current["revision"])
            if "layer" in command:
                if not 0 <= command["layer"] < current["n_layer"]:
                    self.inform(f"Choose a layer from 0 to {current['n_layer'] - 1}.", True)
                    return False
            else:
                request["layer"] = current["layer"]
            self._busy = True
            self.inform("Sending to this generation…")
            self._command = threading.Thread(target=self._send, args=(request,self._step,self._request,replaying,self._lifetime), name="jlens-write", daemon=True)
            self._command.start()
            return True

    def _send(self, request, step=None, transport=None,replaying=False,lifetime=None):
        result = self._fetch(request,transport)
        with self._lock:
            if self._stop.is_set() or (step is not None and step!=self._step):
                return
            self._busy = False
            self._epoch += 1
            if not result.get("ok"):
                if replaying:self._restore.clear()
                self.inform(str(result.get("error") or "Command failed"), True)
            elif self._current.get("completion") not in (None, request["completion"]):
                self.inform("Previous generation ended. Read the new sample.", True)
            elif result.get("completion", request["completion"]) != request["completion"]:
                self.inform("The decoder changed generations. Refreshing.", True)
            else:
                if not replaying and lifetime in (None,self._lifetime):self._remember(request)
                if result.get("revision") is not None:
                    self._acknowledged=(request.get("completion"),request.get("layer"),request.get("revision"),
                                        request.get("action"),result["revision"])
                if result.get("state") in ("observed", "waiting"):
                    self._publish(result)
                self.inform(result.get("message") or (f"Sampling L{request['layer']}…" if "layer" in request else "Command sent."))
        self._wake.set()


"""What a running model server says about itself: its model, slots, context and how many conversations it keeps.

Nothing here assumes a model. A server that does not say what it serves is an "Unknown model". TEHarness holds the same
rules in server/lib/model-server.mjs, and both are checked against one table of answers (test_model_servers.json).
"""
import re

UNKNOWN_MODEL="Unknown model"
MAX_MODELS=40


def _text(value,most=120):
    return re.sub(r"[\x00-\x1f\x7f-\x9f]+"," ",value).strip()[:most] if isinstance(value,str) else ""


def _whole(value):
    if isinstance(value,float) and value.is_integer():value=int(value)
    return value if type(value) is int and 0<=value<2**53 else None


def _some(value):
    return _whole(value) or None


def _first(*values):
    return next((v for v in values if v is not None),None)


def _record(value):
    return value if isinstance(value,dict) else {}


def _rows(value):
    return [r for r in value if isinstance(r,dict)] if isinstance(value,list) else []


def _without_file(name):
    """`/models/Name-Q4_K_M-00001-of-00004.gguf` is the file of `Name-Q4_K_M`."""
    if re.search(r"^(?:[\\/~.]|[a-z]:[\\/])|\.gguf$",name,re.I):
        name=([p for p in re.split(r"[\\/]",name) if p] or [""])[-1]
    return re.sub(r"(?:-\d{5}-of-\d{5})?\.gguf$","",name,flags=re.I)


def spelled(name):
    """Our own engine names its models in small letters: `example-35b-fast` is Example-35B-Fast."""
    return "-".join(p.upper() if (re.search(r"\d",p) and len(p)<=4) or re.match(r"te(?:ci|q|glimmer)",p) else p[:1].upper()+p[1:]
                    for p in _without_file(name).split("-"))


def _engine(health,props,row):
    owner=_text(row.get("owned_by"))
    if (re.match("tesolo",_text(props.get("runtime")) or _text(health.get("runtime")),re.I)
            or _some(_record(health.get("scheduler")).get("max_interactive_slots")) or _text(row.get("model_family"))
            or re.match(r"te(?:solo|glimmer|q\d)",owner,re.I)):
        return "tesolo"
    if owner=="llamacpp" or props.get("build_info") or _some(props.get("total_slots")):
        return "llama.cpp"
    return {"vllm":"vllm","library":"ollama","organization_owner":"lmstudio"}.get(owner)


def describe(answers):
    """Read the answers of one server, given by path as {"status":…, "body":…}. What it does not tell is None."""
    def answer(path):return _record(answers.get(path))
    def body(path):return answer(path).get("body") if answer(path).get("status")==200 else None
    health=_record(None if answer("/health").get("status")==404 else answer("/health").get("body"))
    scheduler,props=_record(health.get("scheduler")),_record(body("/props"))
    rows=[r for r in _rows(_record(body("/v1/models")).get("data"))
          if _text(r.get("id"),400) and not re.search(r"(?:^|[-_/:])embed",r["id"],re.I)][:MAX_MODELS]
    row=rows[0] if rows else {}
    engine=_engine(health,props,row)
    loaded={}  # id -> context, for the models that are loaded now, as far as the server tells
    for r in _rows(_record(body("/api/ps")).get("models")):
        loaded[_text(r.get("model") or r.get("name"),400)]=_some(r.get("context_length"))
    for r in _rows(_record(body("/api/v0/models")).get("data")):
        if r.get("state")=="loaded":loaded[_text(r.get("id"),400)]=_some(r.get("loaded_context_length"))
    for r in rows:
        if _record(r.get("status")).get("value")=="loaded":loaded[_text(r["id"],400)]=None
    models=[]
    for r in rows:
        name=_text(r["id"],400)
        models.append(dict(id=name,name=_text(r.get("display_name")) or (spelled(name) if engine=="tesolo" else _text(_without_file(name))) or None,
            context=_first(loaded.get(name),_some(r.get("context_length")),_some(r.get("max_model_len")),_some(_record(r.get("meta")).get("n_ctx"))),
            loaded=name in loaded))
    # Our engine, llama.cpp and vLLM serve one model and list it first. Others offer all that is installed.
    offers=engine in ("ollama","lmstudio") or any(_record(r.get("status")).get("value") for r in rows)
    served=next((m for m in models if m["loaded"]),None) or (None if offers and len(models)>1 else models[0] if models else None)
    said=_text(health.get("canonical_model"),400) or _text(health.get("model"),400) or _text(props.get("model_alias"),400)
    if not served and said and engine=="tesolo":served=dict(id=said,name=spelled(said),context=None)
    slots=_rows(body("/slots"))
    def count(known,wanted):return sum(map(wanted,slots)) if slots and all(map(known,slots)) else None
    waiting=[n for n in (_whole(scheduler.get(k)) for k in ("queued_interactive","queued_bulk")) if n is not None]
    status=[s for s in (answer(p).get("status") for p in ("/health","/v1/models")) if s]
    return dict(
        # A gateway answers 502 or 504 for a server that does not run.
        answers=any(s<500 or s==503 for s in status),
        loading=health.get("ok") is False or 503 in status,
        locked=answer("/v1/models").get("status") in (401,403),
        choice=engine!="tesolo" and len(models)>1,
        engine=engine,native=engine=="tesolo",
        model=(served or {}).get("id") or None,name=(served or {}).get("name") or None,
        models=models,
        family=_text(row.get("model_family")) or _text(health.get("model_family")) or None,
        context=_first(_some(scheduler.get("context_length")),(served or {}).get("context"),_some(health.get("ctx_per_slot")),
                       _some(_record(props.get("default_generation_settings")).get("n_ctx"))),
        slots=_first(_some(scheduler.get("max_interactive_slots")),_some(health.get("slots")) if engine=="tesolo" else None,
                     _some(props.get("total_slots")),_some(len(slots))),
        busy=_first(_whole(scheduler.get("active_count")),count(lambda r:type(r.get("is_processing")) is bool,lambda r:r["is_processing"])),
        waiting=sum(waiting) if waiting else None,
        cached=_first(_whole(scheduler.get("cached_sessions")),_whole(health.get("cached_sessions")),
                      count(lambda r:_whole(r.get("cached_tokens")) is not None,lambda r:r["cached_tokens"]>0)))


def slots_text(slots=None,used=None,waiting=None,cached=None):
    """What every window writes about the slots of a GPU: `6/8 slots · 10 cached`."""
    return " · ".join(part for part in (f"{min(used or 0,slots)}/{slots} slots" if slots else f"{used} in use" if used else "",
                                       f"{waiting} waiting" if waiting else "",f"{cached} cached" if cached else "") if part)

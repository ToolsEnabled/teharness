"""Vast.ai Secure Cloud offers for the ToolsEnabled paid GPU picker (shown next to Nebius).

Not a command of its own: tegpu_nebius.live_rows() merges these rows into the same
picker TESolo and TEHarness use, and the public preview merges them the same way.

SECURE CLOUD ONLY. Every search asks Vast for datacenter hosts, and every returned
offer must carry hosting_type == 1 (Vast's vetted datacenter tier). Anything else,
including any individual's home machine, is dropped here and can never reach the picker.

Prices come straight from Vast's own API on the user's machine, for the user's own
rental decision (Vast Terms: use for evaluating and purchasing for your own use).
The user's own API key is used when present (~/.config/vastai/vast_api_key or
$VAST_API_KEY); the offer search also works without one.
"""

import base64
import gzip
import hashlib
import ipaddress
import json
import math
import os
import re
import shlex
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API = "https://console.vast.ai/api/v0"
API_V1 = "https://console.vast.ai/api/v1"
KEY_FILE = Path.home() / ".config" / "vastai" / "vast_api_key"
SECURE_HOSTING_TYPE = 1      # Vast datacenter (Secure Cloud); 0 is an individual host
MIN_VRAM_MIB = 15_000        # 16 GB cards and larger
MIN_PCIE_GBS = 6
MIN_NET_MBPS = 300
MIN_RELIABILITY = 0.98
MIN_COMPUTE_CAP = 800       # Ampere or newer
MIN_RAM_SHARE_MIB = 16_384  # the rental's share of host RAM
MONTH_HOURS = 720            # Vast prices storage per GB per 30-day month
REGION_PREFIX = "Vast · "


class VastError(ValueError):
    pass


def api_key() -> str:
    key = os.environ.get("VAST_API_KEY", "").strip()
    if not key and KEY_FILE.is_file():
        key = KEY_FILE.read_text(encoding="utf-8").strip()
    return key


_RETRY_STATUS = (429, 502, 503, 504)
_RETRY_DELAYS = (0.75, 1.5, 3.0)
_EXACT_TTL = 5.0
_EXACT_CACHE: dict[int, tuple[float, object, object, dict]] = {}


def clear_offer_cache():
    """Clear the short in-process exact-offer dedup cache."""
    _EXACT_CACHE.clear()


def _retry_delay(err, attempt: int) -> float:
    hdrs = getattr(err, "headers", None)
    ra = hdrs.get("Retry-After") if hdrs else None
    if ra is not None:
        try:
            sec = float(str(ra).strip())
            if math.isfinite(sec) and sec > 0:
                return min(max(sec, 0.5), 4.0)
        except (TypeError, ValueError):
            pass
    return _RETRY_DELAYS[attempt]


def call(method, path, body=None, *, query=None, timeout=30, base=API, need_key=True):
    url = base + path
    if query is not None:
        url += "?q=" + urllib.parse.quote(json.dumps(query))
    key = api_key()
    if need_key and not key:
        raise VastError(f"No Vast API key. Save yours to {KEY_FILE} (mode 600).")
    headers = {"Accept": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    data = json.dumps(body).encode() if body is not None else None
    if data:
        headers["Content-Type"] = "application/json"
    is_get = str(method or "").upper() == "GET"
    max_attempts = (len(_RETRY_DELAYS) + 1) if is_get else 1
    deadline = time.monotonic() + max(1.0, float(timeout or 30))
    raw = b""
    for attempt in range(max_attempts):
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        rem = max(1.0, deadline - time.monotonic())
        try:
            with urllib.request.urlopen(req, timeout=min(float(timeout or 30), rem)) as r:
                raw = r.read()
            break
        except urllib.error.HTTPError as e:
            code = e.code
            delay = _retry_delay(e, attempt) if (is_get and code in _RETRY_STATUS and attempt < len(_RETRY_DELAYS)) else None
            try:
                e.close()
            except Exception:
                pass
            if delay is not None and time.monotonic() + delay < deadline - 0.5:
                time.sleep(delay)
                continue
            raise VastError(f"Vast returned {code}.") from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise VastError("Vast is unreachable.") from None
    return json.loads(raw) if raw else {}


def is_secure(o) -> bool:
    """The one gate every Vast offer passes before it can be shown or rented.

    Strictly requires integer hosting_type == 1 (Vast vetted Secure Cloud datacenter).
    Rejects 0 (home/community host), 2, None, missing keys, booleans, and strings.
    No option or environment variable may relax this check.
    """
    return isinstance(o, dict) and type(o.get("hosting_type")) is int and o.get("hosting_type") == SECURE_HOSTING_TYPE


def _finite_num(v) -> bool:
    return type(v) in (int, float) and math.isfinite(v)


def usable(o) -> bool:
    if not (is_secure(o) and type(o.get("num_gpus")) is int and o.get("num_gpus") == 1):
        return False
    rel = o.get("reliability2") if o.get("reliability2") is not None else o.get("reliability")
    for k in ("gpu_ram", "pcie_bw", "inet_down", "gpu_frac", "compute_cap", "cpu_ram", "dph_base"):
        if not _finite_num(o.get(k)):
            return False
    if not _finite_num(rel):
        return False
    for opt in ("storage_cost", "inet_down_cost"):
        if o.get(opt) is not None and (not _finite_num(o.get(opt)) or o[opt] < 0):
            return False
    return (o["gpu_ram"] >= MIN_VRAM_MIB
            and o["pcie_bw"] >= MIN_PCIE_GBS
            and o["inet_down"] >= MIN_NET_MBPS
            and rel >= MIN_RELIABILITY
            and 0 < o["gpu_frac"] <= 1.0
            and o["compute_cap"] >= MIN_COMPUTE_CAP
            and o["cpu_ram"] * o["gpu_frac"] >= MIN_RAM_SHARE_MIB
            and o["dph_base"] > 0)


def search(timeout=30):
    """One request: rentable single-GPU on-demand offers on Secure Cloud hosts only."""
    q = {"rentable": {"eq": True}, "rented": {"eq": False}, "num_gpus": {"eq": 1},
         "datacenter": {"eq": True}, "hosting_type": {"eq": SECURE_HOSTING_TYPE},
         "verified": {"eq": True}, "type": "on-demand",
         "order": [["dph_total", "asc"]], "limit": 1000}
    offers = call("GET", "/bundles/", query=q, timeout=timeout, need_key=False).get("offers", []) or []
    return [o for o in offers if usable(o)]


def country(o) -> str:
    geo = str(o.get("geolocation") or "")
    code = geo.rsplit(",", 1)[-1].strip() if "," in geo else geo.strip()
    return (code or "??")[:4]


def ram_gb(o) -> int:
    return int((o.get("cpu_ram") or 0) * (o.get("gpu_frac") or 0) / 1024)


def preset(o) -> str:
    """Same shape as Nebius presets so the shared fit check reads the host RAM share."""
    cores = max(1, int(o.get("cpu_cores_effective") or 0))
    return f"1gpu-{cores}vcpu-{ram_gb(o)}gb"


def disk_hourly(o, gib) -> float:
    return round(float(o.get("storage_cost") or 0) * gib / MONTH_HOURS, 7)


def offer_id(row) -> int | None:
    project = str(getattr(row, "project", "") or "")
    return int(project.split(":", 1)[1]) if project.startswith("vast:") and project[5:].isdigit() else None


def is_vast(row) -> bool:
    return getattr(row, "platform", "") == "vast"


def card_id(gpu_name: str, vram_gb: int = 0, *, ram_gb: int | None = None, vendor: str = "vast") -> str:
    """Map a GPU label + VRAM to the canonical card ID in tegpu_presets / im-presets-physics.v1.json."""
    try:
        if __package__:
            from . import tegpu_presets as tp
        else:
            import tegpu_presets as tp
        return str(tp.resolve_card(
            gpu_label=str(gpu_name or ""),
            vram_gb=float(vram_gb) if vram_gb else None,
            ram_gb=float(ram_gb) if ram_gb else None,
            vendor=vendor,
        )["id"])
    except Exception:
        pass
    low = re.sub(r"[^a-z0-9]+", " ", str(gpu_name or "").lower()).strip()
    v = int(vram_gb or 0)
    if "b300" in low or v >= 260:
        return "rental-b300"
    if "b200" in low or v >= 175:
        return "rental-b200"
    if "h200" in low or v >= 135:
        return "rental-h200"
    if "h100" in low:
        return "rental-h100"
    if "pro 6000" in low or "rtx pro 6000" in low or (90 <= v <= 105 and "6000" in low):
        return "rental-rtx6000"
    if "a100" in low:
        return "a100-40" if 0 < v <= 48 else "a100"
    if "6000 ada" in low or "l40" in low:
        return "rental-l40s"
    if "a6000" in low or "a40" in low:
        return "vast-a40"
    if "5090" in low:
        return "vast-rtx5090"
    if "4090" in low:
        return "vast-rtx4090"
    if re.search(r"\bl4\b", low):
        return "vast-l4" if vendor == "vast" else "l4"
    if re.search(r"\bt4\b", low):
        return "t4"
    slug = re.sub(r"[^a-z0-9]+", "-", low).strip("-")
    return slug or f"gpu-{v}g"


def _row(offer_cls, best, count, disk_gib, sizes):
    kw = dict(
        label=str(best.get("gpu_name")),
        platform="vast",
        preset=preset(best),
        vram=round((best.get("gpu_ram") or 0) / 1024),
        price=round(float(best["dph_base"]), 7),
        region=REGION_PREFIX + country(best),
        count=count,
        project=f"vast:{int(best['id'])}",
        disk=disk_hourly(best, disk_gib),
        disk_gib=int(disk_gib),
        rate160=round(best["dph_base"] + disk_hourly(best, 160), 7),
        tier="on_demand",
        extra_rates=tuple((g, round(best["dph_base"] + disk_hourly(best, g), 7)) for g in sizes),
    )
    fields = getattr(offer_cls, "_fields", ())
    if "inet_down_cost" in fields:
        kw["inet_down_cost"] = round(float(best.get("inet_down_cost") or 0), 7)
    return offer_cls(**kw)


def exact_offer(oid, timeout=30):
    """The same Vast offer, re-read live by ask_contract_id. Must remain rentable and Secure Cloud (hosting_type == 1)."""
    target = int(oid)
    now = time.monotonic()
    cached = _EXACT_CACHE.get(target)
    if cached is not None:
        ts, c_call, c_open, c_offer = cached
        if (
            0.0 <= now - ts <= _EXACT_TTL
            and c_call is call
            and c_open is urllib.request.urlopen
            and usable(c_offer)
            and c_offer.get("id") == target
        ):
            return dict(c_offer)
    q = {
        "ask_contract_id": {"eq": target},
        "rentable": {"eq": True},
        "rented": {"eq": False},
        "num_gpus": {"eq": 1},
        "datacenter": {"eq": True},
        "hosting_type": {"eq": SECURE_HOSTING_TYPE},
        "type": "on-demand",
    }
    offers = call("GET", "/bundles/", query=q, timeout=timeout, need_key=False).get("offers", []) or []
    found = [o for o in offers if usable(o) and o.get("id") == target]
    if not found:
        _EXACT_CACHE.pop(target, None)
        return None
    hit = dict(found[0])
    if len(_EXACT_CACHE) >= 32:
        _EXACT_CACHE.clear()
    _EXACT_CACHE[target] = (time.monotonic(), call, urllib.request.urlopen, hit)
    return dict(hit)


IMAGE_GB = 4  # the pinned Ollama image, pulled once per rental


def transfer_usd(o, model_bytes):
    """One-time download charge on this host for the model and image (Vast bills per GB downloaded)."""
    gb = (model_bytes or 0) / 1e9 + IMAGE_GB
    return round(float(o.get("inet_down_cost") or 0) * gb, 4)


def offer_rows(offer_cls, oid, disk_gib=100, disk_sizes=(), timeout=30):
    """Recheck of one chosen Vast row: exactly that offer, or nothing."""
    o = exact_offer(oid, timeout=timeout)
    sizes = sorted({int(s) for s in disk_sizes if s} - {int(disk_gib)})
    return [_row(offer_cls, o, 1, disk_gib, sizes)] if o else []


def rows(offer_cls, disk_gib=100, disk_sizes=(), timeout=30):
    """Picker rows: the cheapest offer per GPU and country, with how many fitting hosts there are."""
    groups = {}
    for o in search(timeout=timeout):
        groups.setdefault((o.get("gpu_name"), country(o)), []).append(o)
    out = []
    sizes = sorted({int(s) for s in disk_sizes if s} - {int(disk_gib)})
    for (gpu, cc), offers in groups.items():
        best = min(offers, key=lambda o: o["dph_base"] + disk_hourly(o, disk_gib))
        out.append(_row(offer_cls, best, len(offers), disk_gib, sizes))
    return out


def configured() -> bool:
    return bool(api_key())


def balance() -> dict:
    u = call("GET", "/users/current/")
    return {"credit": float(u.get("credit") or 0), "card_on_file": bool(u.get("has_billing"))}


def instances() -> list:
    return call("GET", "/instances/", base=API_V1).get("instances", []) or []


def stop(iid: int):
    return call("PUT", f"/instances/{int(iid)}/", {"state": "stopped"})


def destroy(iid: int):
    return call("DELETE", f"/instances/{int(iid)}/")


def timestamp():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ---------------------------------------------------------------------------
# Launch. A Vast rental is one container on a Secure Cloud host, started from
# the same digest-pinned model image as a Nebius rental. Its start script pulls
# the pinned model on a private port, then serves it on loopback 11434 only.
# Nothing is published: the rental is reached through an SSH tunnel with a key
# made for this rental alone, exactly like a Nebius rental. The local guard
# process destroys the instance at the auto-stop time or when the client exits.

SERVE_PORT = 11434
PULL_PORT = 11435
OLLAMA_IMAGE = re.compile(r"ollama/ollama@sha256:[0-9a-f]{64}")
PINNED_IMAGE = re.compile(r"(?:[a-z0-9.-]+/)?[a-z0-9._-]+/[a-z0-9._-]+@sha256:[0-9a-f]{64}")
MODEL_TAG = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)?(?::[A-Za-z0-9._-]+)?")
ENV_NAME = re.compile(r"OLLAMA_[A-Z_]+")
HF_REPO = re.compile(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+")
HF_SUBDIR = re.compile(r"[A-Za-z0-9._-]+")
HF_REV = re.compile(r"[0-9a-f]{40}")
SHA256_RE = re.compile(r"[0-9a-f]{64}")
SAFE_FILE_RE = re.compile(r"(?:[\w-]+\.)+(?:gguf|json|safetensors|jinja)")
SAFE_ARG_RE = re.compile(r"[A-Za-z0-9_.:/=-]{1,128}")


def _pack_onstart(script: str, *, limit: int = 8192) -> str:
    packed = base64.b64encode(gzip.compress(script.encode("utf-8"), mtime=0)).decode("ascii")
    out = f"echo {packed} | base64 -d | gunzip > /root/tegpu-start.sh; nohup bash /root/tegpu-start.sh >/var/log/tegpu-start.log 2>&1 &"
    if len(out) > limit:
        raise VastError("Start script too long.")
    return out


def _deadline_trap(deadline_seconds: int | None) -> list[str]:
    if type(deadline_seconds) is int and deadline_seconds > 0:
        return [f"(sleep {int(deadline_seconds)}; kill -TERM -1 2>/dev/null || true) &"]
    return []


def _stage_helper_lines() -> list[str]:
    # Lightweight status responder on 127.0.0.1:11434 when python3 is present, so
    # install_model() displays live weights/loading progress during multi-minute pulls.
    return [
        "STAGE_FILE=/tmp/tegpu-stage; printf weights > $STAGE_FILE; SP=",
        'if command -v python3 >/dev/null 2>&1; then',
        '  python3 -c \'import http.server,json,pathlib\n'
        'class S(http.server.HTTPServer): allow_reuse_address=True\n'
        'class H(http.server.BaseHTTPRequestHandler):\n'
        ' def log_message(s,*a): pass\n'
        ' def do_GET(s):\n'
        '  st=pathlib.Path("/tmp/tegpu-stage").read_text().strip() if pathlib.Path("/tmp/tegpu-stage").exists() else "starting"\n'
        '  b=json.dumps({"stage":st}).encode()\n'
        '  s.send_response(200); s.send_header("Content-Type","application/json"); s.send_header("Content-Length",str(len(b))); s.end_headers(); s.wfile.write(b)\n'
        f'S(("127.0.0.1",{SERVE_PORT}),H).serve_forever()\' >/dev/null 2>&1 & SP=$!;',
        "fi",
        'stop_stage(){ [ -n "$SP" ] && kill "$SP" 2>/dev/null && wait "$SP" 2>/dev/null || true; SP=; }',
    ]


def onstart(tag, image, env, *, pin=None, deadline_seconds=None):
    """The container's start script for a pinned Ollama model. Settings come from the shared host rules."""
    if not OLLAMA_IMAGE.fullmatch(str(image or "")) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)?:[A-Za-z0-9._-]+", str(tag or "")):
        raise VastError("Vast launch requires a digest-pinned Ollama image and valid model tag. No GPU requested.")
    exports = []
    for k, v in (env or {}).items():
        if not ENV_NAME.fullmatch(k) or not re.fullmatch(r"[A-Za-z0-9_.:/-]{1,64}", str(v)):
            raise VastError("Unexpected model setting. No GPU requested.")
        exports.append(f"export {k}={shlex.quote(str(v))}")
    verify_lines = []
    if pin is not None:
        if (not isinstance(pin, (list, tuple)) or len(pin) != 3
                or not SHA256_RE.fullmatch(str(pin[1])) or type(pin[2]) is not int or pin[2] <= 0):
            raise VastError("Invalid pinned model digest. No GPU requested.")
        blob = f"/weights/blobs/sha256-{pin[1]}"
        verify_lines = [
            f'test -f {shlex.quote(blob)}',
            f'test "$(wc -c < {shlex.quote(blob)})" -eq {int(pin[2])}',
            f'echo "{pin[1]}  {blob}" | sha256sum -c - >>/var/log/tegpu-pull.log 2>&1',
        ]
    script = "\n".join([
        "set -e",
        *_deadline_trap(deadline_seconds),
        "export OLLAMA_MODELS=/weights OLLAMA_NOPRUNE=1",
        *exports,
        "mkdir -p /weights",
        *_stage_helper_lines(),
        "O=$(command -v ollama || echo /bin/ollama)",
        f"OLLAMA_HOST=127.0.0.1:{PULL_PORT} $O serve >/var/log/tegpu-pull.log 2>&1 &",
        "P=$!",
        f"for i in $(seq 120); do OLLAMA_HOST=127.0.0.1:{PULL_PORT} $O list >/dev/null 2>&1 && break; sleep 1; done",
        f"OLLAMA_HOST=127.0.0.1:{PULL_PORT} $O pull {shlex.quote(tag)} >>/var/log/tegpu-pull.log 2>&1",
        *verify_lines,
        "kill $P; wait $P || true",
        "printf loading > $STAGE_FILE; stop_stage",
        f"OLLAMA_HOST=127.0.0.1:{SERVE_PORT} nohup $O serve >/var/log/tegpu-serve.log 2>&1 &",
    ])
    return _pack_onstart(script, limit=4000)


def _validate_runtime_flags(flags) -> list[str]:
    tokens = [str(tok) for tok in flags]
    out = []
    seen_host = False
    seen_port = False
    i = 0
    while i < len(tokens):
        s = tokens[i]
        if not SAFE_ARG_RE.fullmatch(s):
            raise VastError("Unexpected runtime flag for Vast container. No GPU requested.")
        if s in ("--host", "-H"):
            if i + 1 >= len(tokens) or tokens[i + 1] != "127.0.0.1":
                raise VastError("Vast container runtime must bind strictly to 127.0.0.1. No GPU requested.")
            seen_host = True
            out.extend([shlex.quote(s), shlex.quote("127.0.0.1")])
            i += 2
            continue
        if s.startswith("--host="):
            if s != "--host=127.0.0.1":
                raise VastError("Vast container runtime must bind strictly to 127.0.0.1. No GPU requested.")
            seen_host = True
        if s == "--port":
            if i + 1 >= len(tokens) or tokens[i + 1] != str(SERVE_PORT):
                raise VastError(f"Vast container runtime must bind strictly to port {SERVE_PORT}. No GPU requested.")
            seen_port = True
            out.extend([shlex.quote(s), shlex.quote(str(SERVE_PORT))])
            i += 2
            continue
        if s.startswith("--port="):
            if s != f"--port={SERVE_PORT}":
                raise VastError(f"Vast container runtime must bind strictly to port {SERVE_PORT}. No GPU requested.")
            seen_port = True
        out.append(shlex.quote(s))
        i += 1
    if not seen_host or not seen_port:
        raise VastError("Vast container runtime requires explicit loopback --host 127.0.0.1 --port 11434. No GPU requested.")
    return out


# TESolo v3: the start script stays tiny (the Vast API limits onstart to 4,048 characters).
# Its first stage serves {"stage":"boot"} on loopback and accepts one POST /tegpu/boot over the
# SSH tunnel: the boot module plus its release spec, admitted only if the payload's SHA-256
# equals the digest written into this script. The boot module then runs the whole rental.
V3_STAGE0 = (
    "import hashlib,http.server,sys\n"
    "W=sys.argv[1]\n"
    "class H(http.server.BaseHTTPRequestHandler):\n"
    " def log_message(s,*a):pass\n"
    " def do_GET(s):\n"
    "  if s.path!='/v1/models':return s.send_error(404)\n"
    "  b=b'{\"stage\":\"boot\"}';s.send_response(200);s.send_header('Content-Type','application/json')\n"
    "  s.send_header('Content-Length',str(len(b)));s.end_headers();s.wfile.write(b)\n"
    " def do_POST(s):\n"
    "  n=s.headers.get_all('Content-Length') or ['0']\n"
    "  if s.path!='/tegpu/boot' or len(n)!=1 or not n[0].isdigit() or not 0<int(n[0])<1<<20:return s.send_error(400)\n"
    "  d=s.rfile.read(int(n[0]))\n"
    "  if hashlib.sha256(d).hexdigest()!=W:return s.send_error(400)\n"
    "  open('/opt/tegpu/boot.json','wb').write(d);s.send_response(204);s.end_headers();s.server.done=1\n"
    "S=http.server.HTTPServer(('127.0.0.1',11434),H);S.done=0\n"
    "while not S.done:S.handle_request()\n"
    "S.server_close()\n"
)
V3_UNPACK = (
    "import json;d=json.load(open('/opt/tegpu/boot.json'))\n"
    "open('/opt/tegpu/v3boot.py','w').write(d['boot']);json.dump(d['spec'],open('/opt/tegpu/release.json','w'))\n"
)


def v3_payload(spec, boot_source):
    """The exact bytes the renter's computer sends to the GPU, and their SHA-256."""
    if not isinstance(boot_source, str) or not boot_source.strip():
        raise VastError("TESolo v3 boot module missing. No GPU requested.")
    raw = json.dumps({"boot": boot_source, "spec": spec}, sort_keys=True, separators=(",", ":")).encode()
    return raw, hashlib.sha256(raw).hexdigest()


def onstart_v3(spec, boot_source, *, deadline_seconds=None):
    if not PINNED_IMAGE.fullmatch(str(spec.get("image") or "")) or spec.get("runner") != "tesolo-v3":
        raise VastError("TESolo v3 launch requires a digest-pinned image. No GPU requested.")
    _, digest = v3_payload(spec, boot_source)
    script = "\n".join([
        "set -e",
        *_deadline_trap(deadline_seconds),
        "mkdir -p /opt/tegpu /weights",
        "cat <<'TEGPU_STAGE0' >/opt/tegpu/stage0.py",
        V3_STAGE0.rstrip("\n"),
        "TEGPU_STAGE0",
        f"python3 -I /opt/tegpu/stage0.py {digest}",
        f"python3 -I -c {shlex.quote(V3_UNPACK)}",
        "exec python3 -I /opt/tegpu/v3boot.py serve /opt/tegpu/release.json /weights",
    ])
    return _pack_onstart(script, limit=4048)


def onstart_for_spec(spec, *, env=None, runtime_flags=None, deadline_seconds=None, boot_source=None):
    """Build a verified Vast Secure Cloud start script for Ollama, llama.cpp GGUF, or vLLM native models."""
    if not isinstance(spec, dict):
        raise VastError("Invalid model runtime specification. No GPU requested.")
    if spec.get("runner") == "tesolo-v3":
        return onstart_v3(spec, boot_source, deadline_seconds=deadline_seconds)
    image = str(spec.get("image") or "")
    tag = str(spec.get("tag") or "")
    if not PINNED_IMAGE.fullmatch(image) or not MODEL_TAG.fullmatch(tag):
        raise VastError("Vast launch requires a digest-pinned image and valid model tag. No GPU requested.")
    if "pin" in spec and spec.get("runner") != "llamacpp" and "revision" not in spec:
        return onstart(tag, image, env or {}, pin=spec.get("pin"), deadline_seconds=deadline_seconds)

    files = spec.get("files")
    if not isinstance(files, dict) or not files:
        raise VastError("Verified file manifest is required for Vast launch. No GPU requested.")

    if spec.get("runner") == "llamacpp":
        repo = str(spec.get("repo") or "")
        subdir = str(spec.get("subdir") or "")
        rev = str(spec.get("revision") or "")
        entry = str(spec.get("entry") or "")
        if (not HF_REPO.fullmatch(repo) or not HF_SUBDIR.fullmatch(subdir)
                or not HF_REV.fullmatch(rev) or ".." in repo or ".." in subdir
                or entry not in files or not SAFE_FILE_RE.fullmatch(entry)):
            raise VastError("Unsupported GGUF release metadata for Vast launch. No GPU requested.")
        base_url = f"https://huggingface.co/{repo}/resolve/{rev}/{subdir}/"
        dl_lines = []
        for fname, meta in files.items():
            if (not SAFE_FILE_RE.fullmatch(fname) or not isinstance(meta, (list, tuple))
                    or len(meta) != 2 or not SHA256_RE.fullmatch(str(meta[0]))
                    or type(meta[1]) is not int or meta[1] <= 0):
                raise VastError("Invalid GGUF file digest entry. No GPU requested.")
            url = base_url + fname
            dest = f"/weights/{fname}"
            dl_lines.append(
                f"dl_verify {shlex.quote(url)} {shlex.quote(dest)} {meta[0]} {int(meta[1])}"
            )
        safe_flags = _validate_runtime_flags(runtime_flags or [
            "-m", "/weights/" + entry, "--alias", tag, "--host", "127.0.0.1", "--port", str(SERVE_PORT),
            "-ngl", "all", "-fa", "on", "--jinja",
        ])
        script = "\n".join([
            "set -e",
            *_deadline_trap(deadline_seconds),
            "mkdir -p /weights",
            *_stage_helper_lines(),
            'dl_verify(){ u="$1"; d="$2"; h="$3"; sz="$4"; '
            'if command -v curl >/dev/null 2>&1; then '
            'curl -fsSL --retry 4 --retry-delay 2 -C - -o "$d.part" "$u"; '
            'else python3 -c "import sys,time,urllib.request; u,p=sys.argv[1],sys.argv[2]\n'
            'for a in range(4):\n'
            ' try:\n'
            '  with urllib.request.urlopen(u,timeout=60) as r, open(p,\'wb\') as o:\n'
            '   while c:=r.read(1048576): o.write(c)\n'
            '  break\n'
            ' except Exception:\n'
            '  if a==3: raise\n'
            '  time.sleep(2*(a+1))" "$u" "$d.part"; fi; '
            'test "$(wc -c < "$d.part")" -eq "$sz"; '
            'echo "$h  $d.part" | sha256sum -c -; mv -f "$d.part" "$d"; }',
            *dl_lines,
            "printf loading > $STAGE_FILE; stop_stage",
            "BIN=$(command -v llama-server || echo /app/llama-server)",
            f"nohup $BIN {' '.join(safe_flags)} >/var/log/tegpu-serve.log 2>&1 &",
        ])
        return _pack_onstart(script, limit=8192)

    if "revision" in spec:
        rev = str(spec.get("revision") or "")
        if not HF_REPO.fullmatch(tag) or not HF_REV.fullmatch(rev) or ".." in tag:
            raise VastError("Unsupported native release metadata for Vast launch. No GPU requested.")
        manifest_items = []
        for fname, meta in files.items():
            if (not SAFE_FILE_RE.fullmatch(fname) or not isinstance(meta, (list, tuple))
                    or len(meta) != 2 or not SHA256_RE.fullmatch(str(meta[0]))
                    or type(meta[1]) is not int or meta[1] <= 0):
                raise VastError("Invalid native file digest entry. No GPU requested.")
            manifest_items.append([fname, str(meta[0]), int(meta[1])])
        safe_flags = _validate_runtime_flags(runtime_flags or [
            "--model", "/weights", "--served-model-name", tag, "--host", "127.0.0.1", "--port", str(SERVE_PORT),
            "--load-format", "safetensors",
        ])
        manifest_json = json.dumps({"base": f"https://huggingface.co/{tag}/resolve/{rev}/", "files": manifest_items}, separators=(",", ":"))
        py_dl = (
            "import hashlib,json,pathlib,time,urllib.request; from concurrent.futures import ThreadPoolExecutor\n"
            "m=json.loads(pathlib.Path('/tmp/tegpu-files.json').read_text()); root=pathlib.Path('/weights'); root.mkdir(exist_ok=True)\n"
            "def f(e):\n"
            " n,d,sz=e; p=root/n; part=root/(n+'.part')\n"
            " for a in range(4):\n"
            "  try:\n"
            "   h=hashlib.sha256(); off=0\n"
            "   with urllib.request.urlopen(m['base']+n,timeout=60) as r, part.open('wb') as o:\n"
            "    while c:=r.read(1048576): off+=len(c); h.update(c); o.write(c)\n"
            "   assert off==sz and h.hexdigest()==d, n; part.replace(p); return\n"
            "  except Exception:\n"
            "   if a==3: raise\n"
            "   time.sleep(2*(a+1))\n"
            "with ThreadPoolExecutor(4) as pool: list(pool.map(f,m['files']))\n"
        )
        script = "\n".join([
            "set -e",
            *_deadline_trap(deadline_seconds),
            "export VLLM_NO_USAGE_STATS=1 DO_NOT_TRACK=1",
            "mkdir -p /weights",
            *_stage_helper_lines(),
            f"cat <<'TEGPU_EOF' >/tmp/tegpu-files.json\n{manifest_json}\nTEGPU_EOF",
            f"python3 -c {shlex.quote(py_dl)} >>/var/log/tegpu-pull.log 2>&1",
            "printf loading > $STAGE_FILE; stop_stage",
            f"nohup python3 -m vllm.entrypoints.openai.api_server {' '.join(safe_flags)} >/var/log/tegpu-serve.log 2>&1 &",
        ])
        return _pack_onstart(script, limit=8192)

    raise VastError("Unsupported model specification for Vast launch. No GPU requested.")


def create(oid, *, image, start, disk_gib, label, price, minutes=None, purpose=None, kind="serve", runtype="ssh_proxy"):
    """Accept exactly this offer. Refuse if Vast no longer lists it as a Secure Cloud offer at or below price.

    On a computer with a rental guard the server needs a lease first: time limit, spending limit, whole cost prepaid."""
    _EXACT_CACHE.pop(int(oid), None)
    o = exact_offer(oid)
    if o is None or not is_secure(o):
        raise VastError("This Vast Secure Cloud offer is no longer available. No GPU requested.")
    total = float(o["dph_base"]) + disk_hourly(o, disk_gib)
    if round(total, 7) > round(price, 7):
        raise VastError(f"The live Vast rate rose to USD {total:.4f}/h. No GPU requested.")
    if __package__:
        from . import tegpu_guard as guard
    else:
        import tegpu_guard as guard
    guard.request(label, rate=total, minutes=minutes, purpose=purpose, kind=kind)
    reply = call("PUT", f"/asks/{int(oid)}/", {
        "client_id": "me", "image": image, "disk": int(disk_gib), "label": label,
        "runtype": runtype, "onstart": start, "cancel_unavail": True, "target_state": "running",
    }, timeout=60)
    iid = reply.get("new_contract")
    if not reply.get("success", True) or type(iid) is not int or iid <= 0:
        raise VastError("Vast did not start the instance. No GPU requested.")
    return iid, total


def attach_key(iid, key):
    reply = call("POST", f"/instances/{int(iid)}/ssh/", {"ssh_key": key})
    if reply.get("success") is False:
        raise VastError("Vast did not accept the rental key.")


def reattach_key(iid, key):
    """Vast can lose a key that was added before the server was up: it stays on file and is never installed.
    Taking it off and adding it again while the server runs installs it within seconds."""
    mine = key.split()[1]
    rows = call("GET", f"/instances/{int(iid)}/ssh/").get("ssh_keys") or []
    for row in json.loads(rows) if isinstance(rows, str) else rows:
        if mine in str(row.get("public_key") or row.get("ssh_key") or row.get("key") or ""):
            call("DELETE", f"/instances/{int(iid)}/ssh/{int(row['id'])}/")
    attach_key(iid, key)


def ensure_key(folder, iid, addr, check=lambda: None, *, tries=8, pause=6):
    """Make sure the running server accepts this rental's key. True once it does; never raises for the server's sake."""
    host, _, port = addr.rpartition(":")
    for n in range(tries):
        check()
        try:
            done = subprocess.run(["ssh", "-F", os.devnull, "-T", "-p", port, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
                                   "-o", "ForwardAgent=no", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=accept-new", "-o", "LogLevel=ERROR",
                                   "-o", "UserKnownHostsFile=" + str(folder / "known_hosts"), "-i", str(folder / "key"), "root@" + host, "true"],
                                  stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=25)
        except subprocess.TimeoutExpired:
            continue
        if done.returncode == 0:
            return True
        if "Permission denied" in done.stderr and n in (1, 5):
            try:
                reattach_key(iid, (folder / "key.pub").read_text().strip())
            except (VastError, OSError, ValueError, KeyError):
                pass
        time.sleep(pause)
    return False


def instance(iid):
    """The instance record, or None once Vast no longer lists it."""
    try:
        reply = call("GET", f"/instances/{int(iid)}/")
    except VastError as e:
        if "404" in str(e):
            return None
        raise
    inst = reply.get("instances")
    if isinstance(inst, list):
        inst = next((i for i in inst if i.get("id") == int(iid)), None)
    return inst or None


def address(inst):
    host, port = inst.get("ssh_host"), inst.get("ssh_port")
    if not (isinstance(host, str) and re.fullmatch(r"ssh[0-9]+\.vast\.ai", host) and isinstance(port, int)):
        return None
    return f"{host}:{port}"


def wait_running(record, check, say=print):
    """Wait until the exact instance runs on its host. Fail fast on Vast's terminal states."""
    last = None
    while True:
        check()
        inst = instance(record["id"])
        if inst is None:
            raise VastError("The Vast instance is no longer listed.")
        if inst.get("label") not in (None, record["name"]) or not is_secure_instance(inst):
            raise VastError("Instance mismatch. Refusing to use a different instance.")
        state = str(inst.get("actual_status") or "")
        if state in ("exited", "unknown", "offline"):
            raise VastError("Vast reported that the GPU failed to start.")
        if state == "running" and address(inst):
            return address(inst)
        if state and state != last:
            last = state
            say(f"  Waiting for GPU ({state.upper()})…", flush=True)
        time.sleep(4)


def is_secure_instance(inst) -> bool:
    """Strictly verify the allocated Vast instance is on a Secure Cloud datacenter host (hosting_type == 1).

    Never default-allow when hosting_type is missing, None, boolean, string, or != 1.
    """
    return isinstance(inst, dict) and type(inst.get("hosting_type")) is int and inst.get("hosting_type") == SECURE_HOSTING_TYPE


def tunnel(folder, addr, port):
    host, _, ssh_port = addr.rpartition(":")
    if not re.fullmatch(r"ssh[0-9]+\.vast\.ai", host) or not ssh_port.isdigit():
        raise VastError("Unexpected Vast SSH address.")
    return subprocess.Popen(
        ["ssh", "-F", os.devnull, "-N", "-T", "-p", ssh_port,
         "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "IdentitiesOnly=yes",
         "-o", "ForwardAgent=no", "-o", "IdentityAgent=none", "-o", "ConnectTimeout=10",
         "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
         "-o", "StrictHostKeyChecking=accept-new", "-o", "UserKnownHostsFile=" + str(folder / "known_hosts"),
         "-i", str(folder / "key"), "-L", f"127.0.0.1:{port}:127.0.0.1:{SERVE_PORT}", "root@" + host],
        stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _lease(folder):
    return json.loads((folder / "lease.json").read_text())


def _save(folder, record):
    tmp = folder / ("receipt-" + os.urandom(6).hex())
    with tmp.open("x") as f:
        json.dump(record, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, folder / "lease.json")


def release(folder):
    """Destroy the exact instance and confirm Vast no longer lists it. Destroying ends all billing."""
    try:
        import fcntl
    except ImportError:
        fcntl = None
    with (folder / "release.lock").open("a") as lock:
        (fcntl.flock if fcntl else (lambda *a, **k: None))(lock, getattr(fcntl, 'LOCK_EX', 2))
        rec = _lease(folder)
        if rec["state"] == "released":
            print("  Release already verified · no further action needed")
            return
        iid = rec.get("id")
        if iid is None:
            iid = next((i.get("id") for i in instances() if i.get("label") == rec["name"]), None)
            if iid is None and (folder / "requested").exists() and time.time() - rec.get("requested_at", 0) < 120:
                raise VastError("Allocation unresolved. Retrying.")
        if iid is not None:
            rec.update(id=iid, state="releasing")
            _save(folder, rec)
            for attempt in range(3):
                try:
                    destroy(iid)
                    break
                except VastError:
                    if attempt == 2:
                        raise
                    time.sleep(3)
            for _ in range(40):
                if instance(iid) is None:
                    break
                time.sleep(3)
            else:
                raise VastError("Release pending. Verify the instance is gone in the Vast console.")
        rec["state"] = "released"
        _save(folder, rec)
        print("  Release verified · Vast instance destroyed")


def reap(folder):
    for attempt in range(20):
        try:
            release(folder)
            return
        except (OSError, ValueError, KeyError):
            if attempt == 19:
                raise
            time.sleep(15)

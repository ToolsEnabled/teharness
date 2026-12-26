"""Ephemeral GPU bootstrap. No user requests reach a model until the network handoff."""

import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor


ROOT = Path("/var/lib/tegpu-weights")
BOOT = Path("/opt/tegpu/v3boot.py")
RELEASE = Path("/opt/tegpu/release.json")
PINNED_IMAGE = r"(?:[a-z0-9.-]+/)?[a-z0-9._-]+/[a-z0-9._-]+@sha256:[0-9a-f]{64}"
ADDRESS = ("127.0.0.1", 11434)
REGISTRY = "https://registry.ollama.ai/v2/library/"
HUB = "https://huggingface.co/"
VLLM_PARSERS = {
    "qwen3": ("--reasoning-parser", "qwen3", "--tool-call-parser", "qwen3_coder"),
    "glm47": ("--kv-cache-dtype", "fp8", "--reasoning-parser", "glm47", "--tool-call-parser", "glm47"),
}
KV_TYPES = ("auto", "f16", "f8_e4m3", "q8_0", "q8_0/q4_0", "q4_0")
ENGRAM_MODES = ("auto", "cpu", "gpu")


def verify(value, expected):
    if value != expected:
        raise ValueError("Unexpected model content")


def transfer_blocks(response, remaining):
    """Bound slow streams even when they never trigger a socket timeout."""
    started = time.monotonic()
    count = 0
    while data := response.read1(1024**2):
        yield data
        remaining -= len(data)
        count += len(data)
        elapsed = time.monotonic() - started
        if elapsed >= 10:
            if remaining and count < elapsed * 2 * 1024**2:
                raise TimeoutError("Slow model transfer")
            started = time.monotonic()
            count = 0


def download(url, path, size, digest):
    """Resume interrupted transfers, hashing every byte before use."""
    if not re.fullmatch("[a-f0-9]{64}", digest) or size < 0:
        raise ValueError("Invalid file metadata")
    part = path.with_suffix(".partial")
    offset = 0
    check = hashlib.sha256()
    with part.open("wb") as output:
        failures = 0
        while True:
            before = offset
            try:
                request = urllib.request.Request(url)
                if offset:
                    request.add_header("Range", f"bytes={offset}-")
                with urllib.request.urlopen(request, timeout=20) as response:
                    verify(response.url.startswith("https://"), True)
                    if offset and response.status == 206:
                        verify(response.headers.get("Content-Range"), f"bytes {offset}-{size-1}/{size}")
                    else:
                        verify(response.status, 200)
                        output.seek(0)
                        output.truncate()
                        offset = 0
                        check = hashlib.sha256()
                    for data in transfer_blocks(response, size - offset):
                        offset += len(data)
                        if offset > size:
                            raise ValueError("Unexpected file size")
                        check.update(data)
                        output.write(data)
                    if offset == size:
                        break
            except (OSError, http.client.HTTPException):
                if failures >= 3 and offset - before < 64 * 1024**2:
                    raise
            # Renew the retry budget only after substantial forward progress.
            failures = 0 if offset - before >= 64 * 1024**2 else failures + 1
            if failures >= 4:
                break
            time.sleep(2 ** max(0, failures - 1))
    verify(offset, size)
    verify(check.hexdigest(), digest)
    part.replace(path)


def manifest(tag, pin):
    model, variant = tag.split(":")
    base = REGISTRY + model
    with urllib.request.urlopen(base + "/manifests/" + variant, timeout=30) as reply:
        raw = reply.read(1024 * 1024)
    verify(hashlib.sha256(raw).hexdigest(), pin[0])
    meta = json.loads(raw)
    layers = [meta["config"], *meta["layers"]]
    model_file, = [layer for layer in layers if layer["mediaType"].endswith(".model")]
    verify(model_file["digest"], "sha256:" + pin[1])
    verify(model_file["size"], pin[2])
    return base, raw, layers


def prepare_ollama(tag, pin, local):
    base, raw, layers = manifest(tag, pin)
    blobs = ROOT / "blobs"
    blobs.mkdir(exist_ok=True)
    for layer in layers:
        digest = layer["digest"].removeprefix("sha256:")
        path = blobs / ("sha256-" + digest)
        if local and digest == pin[1]:
            # The loopback upload has already been checked against this pin.
            verify(path.stat().st_size, pin[2])
            continue
        download(base + "/blobs/" + layer["digest"], path, layer["size"], digest)
    model, variant = tag.split(":")
    target = ROOT / "manifests/registry.ollama.ai/library" / model
    target.mkdir(parents=True, exist_ok=True)
    (target / variant).write_bytes(raw)


def prepare_native(spec):
    base = HUB + spec["tag"] + "/resolve/" + spec["revision"] + "/"

    def fetch(entry):
        name, (digest, size) = entry
        if not re.fullmatch(r"(?:[\w-]+\.)+(?:json|safetensors|jinja)", name):
            raise ValueError("Unsupported model file")
        download(base + name, ROOT / name, size, digest)

    with ThreadPoolExecutor(4) as pool:
        list(pool.map(fetch, spec["files"].items()))


def prepare_gguf(spec):
    repo = spec.get("repo", "")
    subdir = spec.get("subdir", "")
    revision = spec.get("revision", "")
    if (not re.fullmatch(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", repo)
            or not re.fullmatch(r"[A-Za-z0-9._-]+", subdir)
            or not re.fullmatch(r"[0-9a-f]{40}", revision)
            or ".." in repo or ".." in subdir):
        raise ValueError("Unsupported GGUF release metadata")
    base = HUB + repo + "/resolve/" + revision + "/" + subdir + "/"

    def fetch(entry):
        name, (digest, size) = entry
        if not re.fullmatch(r"(?:[\w-]+\.)+gguf", name):
            raise ValueError("Unsupported model file")
        download(base + name, ROOT / name, size, digest)

    with ThreadPoolExecutor(4) as pool:
        list(pool.map(fetch, spec["files"].items()))


def personal_blob(spec):
    """Only a fixed, digest-addressed blob can enter the personal model container."""
    digest, size = spec.get("sha256"), spec.get("bytes")
    if (spec.get("personal") is not True or spec.get("upload") is not True
            or "pin" in spec or "revision" in spec
            or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)
            or type(size) is not int or not 24 <= size <= 80 * 1024**3
            or spec.get("tag") != "personal-" + digest + ":latest"
            or not re.fullmatch(r"ollama/ollama@sha256:[0-9a-f]{64}", spec.get("image", ""))):
        raise ValueError("Invalid personal GGUF request")
    return ROOT / "blobs" / ("sha256-" + digest)


def import_personal(spec):
    """Import the verified, read-only local GGUF through the loopback API."""
    personal_blob(spec)
    data = {"model": spec["tag"], "files": {"weights.gguf": "sha256:" + spec["sha256"]}, "stream": False}
    connection = http.client.HTTPConnection(*ADDRESS, timeout=900)
    try:
        connection.request("POST", "/api/create", json.dumps(data).encode(), {"Content-Type": "application/json"})
        with connection.getresponse() as response:
            verify(response.status, 200)
            result = json.loads(response.read(65536))
            verify(result.get("status"), "success")
    finally:
        connection.close()


def tuning_settings(spec):
    """Validate optional allowlisted KV cache precision, memory placement and MoE offload."""
    settings = spec.get("settings", {})
    if not isinstance(settings, dict):
        raise ValueError("Expected rental settings")
    kv_type = settings.get("kv_type", "auto")
    if not isinstance(kv_type, str) or kv_type not in KV_TYPES:
        raise ValueError("Expected an approved kv_type")
    engram = settings.get("engram", "auto")
    if not isinstance(engram, str) or engram not in ENGRAM_MODES:
        raise ValueError("Expected an approved engram mode")
    n_cpu_moe = settings.get("n_cpu_moe", 0)
    if type(n_cpu_moe) is not int or not 0 <= n_cpu_moe <= 64:
        raise ValueError("Expected an approved n_cpu_moe")
    moe_cache_mib = settings.get("moe_cache_mib", 0)
    if type(moe_cache_mib) is not int or not 0 <= moe_cache_mib <= 65536:
        raise ValueError("Expected an approved moe_cache_mib")
    return kv_type, engram, n_cpu_moe, moe_cache_mib


def serving_settings(spec):
    """Validate request concurrency, token context and allowlisted fine-tune options."""
    settings = spec.get("settings", {})
    if not isinstance(settings, dict):
        raise ValueError("Expected rental settings")
    for key in ("slots", "context"):
        if key in settings and (type(settings[key]) is not int or not 0 < settings[key] < 2**63):
            raise ValueError(f"Expected a positive integer for {key}")
    tuning_settings(spec)
    return settings.get("slots"), settings.get("context")


def _vllm_parser_flags(base_flags, kv_type):
    flags = list(base_flags)
    if kv_type not in ("f8_e4m3", "f16"):
        return flags
    dtype = "fp8" if kv_type == "f8_e4m3" else "auto"
    if "--kv-cache-dtype" in flags:
        idx = flags.index("--kv-cache-dtype")
        flags[idx + 1] = dtype
        return flags
    return ["--kv-cache-dtype", dtype, *flags]


def command(spec):
    slots, context = serving_settings(spec)
    kv_type, engram, n_cpu_moe, moe_cache_mib = tuning_settings(spec)
    # Bridge networking allows outgoing connections. The API stays on loopback
    # inside the container. The SSH relay joins that namespace without publishing ports.
    args = [
        "docker", "run", "-d", "--name", "tegpu-model", "--gpus", "all",
        "--network=bridge", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--mount", f"type=bind,src={ROOT},dst=/weights,readonly",
    ]
    models = "/weights"
    if spec.get("personal"):
        blob = personal_blob(spec)
        # Runtime-created metadata stays in this disposable container. Both
        # names of the weight file are read-only, including its blob-store path.
        models = "/models"
        args.extend(["--mount", f"type=bind,src={blob},dst={models}/blobs/{blob.name},readonly"])
    if spec.get("runner") == "tesolo-v3":
        if not re.fullmatch(PINNED_IMAGE, spec.get("image", "")):
            raise ValueError("Invalid TESolo v3 runtime request")
        return args + [
            "--mount", f"type=bind,src={BOOT},dst=/opt/tegpu/v3boot.py,readonly",
            "--mount", f"type=bind,src={RELEASE},dst=/opt/tegpu/release.json,readonly",
            spec["image"], "python3", "-I", "/opt/tegpu/v3boot.py", "run", "/opt/tegpu/release.json", "/weights",
        ]
    if spec.get("runner") == "llamacpp":
        entry = spec.get("entry", "")
        files = spec.get("files")
        if (not isinstance(entry, str) or not isinstance(files, dict) or entry not in files
                or not re.fullmatch(r"(?:[\w-]+\.)+gguf", entry)
                or not re.fullmatch(r"(?:[a-z0-9.-]+/)?[a-z0-9._-]+/[a-z0-9._-]+@sha256:[0-9a-f]{64}", spec.get("image", ""))):
            raise ValueError("Invalid GGUF runtime request")
        llama_cmd = args + [
            "--shm-size=4g", spec["image"],
            "-m", "/weights/" + entry,
            "--alias", spec["tag"], "--host", ADDRESS[0], "--port", str(ADDRESS[1]),
            "-ngl", "all", "-fa", "on", "--jinja",
            "-np", str(slots or 1), "-c", str(context or 65536),
            "--kv-unified",
        ]
        if engram == "gpu":
            llama_cmd.append("--no-mmap")
        elif spec.get("lazy_engram") is True:
            llama_cmd.extend([
                "--load-mode", "mmap", "--lazy-mode", "on",
                "-ot", "per_layer_token_embd.weight=CPU",
            ])
        else:
            llama_cmd.extend(["--lazy-mode", "auto"])
        if n_cpu_moe > 0:
            llama_cmd.extend(["-ncmoe", str(n_cpu_moe)])
            if moe_cache_mib > 0:
                llama_cmd.extend(["--moe-cache-mib", str(moe_cache_mib)])
        if kv_type != "auto":
            tk, tv = kv_type.split("/", 1) if "/" in kv_type else (kv_type, kv_type)
            llama_cmd.extend(["-ctk", tk, "-ctv", tv])
        return llama_cmd
    if "revision" in spec:
        parser_flags = VLLM_PARSERS.get(spec.get("parser", "qwen3"))
        if parser_flags is None:
            raise ValueError("Unsupported parser profile")
        resolved_flags = _vllm_parser_flags(parser_flags, kv_type)
        return args + [
            "--shm-size=4g", "-e", "VLLM_NO_USAGE_STATS=1",
            "-e", "DO_NOT_TRACK=1", spec["image"], "--model", "/weights",
            "--served-model-name", spec["tag"], "--host", ADDRESS[0], "--port", str(ADDRESS[1]),
            "--load-format", "safetensors", "--max-model-len", str(context or 65536),
            "--gpu-memory-utilization", "0.88", "--max-num-seqs", str(slots or 1),
            "--enable-auto-tool-choice", *resolved_flags,
        ]
    if slots is not None:
        args.extend(["-e", f"OLLAMA_NUM_PARALLEL={slots}"])
    if context is not None:
        args.extend(["-e", f"OLLAMA_CONTEXT_LENGTH={context}"])
    if kv_type in ("f16", "q8_0", "q4_0"):
        args.extend(["-e", "OLLAMA_FLASH_ATTENTION=1", "-e", f"OLLAMA_KV_CACHE_TYPE={kv_type}"])
    return args + [
        "-e", "OLLAMA_HOST=127.0.0.1:11434", "-e", "OLLAMA_MODELS=" + models,
        "-e", "OLLAMA_NOPRUNE=1", spec["image"],
    ]


def v3boot():
    raise RuntimeError("Private v3 runtime is not included in this public release.")



def output(*args):
    return subprocess.check_output(args, text=True, timeout=15).strip()


def server_ready(spec):
    if spec.get("runner") in ("llamacpp", "tesolo-v3"):
        conn = http.client.HTTPConnection(*ADDRESS, timeout=2)
        try:
            conn.request("GET", "/health")
            resp = conn.getresponse()
            resp.read(4096)
            return resp.status == 200
        except (OSError, http.client.HTTPException):
            return False
        finally:
            conn.close()
    try:
        with socket.create_connection(ADDRESS, timeout=2):
            return True
    except OSError:
        return False


def start(spec, state):
    try:
        state["stage"] = "weights"
        launch = command(spec)
        if spec.get("personal"):
            blob = personal_blob(spec)
            verify(blob.stat().st_size, spec["bytes"])
            verify(blob.stat().st_mode & 0o222, 0)
        elif spec.get("runner") == "llamacpp":
            prepare_gguf(spec)
        elif spec.get("runner") == "tesolo-v3":
            v3boot().fetch(spec, ROOT, state["tokens"], state)
        elif "revision" in spec:
            prepare_native(spec)
        else:
            prepare_ollama(spec["tag"], spec["pin"], spec["upload"])
        state["stage"] = "runtime"
        container = subprocess.check_output(launch, text=True, timeout=1200).strip()
        verify(output("docker", "inspect", "-f", "{{.HostConfig.NetworkMode}}", container), "bridge")
        if spec.get("personal"):
            mounts = json.loads(output("docker", "inspect", "-f", "{{json .Mounts}}", container))
            verify(any(m.get("Source") == str(blob) and m.get("Destination") == "/models/blobs/" + blob.name
                       and m.get("RW") is False for m in mounts), True)
        pid = int(output("docker", "inspect", "-f", "{{.State.Pid}}", container))
        if pid < 2:
            raise ValueError("No running model service")
        state["stage"] = "loading"
        with open(f"/proc/{pid}/ns/net", "rb") as namespace:
            if os.fstat(namespace.fileno()).st_ino == os.stat("/proc/self/ns/net").st_ino:
                raise ValueError("Expected a separate container network namespace")
            os.setns(namespace.fileno(), 0)
            for _ in range(450):
                if server_ready(spec):
                    break
                if output("docker", "inspect", "-f", "{{.State.Running}}", container) != "true":
                    raise RuntimeError("Model server exited")
                time.sleep(2)
            else:
                raise RuntimeError("Startup timed out")
            if spec.get("personal"):
                state["stage"] = "importing"
                import_personal(spec)
            state["namespace"] = os.dup(namespace.fileno())
    except Exception as error:
        print("Model startup failed", state["stage"], type(error).__name__, flush=True)
        state["stage"] = "failed"


class Setup(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/v1/models":
            return self.send_error(404)
        status = {"stage": self.server.state["stage"]}
        if status["stage"] == "upload" and self.server.spec.get("personal"):
            status.update(sha256=self.server.spec["sha256"], bytes=self.server.spec["bytes"])
        raw = json.dumps(status).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        if self.server.spec.get("runner") == "tesolo-v3":
            return self.server.state["tokens"].accept(self)
        if self.server.state["stage"] != "upload":
            return self.send_error(409)
        spec = self.server.spec
        if spec.get("personal"):
            path = personal_blob(spec)
            digest, size = spec["sha256"], spec["bytes"]
        else:
            _, digest, size = spec["pin"]
            path = ROOT / "blobs" / ("sha256-" + digest)
        if (self.path != "/api/blobs/sha256:" + digest
                or self.headers.get_all("Content-Length") != [str(size)] or "Transfer-Encoding" in self.headers):
            return self.send_error(400)
        self.connection.settimeout(120)
        path.parent.mkdir(exist_ok=True)
        check = hashlib.sha256()
        partial = path.with_suffix(".partial")
        with partial.open("wb") as out:
            while size:
                data = self.rfile.read(min(size, 4 * 1024**2))
                if not data:
                    return
                check.update(data)
                out.write(data)
                size -= len(data)
        if check.hexdigest() != digest:
            self.server.state["stage"] = "failed"
            return self.send_error(400)
        partial.chmod(0o444)
        partial.replace(path)
        self.server.state["stage"] = "starting"
        self.send_response(201)
        self.end_headers()


def handoff(listener, namespace):
    """Relay the VM loopback listener to the container loopback on its own network."""
    os.setns(namespace, 0)
    os.close(namespace)
    os.setgroups([])
    os.setgid(65534)
    os.setuid(65534)
    os.dup2(listener.fileno(), 3)
    os.set_inheritable(3, True)
    proxy = "/usr/lib/systemd/systemd-socket-proxyd"
    if os.name == "nt":
        raise RuntimeError("Container namespace handoff requires Linux.")
    getattr(os, "execve")(proxy, [proxy, "127.0.0.1:11434"], {"LISTEN_PID": str(os.getpid()), "LISTEN_FDS": "1"})


def main(spec):
    if spec.get("personal"):
        personal_blob(spec)
    ROOT.mkdir(mode=0o755, parents=True, exist_ok=True)
    with http.server.HTTPServer(ADDRESS, Setup) as server:
        server.timeout = 0.25
        server.spec = spec
        server.state = state = {"stage": "upload" if spec["upload"] else "starting"}
        if spec.get("runner") == "tesolo-v3":
            boot = v3boot()
            state["tokens"] = boot.Tokens(state)
            state["tokens"].accept = lambda handler: boot.accept_token(handler, state, state["tokens"])
        # Keep the status endpoint responsive on invalid settings. Never ask
        # the user to upload a model for a configuration we cannot start.
        try:
            serving_settings(spec)
        except ValueError as error:
            print("Model startup failed", error, flush=True)
            state["stage"] = "failed"
        while state["stage"] == "upload":
            server.handle_request()
        if state["stage"] == "starting":
            worker = threading.Thread(target=start, args=(spec, state))
            worker.start()
        while "namespace" not in state:
            server.handle_request()
        worker.join()
        handoff(server.socket, state["namespace"])


if __name__ == "__main__":
    main(json.loads(Path(sys.argv[1]).read_text()))

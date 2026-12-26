"""Check pinned metadata and small config files against the original sources. No GPU."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import sys
from urllib.request import urlopen

sys.path.insert(0, str((Path(__file__).resolve().parents[2] / "instance-manager")))
from cli import tegpu_host as host, tegpu_rent as rental


def fetch(url, digest=None):
    limit = 24 * 1024**2
    with urlopen(url, timeout=30) as response:
        raw = response.read(limit)
    if len(raw) >= limit:
        raise ValueError("Unexpectedly large registry metadata")
    if digest:
        host.verify(hashlib.sha256(raw).hexdigest(), digest)
    return json.loads(raw)


def check_native(tag):
    rel = rental.NATIVE_RELEASES[tag]
    revision = rel["revision"]
    files = rel["files"]
    base = host.HUB + tag + "/resolve/" + revision + "/"
    meta = fetch(host.HUB + "api/models/" + tag + "/revision/" + revision + "?blobs=true")
    host.verify(meta["sha"], revision)
    sources = {f["rfilename"]: f for f in meta["siblings"]}
    for name, (digest, size) in files.items():
        source = sources[name]
        host.verify(source["size"], size)
        if "lfs" in source:
            host.verify(source["lfs"]["sha256"], digest)
        elif name.endswith((".json", ".jinja")):
            raw = urlopen(base + name, timeout=30).read(24 * 1024**2)
            host.verify(len(raw), size)
            host.verify(hashlib.sha256(raw).hexdigest(), digest)
        else:
            raise ValueError("Missing weight fingerprint")
    index = "model.safetensors.index.json"
    shards = set(fetch(base + index, files[index][0])["weight_map"].values())
    host.verify(shards, {key for key in files if key.endswith(".safetensors")})
    return sum(size for _, size in files.values()), revision


def check_gguf(tag):
    rel = rental.GGUF_RELEASES[tag]
    revision = rel["revision"]
    repo = rel["repo"]
    subdir = rel["subdir"]
    files = rel["files"]
    meta = fetch(host.HUB + "api/models/" + repo + "/revision/" + revision + "?blobs=true")
    host.verify(meta["sha"], revision)
    sources = {f["rfilename"]: f for f in meta["siblings"]}
    host.verify(rel["entry"] in files, True)
    for name, (digest, size) in files.items():
        source = sources[f"{subdir}/{name}"]
        host.verify(source["size"], size)
        if "lfs" not in source:
            raise ValueError("Missing GGUF LFS fingerprint")
        host.verify(source["lfs"]["sha256"], digest)
    return sum(size for _, size in files.values()), revision


def check_ghcr(image, tag_name):
    repo_full, digest = image.split("@")
    _, repo = repo_full.split("/", 1)
    token = fetch(f"https://ghcr.io/token?scope=repository:{repo}:pull")["token"]
    from urllib.request import Request
    req = Request(
        f"https://ghcr.io/v2/{repo}/manifests/{digest}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json",
        },
    )
    with urlopen(req, timeout=30) as response:
        host.verify(response.headers.get("Docker-Content-Digest"), digest)
        index = json.loads(response.read(2 * 1024**2))
    if not any(m.get("platform", {}).get("architecture") == "amd64" and m.get("platform", {}).get("os") == "linux"
               for m in index.get("manifests", [])):
        raise ValueError("Missing Linux amd64 llama.cpp image")
    return repo_full, tag_name, digest[:19]


def version(text):
    return tuple(map(int, text.split(".")))


def check(entry):
    tag, _, _, gb, _ = entry
    if tag in rental.NATIVE_RELEASES:
        size, pin = check_native(tag)
    elif tag in rental.GGUF_RELEASES:
        size, pin = check_gguf(tag)
    else:
        pin = rental.PINS[tag][0]
        base, _, layers = host.manifest(tag, rental.PINS[tag])
        digest = layers[0]["digest"]
        config = fetch(base + "/blobs/" + digest, digest.removeprefix("sha256:"))
        size = sum(layer["size"] for layer in layers)
        if (config.get("os", "linux") != "linux" or config.get("architecture", "amd64") != "amd64"
                or config.get("model_format") != "gguf"
                or version(config.get("requires", "0")) > version("0.40.22")):
            raise ValueError(f"{tag} needs a Linux runtime review")
    if abs(size / 1e9 - gb) > 0.1 or size > (rental.disk_size(tag) - 25) * 1024**3:
        raise ValueError(f"{tag} needs a download or storage review")
    return f"{tag}  {size / 1e9:.2f} GB  {pin[:12]}"


if __name__ == "__main__":
    for image, release in [(rental.IMAGE, "0.40.22"), (rental.NATIVE_IMAGE, "v0.35.0")]:
        name, digest = image.split("@")
        tag = fetch(f"https://hub.docker.com/v2/repositories/{name}/tags/{release}")
        host.verify(digest, tag["digest"])
        if not any(i["architecture"] == "amd64" and i["os"] == "linux" for i in tag["images"]):
            sys.exit("Missing Linux runtime image")
        print(name, release, digest[:19])
    print(*check_ghcr(rental.LLAMACPP_IMAGE, "server-cuda"))
    for tag, pin in rental.provider.TRIAL_PINS.items():
        host.manifest(tag, pin)
    with ThreadPoolExecutor(4) as pool:
        for row in pool.map(check, rental.CATALOG):
            print(row)

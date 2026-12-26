"""Offline provider and GPU fixture. Invoked with a PATH containing only test executables."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

import base64
import gzip
import hashlib
import json
import os
import time
from pathlib import Path
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

root = Path.home()
args = sys.argv[1:]


def arg(flag):
    return args[args.index(flag) + 1]


def record(event):
    with (root / "history").open("a") as stream:
        print(event, file=stream)


def disconnect(case):
    switch = root / case
    if switch.exists():
        switch.rename(root / (case + ".done"))
        record(case)
        os._exit(1)


def provider():
    key = " ".join(args[:3])
    profile = root / "expected-profile"
    if profile.exists():
        assert arg("--profile") == profile.read_text()
    if key == "iam v2 tenant":
        return [{"metadata": {"id": "tenant"}}]
    if key == "iam v2 project":
        return [
            {
                "metadata": {"id": "prj", "parent_id": "tenant"},
                "spec": {"region": "eu-north1"},
                "status": {"project_state": "ACTIVE"},
            }
        ]
    if key == "capacity resource-advice list":
        record("CAPACITY")
        return [
            dict(
                spec=dict(
                    region="eu-north1",
                    compute_instance=dict(
                        platform="gpu-" + name + "-sxm",
                        gpu_memory_gigabytes=vram,
                        preset=dict(
                            name=f"1gpu-{cpu}vcpu-{ram}gb", resources={"gpu_count": 1}
                        ),
                    ),
                ),
                status=dict(
                    on_demand=dict(available=5, data_state="DATA_STATE_FRESH"),
                    **(
                        dict(preemptible=dict(available=5, data_state="DATA_STATE_FRESH"))
                        if (root / "spot").exists()
                        else {}
                    ),
                ),
            )
            for name, vram, cpu, ram in (
                [("h200", 141, 16, 200)] if ((root / "flash").exists() or (root / "nano").exists())
                else [("h100", 80, 16, 200), ("l40s", 48, 8, 32)]
            )
        ]
    if key == "billing v1alpha1 spot-price":
        return [
            {
                "region": "eu-north1",
                "compute_instance": {"platform": "gpu-h100-sxm"},
                "points": [{"price": {"value": "1.35"}}, {"price": {"value": "1.95"}}],
            }
        ]
    if key == "billing v1alpha1 calculator":
        value = 1.39
        if "--resource-spec-compute-instance-spec-preemptible-on-preemption" in args:
            value = 0.89
        if "disk" in args[4]:
            size = arg("--resource-spec-compute-disk-spec-size-gibibytes")
            assert size in ("100", "160")
            value = 0.07 if size == "160" else 0.01
            if ((root / "flash").exists() or (root / "nano").exists()):
                record("PRICE " + size)
        if (root / "reprice").exists() and (root / "history").read_text().count(
            "CAPACITY"
        ) > 1:
            value += 2.33
        return {"hourly_cost": {"general": {"total": {"cost": value}}}}
    if key == "vpc subnet list":
        return [{"metadata": {"name": "subnet", "id": "subnet-qa", "parent_id": "prj"}}]
    vm = root / "fixture.json"
    if key == "compute instance create":
        assert not vm.exists()
        assert arg("--parent-id") == "prj"
        assert arg("--boot-disk-managed-disk-size-gibibytes") == ("160" if ((root / "flash").exists() or (root / "nano").exists()) else "100")
        data = json.loads(arg("--cloud-init-user-data").split("\n", 1)[1])
        host, spec = [gzip.decompress(base64.b64decode(item["content"])).decode()
                      for item in data["write_files"]]
        assert "--network=bridge" in host and "os.setns" in host
        assert "HF_HUB_OFFLINE" not in host and "OLLAMA_NO_CLOUD" not in host
        assert "poweroff" in data["runcmd"][0][-1]
        assert "sha256:" in json.loads(spec)["image"]
        if json.loads(spec).get("personal"):
            private = json.loads(spec)
            if "settings" in private:
                settings = private.pop("settings")
                assert set(settings) == {"slots", "context"}
                assert all(type(v) is int and 0 < v <= 2**53 - 1 for v in settings.values())
            assert set(private) == {"tag", "personal", "image", "sha256", "bytes", "upload"}
            assert private["tag"] == "personal-" + private["sha256"] + ":latest"
            assert private["upload"] and "--network=bridge" in host
            assert "readonly" in host and '"/api/create"' in host
        (root / "spec.json").write_text(spec)
        assert "profile" not in arg("--cloud-init-user-data")
        assert arg("--network-interfaces")
        if (root / "spot").exists():
            assert "--on-demand" not in args and "--follows-spot-price" not in args
            assert arg("--preemptible-on-preemption") == "stop"
            assert arg("--spot-pricing-policy-id") == "policy-qa"
        else:
            assert "--on-demand" in args
        record("CREATE " + arg("--resources-preset"))
        vm.write_text(
            json.dumps(
                {
                    "metadata": {
                        "parent_id": "prj",
                        "name": arg("--name"),
                        "id": "test-vm",
                        "labels": {"tegpu": arg("--labels").split("=")[1]},
                    },
                    "status": {
                        "state": "running",
                        "network_interfaces": [
                            {"public_ip_address": {"address": "8.8.8.8"}}
                        ],
                    },
                }
            )
        )
        return {"ok": True}
    if key == "compute instance list":
        if (root / "status-drop").is_file():
            (root / "status-drop").rename(root / "status-drop.done")
            record("STATUS-DROP")
            print("connection reset", file=sys.stderr)
            sys.exit(1)
        if vm.exists():
            current_vm = json.loads(vm.read_text())
            startup = root / "proto3-startup"
            if startup.is_file():
                steps = json.loads(startup.read_text())
                if steps:
                    step = steps.pop(0)
                    startup.write_text(json.dumps(steps))
                    record("POLL " + step)
                    if step == "no-status":
                        current_vm.pop("status", None)
                    elif step == "reconciling-no-state":
                        current_vm["status"] = {"reconciling": True}
                    elif step == "creating":
                        current_vm["status"] = {"state": "CREATING", "reconciling": True}
                    elif step == "stopped-reconciling":
                        current_vm["status"] = {"state": "STOPPED", "reconciling": True}
                    return [current_vm]
            if (root / "preempt-now").is_file():
                current_vm["status"]["state"] = "STOPPED"
                current_vm["status"]["network_interfaces"] = [{}]
            return [current_vm]
        return []
    if key == "billing pricing-policy list":
        pol = root / "policy.json"
        return [json.loads(pol.read_text())] if pol.exists() else []
    if key == "billing pricing-policy create":
        pol = root / "policy.json"
        assert not pol.exists()
        assert arg("--parent-id") == "prj"
        max_p = float(arg("--pricing-max-price-v1-max-price"))
        assert 0.89 <= max_p < 1.39
        record("POLICY_CREATE " + arg("--pricing-max-price-v1-max-price"))
        obj = {
            "metadata": {
                "id": "policy-qa",
                "name": arg("--name"),
                "parent_id": "prj",
                "labels": {"tegpu": arg("--labels").split("=")[1]},
            }
        }
        pol.write_text(json.dumps(obj))
        return obj
    if key == "billing pricing-policy delete":
        pol = root / "policy.json"
        assert arg("--id") == "policy-qa" and pol.exists()
        record("POLICY_DELETE")
        pol.unlink()
        return {"ok": True}
    if key == "compute instance delete":
        assert arg("--id") == "test-vm" and vm.exists()
        record("RELEASE")
        vm.rename(root / "released.json")
        return {"ok": True}
    if key == "compute disk list":
        record("VERIFY")
        return []
    raise AssertionError(key)


def tunnel():
    # The placeholder public IP above is used only to test the local SSH argument.
    # This fixture has no outward requests. Its only socket is on localhost.
    assert "ForwardAgent=no" in args and "IdentityAgent=none" in args
    assert args[-1] == "tegpu@8.8.8.8"
    bind, port, target, remote = arg("-L").split(":")
    assert bind == target == "127.0.0.1" and remote == "11434"

    class GPU(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, data, code=200):
            raw = json.dumps(data).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            spec = json.loads((root / "spec.json").read_text())
            name = spec["tag"]
            if self.path == "/v1/models":
                if spec["upload"] and not (root / "digest").exists():
                    if spec.get("personal"):
                        digest = "0"*64 if (root / "wrong-request").exists() else spec["sha256"]
                        return self.reply({"stage":"upload","sha256":digest,"bytes":spec["bytes"]})
                    return self.reply({"stage": "upload"})
                if (root / "drop-pull").exists() and not (root / "booted").exists():
                    # The first connection poll reaches the bootstrap listener.
                    (root / "booted").touch()
                    return self.reply({"stage": "starting"})
                if not (root / "model").exists():
                    if spec["upload"]:
                        if (root / "drop-upload.done").exists():
                            record("FOUND")
                        record("IMPORT")
                    else:
                        record("PULL")
                    disconnect("drop-pull")
                    (root / "model").write_text(name)
                if (root / "reject").exists():
                    return self.reply({"stage": "failed"})
                return self.reply({"data": [{"id": "different" if (root / "wrong-id").exists() else name}]})
            if self.path == "/api/tags":
                digest = hashlib.sha256(b"local manifest").hexdigest() if spec.get("personal") else spec["pin"][0]
                if (root / "corrupt").exists():
                    digest = "0" * 64
                return self.reply({"models": [{"name": name, "digest": digest}]})
            assert self.path == "/api/ps"
            if (root / "slow-recovery").exists():
                record("STALLED")
                time.sleep(18)
            if not (root / "loaded").is_file():
                return self.reply({"models": []})
            name = (root / "model").read_text()
            self.reply({"models": [{"model": name, "size_vram": 123}]})

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path.startswith("/api/blobs/"):
                digest = "sha256:" + hashlib.sha256(raw).hexdigest()
                assert self.path == "/api/blobs/" + digest
                spec = json.loads((root / "spec.json").read_text())
                if spec.get("personal"):
                    assert digest == "sha256:" + spec["sha256"] and len(raw) == spec["bytes"]
                    assert raw.startswith(b"GGUF")
                (root / "digest").write_text(digest)
                record("UPLOAD " + str(len(raw)))
                disconnect("drop-upload")
                return self.reply({}, 201)
            body = json.loads(raw)
            assert body["model"] == (root / "model").read_text()
            if self.path == "/api/show":
                digest = (root / "digest").read_text().split(":")[1]
                if (root / "wrong-source").exists():
                    digest = "0"*64
                record("SOURCE")
                return self.reply({"modelfile": "# generated\nFROM /models/blobs/sha256-" + digest + "\n"})
            if self.path == "/api/generate":
                disconnect("drop-load")
                (root / "loaded").touch()
                return self.reply({"done": True})
            assert self.path == "/v1/chat/completions"
            if "tools" not in body:
                record("CHAT")
                return self.reply({"choices":[{"message":{"content":"OK"}}]})
            assert body["tools"][0]["function"]["name"] == "read_project"
            record("PROBE")
            if (root / "unsupported-tools").exists():
                return self.reply({},400)
            function = dict(name="read_project",arguments=json.dumps({"folder": "demo"}))
            if (root / "bad-tool").exists():
                function["name"] = "unrelated"
            tool = dict(type="function", function=function)
            self.reply({"choices": [{"message": {"tool_calls": [tool]}}]})

    record("TUNNEL")
    (root / "test-port").write_text(port)
    (root / "test-ssh").write_text(str(os.getpid()))
    if (root / "offline").exists():
        record("OFFLINE")
        return
    ThreadingHTTPServer((bind, int(port)), GPU).serve_forever()


if __name__ == "__main__":
    binary = Path(sys.argv[0]).name
    if binary == "nebius":
        print(json.dumps(provider()))
    elif binary == "ssh-keygen":
        Path(arg("-f") + ".pub").write_text("fixture")
    elif binary == "ssh":
        tunnel()
    else:
        raise AssertionError(binary)

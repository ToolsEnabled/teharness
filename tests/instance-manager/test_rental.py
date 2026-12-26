"""Exercise the same CLI bundle as the public website without renting a GPU."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import os
os.environ["TEGPU_VAST"] = "0"  # Nebius-only checks; Vast rows are covered by test_vast_rows.py

import base64
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
import unittest

try:
    import pexpect
except ImportError:
    pexpect = None


def personal_gguf(*, version=3, shards=1, size=65536, offset=0):
    """Single synthetic tensor, no actual model weights."""
    def text(value):
        return struct.pack("<Q",len(value)) + value

    header = (b"GGUF" + struct.pack("<IQQ",version,1,4)
              + text(b"general.architecture") + struct.pack("<I",8) + text(b"test")
              + text(b"general.type") + struct.pack("<I",8) + text(b"model")
              + text(b"tokenizer.ggml.tokens") + struct.pack("<IIQ",9,8,2) + text(b"a") + text(b"b")
              + text(b"split.count") + struct.pack("<IH",2,shards)
              + text(b"test.weight") + struct.pack("<IQIQ",1,size,0,offset))
    return header + bytes(-len(header) % 32) + bytes(size*4)


class DirectRental(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.script = self.base / "tegpu-rental.py"
        self.setup = {
            "version": 1,
            "model": "qwen4:35b-a3b",
            "region": "eu-north1",
            "gpu": "H100",
            "vcpu": 16,
            "ram": 200,
            "vram": 80,
            "rate": 4,
            "minutes": 75,
        }
        for executable in ("nebius", "ssh", "ssh-keygen"):
            binary = self.base / executable
            binary.write_text(
                "#!"
                + sys.executable
                + "\n"
                + Path(__file__).with_name("rental_fixture.py").read_text()
            )
            binary.chmod(0o700)
        self.env = {
            "HOME": str(self.base),
            "PATH": str(self.base),
            # These cases drive the line-oriented prompts. The full-screen
            # keyboard, pointer and resize paths have their own PTY checks.
            "TERM": "dumb",
            "LANG": "C.UTF-8",
            "NO_PROXY": "*",
            "TEGPU_VAST": "0",
            "PYTHONDONTWRITEBYTECODE": "1",
        }

    def make(self, isfile=False, fast_deadline=None):
        if isfile:
            body = (
                b"GGUF"
                + (3).to_bytes(4, "little")
                + (1).to_bytes(8, "little")
                + b"\x00" * (4 * 1024**2 + 39)
            )
            filename = "model Δ.gguf"
            self.setup.update(
                model="local-gguf",
                gpu="L40S",
                vcpu=8,
                ram=32,
                vram=48,
                minutes=60,
                file=dict(
                    name=filename,
                    bytes=len(body),
                    sample=hashlib.sha256(body[:65536] + body[-65536:]).hexdigest(),
                ),
            )
            (self.base / filename).write_bytes(body)
        plan = base64.b64encode(json.dumps(self.setup).encode()).decode()
        pin_patch = ""
        if isfile:
            body_sha = hashlib.sha256(body).hexdigest()
            body_len = len(body)
            pin_patch = (
                f'_orig = _r.PINS["qwen4:35b-a3b"]\n'
                f'_r.PINS["qwen4:35b-a3b"] = (_orig[0], {body_sha!r}, {body_len})\n'
            )
        im_root = str(_IM_ROOT)
        deadline_patch = ""
        if fast_deadline is not None:
            deadline_patch = (
                "import time as _t\n"
                "_orig_save = _n.save\n"
                "def _fast_save(folder, record):\n"
                "    if isinstance(record, dict) and 'expires' in record and 'timer' in record:\n"
                f"        record['expires'] = min(record['expires'], _t.time() + {float(fast_deadline)!r})\n"
                f"        record['timer'] = min(record['timer'], _t.monotonic() + {float(fast_deadline)!r})\n"
                "    return _orig_save(folder, record)\n"
                "_n.save = _fast_save\n"
                "_r.save = _fast_save\n"
            )
        wrapper = (
            "#!/usr/bin/env python3\n"
            f'SETUP_B64 = "{plan}"\n'
            "import http.client, subprocess, sys\n"
            "from pathlib import Path\n"
            f"sys.path.insert(0, {im_root!r})\n"
            "from cli import tegpu_nebius as _n, tegpu_rent as _r\n"
            "_r.SETUP_B64 = SETUP_B64\n"
            "_r.__file__ = str(Path(__file__).resolve())\n"
            "_n.vast_enabled = lambda: False\n"
            "for _k in dir(_n):\n"
            "    if not _k.startswith('__') and not hasattr(_r, _k):\n"
            "        setattr(_r, _k, getattr(_n, _k))\n"
            "_r.vast_enabled = lambda: False\n"
            "_r.provider = _r\n"
            f"{pin_patch}"
            f"{deadline_patch}"
            "if __name__ == '__main__':\n"
            "    try:\n"
            "        raise SystemExit(_r.main())\n"
            "    except (EOFError, KeyboardInterrupt):\n"
            "        raise SystemExit(130)\n"
            "    except ValueError as _err:\n"
            "        print('  ' + _r.display(_err), file=sys.stderr)\n"
            "        raise SystemExit(1)\n"
            "    except (OSError, subprocess.SubprocessError, KeyError, TypeError, http.client.HTTPException):\n"
            "        print('  The request could not be completed. Run again to check status or release.', file=sys.stderr)\n"
            "        raise SystemExit(1)\n"
        )
        self.script.write_text(wrapper, encoding="utf-8")

    def history(self):
        h = self.base / "history"
        return h.read_text().splitlines() if h.exists() else []

    def personal_setup(self):
        raw = personal_gguf()
        path = self.base / "my own model Δ.gguf"
        path.write_bytes(raw)
        self.setup.update(model="personal-gguf",
                          file=dict(name=path.name,bytes=len(raw),
                                    sample=hashlib.sha256(raw[:65536]+raw[-65536:]).hexdigest()))
        self.make()
        return path, hashlib.sha256(raw).hexdigest()

    def run_command(self, *args):
        return subprocess.run(
            [sys.executable, "-I", str(self.script), *args],
            env=self.env,
            cwd=self.base,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=12,
        )

    def interactive(self, *direct_args, download_args=()):
        if not pexpect:
            self.skipTest("Requires pexpect on a system with a PTY")
        session = pexpect.spawn(
            sys.executable,
            [
                "-B",
                str((Path(__file__).resolve().parents[2] / "instance-manager") / "cli/te-instance-manager"),
                *direct_args,
            ]
            if direct_args
            else ["-I", str(self.script), *download_args],
            env=self.env,
            cwd=str(self.base),
            encoding="utf-8",
            timeout=20,
        )
        self.addCleanup(session.close)
        return session


    def test_download_does_not_silently_override_a_saved_config(self):
        self.make()
        for flags in [
            ("--model", "other"),
            ("--setup", str(self.script), "--choose"),
        ]:
            self.assertNotEqual(self.run_command(*flags).returncode, 0)
        self.assertFalse(self.history())
        inspect = self.run_command("--minutes", "8", "--inspect")
        self.assertEqual(inspect.returncode, 0, inspect.stderr)
        self.assertIn("Auto-stop after 8 min", inspect.stdout)
        self.assertFalse(self.history())


    def test_download_settings_are_exact_data_and_cli_overrides_are_reviewable(self):
        self.setup["settings"] = dict(slots=4, instance_slots=7, context=65536, output_limit=32000,
                                      idle_timeout=9, timeout=600)
        self.make()
        independent = self.run_command("--inspect", "--slots", "3")
        self.assertEqual(independent.returncode, 0, independent.stderr)
        for field in ("3 concurrent slots", "7 TEHarness leads", "Idle release · 9 min"):
            self.assertIn(field, independent.stdout)
        linked = self.run_command("--inspect", "--preset", "standard", "--slots", "3")
        self.assertIn("3 concurrent slots", linked.stdout)
        self.assertIn("3 TEHarness leads", linked.stdout)
        inspect = self.run_command("--inspect", "--slots", "75", "--instance-slots", "84",
                                   "--limit", "9K", "--timeout", "off", "--idle-timeout", "20")
        self.assertEqual(inspect.returncode, 0, inspect.stderr)
        for field in ("75 concurrent slots", "84 TEHarness leads", "65,536 tokens",
                      "9,216 reply tokens", "turn timeout · Off", "Idle release · 20 min"):
            self.assertIn(field, inspect.stdout)
        reset = self.run_command("--inspect", "--preset", "parallel", "--context", "96K")
        for field in ("2 concurrent slots", "2 TEHarness leads", "98,304 tokens", "Idle release · Off"):
            self.assertIn(field, reset.stdout)
        original = self.setup["settings"]
        for settings in (None, [], {}, dict(original, slots=0), dict(original, instance_slots=True),
                         dict(original, slots="2"), dict(original, timeout=-1),
                         dict(original, idle_timeout=2**53), dict(original, output_limit=8192.5),
                         dict(original, extra="ignored"), dict(original, context="16K")):
            self.setup["settings"] = settings
            self.make()
            response = self.run_command("--preset", "standard", "--inspect")
            self.assertNotEqual(response.returncode, 0)
            self.assertNotIn("Traceback", response.stderr)
        self.assertFalse(self.history())

    def test_download_can_choose_a_different_gpu_and_gguf(self):
        self.make(True)
        s = self.interactive(download_args=("--choose", "--minutes", "53"))
        s.expect("Select GPU")
        key = next(
            line.split("[")[1].split("]")[0]
            for line in s.before.splitlines()
            if "L40S" in line
        )
        s.sendline(key)
        s.expect("Model, U to upload")
        s.sendline("U")
        s.expect("Path to a GGUF")
        s.sendline(str(self.base / self.setup["file"]["name"]))
        s.expect("Model: model Δ.gguf")
        s.expect("Auto-stop after 53 min")
        s.expect("Type RENT")
        self.assertEqual(self.history(), ["CAPACITY"] * 2)
        s.sendline("RENT")
        s.expect("Ready · http")
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        self.assertIn("UPLOAD 4194359", self.history())
        self.assertEqual(self.history()[-2:], ["RELEASE", "VERIFY"])

    def test_flash_storage_requoted_before_create(self):
        from cli.tegpu_rent import FLASH
        (self.base / "flash").touch()
        self.setup.update(model=FLASH, gpu="H200", vram=141, rate=1.46)
        self.make()
        s = self.interactive()
        s.expect_exact("Current rate $1.4600/h")
        s.expect("160 GiB SSD")
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Ready · http")
        s.expect_exact(FLASH)
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history().count("PRICE 160"), 2)
        self.assertNotIn("PRICE 100", self.history())
        self.assertEqual(self.history()[-2:], ["RELEASE", "VERIFY"])

    def test_flash_incompatible_setup_never_rents(self):
        from cli.tegpu_rent import FLASH
        self.setup.update(model=FLASH)
        self.make()
        result = self.run_command("--quote-only")
        combined = result.stderr + result.stdout
        # policy/D5: warn transparently instead of hard-blocking, and --quote-only never allocates a GPU.
        self.assertTrue("VRAM" in combined or "SPILL" in combined or "H200" in combined, combined)
        self.assertTrue(all(ev.startswith(("CAPACITY", "PRICE")) for ev in self.history()), self.history())

    def test_native_agent_probe(self):
        from cli.tegpu_rent import NANBEIGE
        (self.base / "nano").touch()
        self.setup.update(model=NANBEIGE, gpu="H200", vram=141)
        self.make()
        s = self.interactive()
        s.expect_exact(NANBEIGE)
        s.expect_exact("160 GiB SSD")
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Ready · http")
        s.expect_exact(NANBEIGE)
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        self.assertIn("PROBE", self.history())
        self.assertEqual(self.history()[-2:], ["RELEASE", "VERIFY"])

    def test_wrong_tool_and_mutated_manifest_fail_closed(self):
        from cli.tegpu_rent import NANBEIGE
        for flag in ("bad-tool","corrupt"):
            (self.base / flag).touch()
            if flag == "bad-tool":
                (self.base / "nano").touch()
                self.setup.update(model=NANBEIGE, gpu="H200", vram=141)
            else:
                (self.base / "nano").rename(self.base / "nano.done")
                (self.base / "model").rename(self.base / "model.done")
                self.setup.update(model="qwen4:35b-a3b", gpu="H100", vram=80)
            self.make()
            s = self.interactive()
            s.expect("Type RENT")
            s.sendline("RENT")
            s.expect("Release verified")
            self.assertNotIn("Ready · http", s.before)
            s.expect("tool-call check" if flag == "bad-tool" else "Unexpected runtime manifest")
            s.expect(pexpect.EOF)
            self.assertEqual(self.history()[-2:], ["RELEASE", "VERIFY"])

    def test_unlisted_model_cannot_be_injected_into_setup(self):
        self.setup.update(model="hf.co/other/model:latest")
        self.make()
        self.assertNotEqual(self.run_command("--quote-only").returncode, 0)
        self.assertFalse(self.history())

    def test_personal_upload_is_explicit_and_verified(self):
        path, digest = self.personal_setup()
        self.assertIn("unreviewed",self.run_command("--inspect").stdout)
        self.assertFalse(self.history())
        self.assertNotEqual(self.run_command("--model-file",str(path)).returncode,0)
        s = self.interactive(download_args=("--personal-gguf",str(path)))
        s.expect("Personal GGUF")
        s.expect_exact(digest)
        s.expect("Type RENT")
        self.assertNotIn("CREATE"," ".join(self.history()))
        self.assertNotIn("UPLOAD"," ".join(self.history()))
        s.sendline("RENT")
        s.expect("Ready · http")
        s.expect_exact("Model · personal-"+digest+":latest")
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history().count("UPLOAD " + str(path.stat().st_size)),1)
        self.assertIn("SOURCE",self.history())
        self.assertNotIn("PULL",self.history())
        self.assertNotIn("PROBE",self.history())
        self.assertNotIn(path.name,(self.base/"spec.json").read_text())
        self.assertEqual(self.history()[-2:],["RELEASE","VERIFY"])

    def test_personal_menu_preserves_review_and_cancel(self):
        path, digest = self.personal_setup()
        s = self.interactive(download_args=("--choose",))
        s.expect("Select GPU")
        s.sendline("1")
        s.expect("Model, U to upload")
        self.assertIn("Upload your own GGUF",s.before)
        s.sendline("P")
        s.expect("Path to a GGUF")
        s.sendline(str(path))
        s.expect_exact(digest)
        s.expect("Type RENT")
        s.sendline("")
        s.expect("Canceled")
        s.expect(pexpect.EOF)
        self.assertNotIn("CREATE"," ".join(self.history()))
        self.assertNotIn("UPLOAD"," ".join(self.history()))

    def test_personal_remote_source_must_match_before_ready(self):
        self.personal_setup()
        (self.base / "wrong-source").touch()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Release verified")
        self.assertNotIn("Ready ·",s.before)
        s.expect("does not match your file")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history()[-2:],["RELEASE","VERIFY"])

    def test_personal_wrong_upload_request_releases_without_upload(self):
        self.personal_setup()
        (self.base / "wrong-request").touch()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Release verified")
        s.expect("different upload")
        s.expect(pexpect.EOF)
        self.assertNotIn("UPLOAD"," ".join(self.history()))
        self.assertEqual(self.history()[-2:],["RELEASE","VERIFY"])

    def test_modified_middle_of_file_is_rejected_despite_matching_sample(self):
        self.make(True)
        with (self.base / self.setup["file"]["name"]).open("r+b") as f:
            f.seek(100000)
            f.write(b"x")
        s = self.interactive()
        s.expect("Unrecognized GGUF")
        s.expect(pexpect.EOF)
        self.assertFalse(self.history())

    def test_direct_gpu_list_then_model_and_time(self):
        s = self.interactive("nebius", "--region", "eu-north1")
        s.expect("Select GPU")
        self.assertNotIn("qwen3:", s.before.lower())
        h100 = next(
            line.split("[")[1].split("]")[0]
            for line in s.before.splitlines()
            if "H100" in line
        )
        s.sendline(h100)
        s.expect("Model, U to upload")
        self.assertIn("qwen4:35b-a3b", s.before)
        self.assertIn("Upload a GGUF file", s.before)
        self.assertNotIn("1.7b", s.before.lower())
        s.sendline("M")
        s.expect("Minutes:")
        s.sendline("87")
        s.expect("Auto-stop 87 min")
        s.sendline("1")
        s.expect("Model: qwen4:35b-a3b")
        s.expect("Auto-stop after 87 min")
        s.expect("Type RENT")
        self.assertNotIn("CREATE", " ".join(self.history()))
        s.sendline("RENT")
        s.expect("Ready · http")
        s.expect("Model · qwen4:35b-a3b")
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history().count("CREATE 1gpu-16vcpu-200gb"), 1)
        self.assertEqual(self.history()[-2:], ["RELEASE", "VERIFY"])

    def test_direct_upload_rejects_unlisted_digest(self):
        self.make(True)
        s = self.interactive("nebius", "--gpu", "gpu-l40s-sxm", "--minutes", "73")
        s.expect("Model, U to upload")
        s.sendline("U")
        s.expect("Path to a GGUF")
        s.sendline('"' + str(self.base / self.setup["file"]["name"]) + '"')
        s.expect("Unrecognized GGUF")
        s.expect(pexpect.EOF)
        self.assertNotIn("CREATE", " ".join(self.history()))

    def test_direct_tag_and_cancel(self):
        s = self.interactive(
            "nebius",
            "--gpu",
            "gpu-h100-sxm",
            "--model",
            "qwen4:35b-a3b",
            "--minutes",
            "152",
        )
        s.expect("Model: qwen4:35b-a3b")
        s.expect("Auto-stop after 152 min")
        s.expect("Type RENT")
        s.sendline("")
        s.expect("Canceled")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history(), ["CAPACITY"] * 2)

    def install_client(self):
        target=self.base/".local/bin"
        target.mkdir(parents=True)
        (target/"te-instance-manager").symlink_to((Path(__file__).resolve().parents[2] / "instance-manager")/"cli/te-instance-manager")
        (self.base/"python3").symlink_to(sys.executable)

    def test_download_open_preserves_inspect_quote_and_decline(self):
        self.make()
        self.assertIn("Open in TESolo",self.run_command("--open","solo","--inspect").stdout)
        self.assertFalse(self.history())
        self.assertEqual(self.run_command("--open","harness","--quote-only").returncode,0)
        s=self.interactive(download_args=("--open","harness"))
        s.expect("Install Instance Manager")
        s.expect(pexpect.EOF)
        self.assertNotIn("Type RENT",s.before)
        self.install_client()
        s=self.interactive(download_args=("--open","harness"))
        s.expect("Check Instance Manager and TEHarness")
        s.expect(pexpect.EOF)
        self.assertNotIn("Type RENT",s.before)
        self.assertNotIn("CREATE"," ".join(self.history()))


    def test_saved_setup_to_teharness_scoped_shutdown(self):
        self.install_client()
        self.setup["settings"] = dict(slots=3, instance_slots=5, context=65536, output_limit=9999,
                                      idle_timeout=0, timeout=0)
        self.make()
        script=self.base/"teharness"
        script.write_text("#!"+sys.executable+"\n"+"""
import json,sys,pathlib
args=sys.argv[1:]
base=pathlib.Path.home()
if args==["im","--help"]:
    print("teharness im managed join <id> --instance-slots <n> --ctx <size> --output-limit <size>")
    print("teharness im detach <lead> --if-managed <id>")
elif args[:3]==["im","managed","list"]:
    leads=[] if (base/"detached").exists() else [dict(id="lead-12abcd")]
    rows=[dict(id=p.stem,status="running",ready=True,model="qwen4:35b-a3b",boundCount=len(leads),boundLeads=leads)
          for p in (base/".local/state/tegpu/managed").glob("*.json")]
    print(json.dumps(dict(ok=True,instances=rows)))
elif args[:3]==["im","managed","join"]:
    row=json.loads((base/".local/state/tegpu/managed"/(args[3]+".json")).read_text())
    assert row["id"]==args[3] and row["model"]=="qwen4:35b-a3b"
    assert args[4:]==["--instance-slots","5","--ctx","65536","--output-limit","9999","--json"]
    assert row["slots"]==3 and row["instance_slots"]==5 and row["rate"]>0
    (base/"bound").write_text(row["id"])
    print(json.dumps(dict(ok=True,managedId=row["id"],leadId="lead-12abcd")))
elif args==["tui","--view","leads","--lead","lead-12abcd"]:
    input("WORKSPACE OPEN> ")
elif args[:4]==["im","detach","lead-12abcd","--if-managed"]:
    assert (base/"bound").read_text()==args[4]
    (base/"detached").write_text(args[4])
    print(json.dumps(dict(ok=True,detached=True,leadId=args[2])))
else: sys.exit(2)
""")
        script.chmod(0o700)
        s=self.interactive(download_args=("--open","harness"))
        s.expect("Open in TEHarness")
        s.expect("Type RENT")
        self.assertNotIn("CREATE"," ".join(self.history()))
        s.sendline("RENT")
        s.expect("WORKSPACE OPEN>")
        self.assertEqual(json.loads((self.base/"spec.json").read_text())["settings"],
                         {"slots": 3, "context": 65536})
        s.sendline("")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        self.assertEqual((self.base/"detached").read_text(),(self.base/"bound").read_text())
        self.assertEqual(self.history()[-2:],["RELEASE","VERIFY"])
        self.assertFalse(list((self.base/".local/state/tegpu/managed").glob("*.json")))

    def test_fullscreen_picker_edits_and_cancels_before_upload(self):
        self.env["TERM"]="xterm-256color"
        path,digest=self.personal_setup()
        s=self.interactive("nebius","--region","eu-north1")
        s.expect_exact("H100")
        s.send("\r")
        s.expect_exact("Choose a model")
        s.send("m")
        s.expect_exact("Minutes")
        s.send("84\r")
        s.expect_exact("84 min")
        s.send("o")
        s.expect_exact("TESolo")
        s.send("o")
        s.expect_exact("TEHarness")
        s.send("o")
        s.expect_exact("API")
        s.send("p")
        s.expect("Path to a GGUF")
        s.sendline(str(path))
        s.expect_exact("Fine-tune")
        s.send("\r")
        s.expect_exact(digest)
        s.expect("Auto-stop after 84 min")
        s.expect("Type RENT")
        s.sendline("")
        s.expect("Canceled")
        s.expect(pexpect.EOF)
        self.assertNotIn("CREATE"," ".join(self.history()))
        self.assertNotIn("UPLOAD"," ".join(self.history()))

    def test_direct_invalid_and_incompatible_flags(self):
        for flags in [
            ("--model", "https://example.org/"),
            ("--model", "unlisted/model:latest"),
            ("--model", "tag", "--model-file", "foo.gguf"),
            ("--model", "tag", "--trial"),
            ("--minutes", "0"),
            ("--model", "tag", "--json"),
        ]:
            s = self.interactive("nebius", *flags)
            s.expect(pexpect.EOF)
            self.assertNotIn("Traceback", s.before)
            self.assertNotIn("RENT", s.before)
            self.assertFalse(self.history())

    def chat_fixture(self):
        entry = self.base / "tesolo"
        entry.write_text(
            "#!" + sys.executable + "\n"
            "import sys, os, json\n"
            "if sys.argv[1:]==['--help']: print('--endpoint --chat-only --rental-settings');sys.exit(0)\n"
            "assert sys.argv[1]=='--endpoint' and sys.argv[3:6]==['--model','qwen4:35b-a3b','--rental-settings']\n"
            "assert json.loads(sys.argv[6])==dict(slots=1,instance_slots=1,context=32768,output_limit=8192,timeout=0,idle_timeout=0)\n"
            "assert sys.argv[2].startswith('http://127.0.0.1:') and sys.argv[2].endswith('/v1')\n"
            "assert not any(name.startswith(('NEBIUS_', 'TESOLO_', 'TE_WINDOW_')) for name in os.environ)\n"
            "sys.exit(int(input('SIMULATED CHAT> ')))\n"
        )
        entry.chmod(0o700)
        self.env.update(NEBIUS_PROFILE='unused', TESOLO_INSTANCE_SLOT='1', TE_WINDOW_PID='123')
        s = self.interactive(
            "nebius",
            "--gpu",
            "gpu-h100-sxm",
            "--model",
            "qwen4:35b-a3b",
            "--open",
            "solo",
        )
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("SIMULATED CHAT>")
        return s

    def break_tunnel(self, session):
        fake_pid = int((self.base / "test-ssh").read_text())
        self.assertEqual(os.getpgid(fake_pid), session.pid)
        os.kill(fake_pid, 15)
        session.expect("Restoring the private connection")

    def exit_during_recovery(self, flag, marker, code):
        s = self.chat_fixture()
        (self.base / flag).touch()
        self.break_tunnel(s)
        for _ in range(150):
            if marker in self.history():
                break
            time.sleep(0.05)
        self.assertIn(marker, self.history())
        s.sendline(str(code))
        try:
            s.expect("Release verified", timeout=5)
            s.expect(pexpect.EOF, timeout=4)
        except pexpect.TIMEOUT:
            s.sendcontrol("c")
            s.expect(pexpect.EOF, timeout=12)
            self.fail(
                "The GPU was still rented five seconds after closing chat during recovery"
            )
        self.assertNotIn("Traceback", s.before)
        self.assertEqual("chat client exited with an error" in s.before, bool(code))
        events = self.history()
        self.assertEqual(events.count("CREATE 1gpu-16vcpu-200gb"), 1)
        self.assertEqual(events.count("RELEASE"), 1)
        self.assertEqual(events.count("PULL"), 1)
        self.assertEqual(events[-1], "VERIFY")

    def prepare_saved_rental(self):
        tag = "f5" * 12
        name = "tegpu-" + tag
        folder = self.base / ".local/state/tegpu/rentals" / name
        folder.mkdir(parents=True)
        (self.base / "expected-profile").write_text("simulation")
        record = dict(
            name=name,
            tag=tag,
            id="test-vm",
            project="prj",
            state="allocated",
            profile="simulation",
        )
        (folder / "lease.json").write_text(json.dumps(record))
        metadata = dict(
            name=name, parent_id="prj", id=record["id"], labels={"tegpu": tag}
        )
        (self.base / "fixture.json").write_text(json.dumps(dict(metadata=metadata)))
        return name

    def test_nebius_release_finds_direct_rental_and_profile(self):
        name = self.prepare_saved_rental()
        for command, expected in (
            ("nebius", "Release verified"),
            ("rent", "already verified"),
        ):
            s = self.interactive(command, "--release", name)
            s.expect(expected)
            s.expect(pexpect.EOF)
        self.assertEqual(self.history(), ["RELEASE", "VERIFY"])

    def test_conflicting_saved_records_cannot_end_another_rental(self):
        name = self.prepare_saved_rental()
        trial = self.base / ".local/state/tegpu/nebius" / name
        trial.mkdir(parents=True)
        (trial / "lease.json").write_text("{}")
        s = self.interactive("nebius", "--release", name)
        s.expect("More than one")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history(), [])

    def test_interrupting_installed_rent_command_is_clean(self):
        s = self.interactive("rent", "--choose")
        s.expect("Select GPU")
        s.sendcontrol("c")
        s.expect(pexpect.EOF)
        self.assertNotIn("Traceback", s.before)
        self.assertNotIn("CREATE", " ".join(self.history()))

    def test_chat_exit_during_recovery(self):
        self.exit_during_recovery("offline", "OFFLINE", 0)

    def test_chat_failure_during_stalled_probe(self):
        self.exit_during_recovery("slow-recovery", "STALLED", 1)

    def test_chat_continues_across_two_drops(self):
        s = self.chat_fixture()
        port = (self.base / "test-port").read_text()
        for _ in range(2):
            self.break_tunnel(s)
            s.expect("Reconnected to the same endpoint")
            self.assertEqual((self.base / "test-port").read_text(), port)
        s.sendline("0")
        s.expect("Release verified")
        s.expect(pexpect.EOF, timeout=5)
        events = self.history()
        self.assertEqual(events.count("CREATE 1gpu-16vcpu-200gb"), 1)
        self.assertEqual(events.count("PULL"), 1)
        self.assertEqual(events.count("TUNNEL"), 3)
        self.assertEqual(events.count("RELEASE"), 1)
        self.assertEqual(events[-1], "VERIFY")

    def test_inspect_never_contacts_provider(self):
        self.make()
        self.assertEqual(self.run_command("--inspect").returncode, 0)
        self.assertEqual(self.run_command().returncode, 1)
        self.assertFalse(self.history())

    def test_no_fallback(self):
        self.setup["ram"] = 30
        self.make()
        r = self.run_command("--quote-only")
        self.assertEqual(r.returncode, 1)
        self.assertIn("unavailable", r.stderr)
        self.assertEqual(self.history(), ["CAPACITY"])

    def test_rental_rejects_changed_gguf_before_reading_provider(self):
        self.make(True)
        (self.base / self.setup["file"]["name"]).write_text("different")
        s = self.interactive()
        s.expect("different file")
        s.expect(pexpect.EOF)
        self.assertFalse(self.history())

    def test_cancel_creates_nothing(self):
        self.make()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("")
        s.expect("Canceled")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history(), ["CAPACITY"])

    def test_requote_rejects_changed_rate(self):
        (self.base / "reprice").touch()
        self.make()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Capacity or price changed")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history(), ["CAPACITY"] * 2)

    def test_upload_and_release(self):
        self.make(True)
        s = self.interactive()
        s.expect("Type RENT")
        self.assertFalse((self.base / "fixture.json").exists())
        s.sendline("RENT")
        s.expect("Ready · http")
        s.expect("Model · qwen4:35b-a3b")
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        self.assertEqual(
            self.history(),
            [
                "CAPACITY",
                "CAPACITY",
                "CREATE 1gpu-8vcpu-32gb",
                "TUNNEL",
                "UPLOAD 4194359",
                "IMPORT",
                "RELEASE",
                "VERIFY",
            ],
        )

    def test_catalog_and_release(self):
        self.make()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Ready · http")
        s.expect("Model · qwen4:35b-a3b")
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        self.assertEqual(
            self.history(),
            [
                "CAPACITY",
                "CAPACITY",
                "CREATE 1gpu-16vcpu-200gb",
                "TUNNEL",
                "PULL",
                "RELEASE",
                "VERIFY",
            ],
        )

    def test_recover_file_and_ready_connection(self):
        self.make(True)
        (self.base / "drop-upload").touch()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Reconnecting to the same GPU")
        s.expect("already has this file")
        s.expect("Ready · http")
        s.expect("Press Ctrl")
        port = (self.base / "test-port").read_text()
        # Stop only the loopback fixture launched in this isolated test's PTY.
        fake_pid = int((self.base / "test-ssh").read_text())
        self.assertEqual(os.getpgid(fake_pid), s.pid)
        os.kill(fake_pid, 15)
        s.expect("Reconnected to the same endpoint")
        self.assertEqual((self.base / "test-port").read_text(), port)
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        events = self.history()
        for event in (
            "CREATE 1gpu-8vcpu-32gb",
            "UPLOAD 4194359",
            "FOUND",
            "IMPORT",
            "RELEASE",
            "VERIFY",
        ):
            self.assertEqual(events.count(event), 1, events)
        self.assertEqual(events.count("TUNNEL"), 3)

    def test_recover_status_and_catalog(self):
        self.make()
        for failure in ("status-drop", "drop-pull", "drop-load"):
            (self.base / failure).touch()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Retrying the status")
        s.expect("Reconnecting to the same GPU")
        s.expect("Reconnecting to the same GPU")
        s.expect("Ready · http")
        s.expect("Press Ctrl")
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        events = self.history()
        self.assertEqual(events.count("CREATE 1gpu-16vcpu-200gb"), 1, events)
        self.assertEqual(events.count("PULL"), 2)
        self.assertEqual(events.count("RELEASE"), 1)
        self.assertEqual(events[-1], "VERIFY")

    def test_permanent_model_error_does_not_retry(self):
        self.make()
        (self.base / "reject").touch()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Release verified")
        s.expect("Model setup failed")
        s.expect(pexpect.EOF)
        self.assertEqual(self.history().count("PULL"), 1)
        self.assertEqual(self.history().count("RELEASE"), 1)

    def test_early_window_loss_releases_the_exact_vm(self):
        self.make()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("GPU allocated")
        s.kill(9)
        s.expect(pexpect.EOF)
        folder = next((self.base / ".local/state/tegpu/rentals").glob("tegpu-*"))
        for _ in range(180):
            if json.loads((folder / "lease.json").read_text())["state"] == "released":
                break
            time.sleep(0.05)
        self.assertEqual(self.history().count("RELEASE"), 1)
        self.assertIn("VERIFY", self.history())
        self.assertEqual(
            json.loads((folder / "lease.json").read_text())["state"], "released"
        )

    def test_deadline_releases_without_input(self):
        self.setup["minutes"] = 1
        self.make(fast_deadline=10)
        s = self.interactive()
        s.expect("Type RENT")
        start = time.monotonic()
        s.sendline("RENT")
        s.expect("Ready · http")
        s.expect(pexpect.EOF, timeout=35)
        self.assertLessEqual(time.monotonic() - start, 30)
        self.assertEqual(self.history().count("RELEASE"), 1)
        self.assertIn("VERIFY", self.history())
        folder = next((self.base / ".local/state/tegpu/rentals").glob("tegpu-*"))
        self.assertEqual(
            json.loads((folder / "lease.json").read_text())["state"], "released"
        )

    def test_preemptible_rental_enforces_spot_cap_and_releases_on_preemption(self):
        (self.base / "spot").touch()
        self.setup["tier"] = "preemptible"
        self.setup["rate"] = 0.90
        self.make()
        s = self.interactive()
        s.expect("Preemptible \\(Spot\\)")
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Ready · http")
        # Simulate Nebius preempting the VM (STOPPED + SSH drop) mid-session.
        (self.base / "preempt-now").touch()
        ssh_pid = int((self.base / "test-ssh").read_text())
        os.kill(ssh_pid, 9)
        s.expect("Release verified")
        s.expect("reclaimed by Nebius")
        s.expect(pexpect.EOF)
        hist = self.history()
        self.assertTrue(any(line.startswith("POLICY_CREATE ") for line in hist))
        self.assertIn("RELEASE", hist)
        self.assertIn("VERIFY", hist)
        self.assertIn("POLICY_DELETE", hist)
        folder = next((self.base / ".local/state/tegpu/rentals").glob("tegpu-*"))
        self.assertEqual(
            json.loads((folder / "lease.json").read_text())["state"], "released"
        )

    def test_preemptible_rental_survives_proto3_empty_status_on_initial_poll(self):
        (self.base / "spot").touch()
        (self.base / "proto3-startup").write_text(
            json.dumps(["no-status", "reconciling-no-state", "stopped-reconciling", "creating"])
        )
        self.setup["tier"] = "preemptible"
        self.setup["rate"] = 0.90
        self.make()
        s = self.interactive()
        s.expect("Type RENT")
        s.sendline("RENT")
        s.expect("Waiting for GPU \\(CREATING\\)")
        s.expect("Ready · http", timeout=35)
        s.sendcontrol("c")
        s.expect("Release verified")
        s.expect(pexpect.EOF)
        hist = self.history()
        for phase in ("POLL no-status", "POLL reconciling-no-state", "POLL stopped-reconciling", "POLL creating"):
            self.assertIn(phase, hist)
        self.assertEqual(hist.count("RELEASE"), 1)
        self.assertIn("POLICY_DELETE", hist)


class RunningVmProto3StateTests(unittest.TestCase):
    def test_running_vm_tolerates_proto3_omitted_status_state_and_reconciling_startup(self):
        from cli import tegpu_rent as rental
        from contextlib import redirect_stdout
        from io import StringIO
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "tegpu-0123456789abcdef01234567"
            folder.mkdir(mode=0o700)
            record = {
                "name": folder.name,
                "tag": folder.name[6:],
                "project": "prj",
                "tier": "preemptible",
                "state": "pending",
                "expires": time.time() + 3600,
                "timer": time.monotonic() + 3600,
            }
            rental.provider.save(folder, record)
            meta = {"id": "vm-b200", "name": folder.name, "parent_id": "prj", "labels": {"tegpu": record["tag"]}}
            polls = iter([
                {"metadata": meta},
                {"metadata": meta, "status": {}},
                {"metadata": meta, "status": {"reconciling": True}},
                {"metadata": meta, "status": {"state": "UNSPECIFIED", "reconciling": True}},
                {"metadata": meta, "status": {"state": "STOPPED", "reconciling": True}},
                {"metadata": meta, "status": {"state": "CREATING", "reconciling": True}},
                {"metadata": meta, "status": {"state": "STARTING", "reconciling": True}},
                {"metadata": meta, "status": {"state": "RUNNING"}},
                {"metadata": meta, "status": {"state": "RUNNING", "network_interfaces": [{"public_ip_address": {}}]}},
                {"metadata": meta, "status": {"state": "RUNNING", "network_interfaces": [{"public_ip_address": {"address": "204.12.162.130/32"}}]}},
            ])

            class Guard:
                def poll(self):
                    return None

            out = StringIO()
            with (
                patch.object(rental, "ROOT", Path(tmp)),
                patch.object(rental.provider, "exact_vm", side_effect=lambda _r: next(polls)),
                patch.object(rental.time, "sleep", return_value=None),
                redirect_stdout(out),
            ):
                addr = rental.running_vm(folder, record, Guard())
            self.assertEqual(addr, "204.12.162.130/32")
            self.assertEqual(record["id"], "vm-b200")
            self.assertTrue(record["was_running"])
            self.assertIn("Waiting for GPU (CREATING)", out.getvalue())
            self.assertIn("Waiting for GPU (STARTING)", out.getvalue())

    def test_running_vm_rejects_terminal_states_and_spot_preemption(self):
        from cli import tegpu_rent as rental
        from unittest.mock import patch

        cases = [
            ({"state": "ERROR", "reconciling": True}, False, "failed to start"),
            ({"state": "FAILED"}, False, "failed to start"),
            ({"state": "DELETING", "reconciling": True}, False, "failed to start"),
            ({"state": "STOPPING", "reconciling": True}, False, "failed to start"),
            ({"state": "STOPPED", "reconciling": False}, False, "failed to start"),
            ({"state": "STOPPED"}, False, "failed to start"),
            ({"state": "STOPPED", "reconciling": True}, True, "reclaimed by Nebius"),
            ({"state": "STOPPING", "reconciling": True}, True, "reclaimed by Nebius"),
        ]
        for status_obj, was_running, expected_msg in cases:
            with self.subTest(status=status_obj, was_running=was_running):
                with tempfile.TemporaryDirectory() as tmp:
                    folder = Path(tmp) / "tegpu-0123456789abcdef01234567"
                    folder.mkdir(mode=0o700)
                    record = {
                        "name": folder.name,
                        "tag": folder.name[6:],
                        "project": "prj",
                        "tier": "preemptible",
                        "state": "allocated",
                        "id": "vm-b200",
                        "was_running": was_running,
                        "expires": time.time() + 3600,
                        "timer": time.monotonic() + 3600,
                    }
                    rental.provider.save(folder, record)
                    vm = {"metadata": {"id": "vm-b200"}, "status": status_obj}

                    class Guard:
                        def poll(self):
                            return None

                    with (
                        patch.object(rental, "ROOT", Path(tmp)),
                        patch.object(rental.provider, "exact_vm", return_value=vm),
                    ):
                        with self.assertRaisesRegex(ValueError, expected_msg):
                            rental.running_vm(folder, record, Guard())


if __name__ == "__main__":
    unittest.main()

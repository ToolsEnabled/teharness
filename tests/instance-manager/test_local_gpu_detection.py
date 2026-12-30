"""Local GPU auto-detection: NVIDIA (CUDA), AMD (ROCm / Vulkan) and Apple Silicon (Metal).

Fully mocked: no real nvidia-smi, amd-smi, rocm-smi, sysctl or system_profiler runs,
and /sys/class/drm is replaced with a temporary tree.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

_IM_ROOT = Path(__file__).resolve().parents[2] / "instance-manager"
for _p in (str(_IM_ROOT), str(_IM_ROOT / "cli")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import tegpu_managed as managed  # noqa: E402

GIB = 1024 ** 3
BASE_KEYS = {"id", "label", "gpu_name", "vram_gib", "ram_gib", "slot", "source"}


class FakeRunner:
    """Stand-in for subprocess.run keyed on the probe's argv."""

    def __init__(self, responses):
        self.responses = responses
        self.calls = []

    def __call__(self, argv, **kwargs):
        self.calls.append((list(argv), kwargs))
        key = " ".join([Path(argv[0]).name, *argv[1:]])
        result = self.responses.get(key)
        if isinstance(result, BaseException):
            raise result
        if result is None:
            return SimpleNamespace(returncode=1, stdout="", stderr="unsupported")
        if isinstance(result, tuple):
            return SimpleNamespace(returncode=result[0], stdout=result[1], stderr="")
        return SimpleNamespace(returncode=0, stdout=result, stderr="")


class LocalGpuDetectionTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.drm = self.tmp / "drm"
        self.drm.mkdir()
        self.overlay = self.tmp / "local-gpus.json"
        env = patch.dict(os.environ, {"TEGPU_LOCAL_GPUS_CONFIG": str(self.overlay)})
        env.start()
        self.addCleanup(env.stop)
        drm = patch.object(managed, "SYS_DRM_ROOT", self.drm)
        drm.start()
        self.addCleanup(drm.stop)

    def detect(self, tools=(), responses=None, platform="linux", machine="x86_64"):
        runner = FakeRunner(responses or {})
        tools = set(tools)
        which = lambda name, *a, **k: f"/opt/bin/{name}" if name in tools else None  # noqa: E731
        with patch.object(managed.shutil, "which", side_effect=which), \
                patch.object(managed.subprocess, "run", runner), \
                patch.object(managed.sys, "platform", platform), \
                patch("platform.machine", return_value=machine):
            rows = managed.detect_local_gpus()
        return rows, runner

    def add_card(self, name, vendor, vram=None, product=None, pci_id=None, slot_name=None):
        dev = self.drm / name / "device"
        dev.mkdir(parents=True)
        (dev / "vendor").write_text(vendor + "\n")
        if vram is not None:
            (dev / "mem_info_vram_total").write_text(f"{vram}\n")
        if product is not None:
            (dev / "product_name").write_text(product + "\n")
        uevent = ["DRIVER=amdgpu"]
        if pci_id is not None:
            uevent.append(f"PCI_ID={pci_id}")
        if slot_name is not None:
            uevent.append(f"PCI_SLOT_NAME={slot_name}")
        if len(uevent) > 1:
            (dev / "uevent").write_text("\n".join(uevent) + "\n")

    # NVIDIA -----------------------------------------------------------------

    def test_nvidia_smi_rows_keep_shape_and_add_vendor_backend(self):
        rows, runner = self.detect(
            tools={"nvidia-smi"},
            responses={
                "nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader,nounits":
                    "0, NVIDIA GeForce RTX 4090, 24564\n1, NVIDIA RTX A2000, 6138\n",
            },
        )
        self.assertEqual([r["id"] for r in rows], ["local-0", "local-1"])
        first = rows[0]
        self.assertTrue(BASE_KEYS <= set(first))
        self.assertEqual(first["gpu_name"], "NVIDIA GeForce RTX 4090")
        self.assertEqual(first["vram_gib"], round(24564 / 1024.0, 2))
        self.assertEqual(first["slot"], 0)
        self.assertEqual(first["source"], "nvidia-smi")
        self.assertEqual((first["vendor"], first["backend"]), ("nvidia", "cuda"))
        self.assertIs(first["unified_memory"], False)
        self.assertEqual(rows[1]["slot"], 1)
        for argv, kwargs in runner.calls:
            self.assertLessEqual(kwargs["timeout"], 5)
            self.assertIs(kwargs["stdin"], subprocess.DEVNULL)

    def test_nvidia_smi_failure_yields_nothing(self):
        rows, _ = self.detect(tools={"nvidia-smi"}, responses={})
        self.assertEqual(rows, [])

    # AMD --------------------------------------------------------------------

    def test_amd_smi_json_list_with_value_unit_sizes(self):
        payload = [
            {"gpu": 0, "asic": {"market_name": "AMD Radeon RX 7900 XTX", "vendor_id": "0x1002"},
             "vram": {"type": "GDDR6", "size": {"value": 24560, "unit": "MB"}}},
            {"gpu": 1, "asic": {"market_name": "AMD Instinct MI210"},
             "vram": {"size": "65520 MB"}},
        ]
        rows, runner = self.detect(
            tools={"amd-smi", "rocm-smi"},
            responses={"amd-smi static --asic --vram --json": json.dumps(payload)},
        )
        self.assertEqual([r["id"] for r in rows], ["local-amd-0", "local-amd-1"])
        self.assertEqual(rows[0]["gpu_name"], "AMD Radeon RX 7900 XTX")
        self.assertEqual(rows[0]["vram_gib"], round(24560 / 1024.0, 2))
        self.assertEqual(rows[1]["vram_gib"], round(65520 / 1024.0, 2))
        for row in rows:
            self.assertTrue(BASE_KEYS <= set(row))
            self.assertEqual((row["vendor"], row["backend"], row["source"]), ("amd", "rocm", "amd-smi"))
        self.assertFalse(any(Path(a[0]).name == "rocm-smi" for a, _ in runner.calls))

    def test_amd_smi_gpu_data_wrapper_and_plain_static_fallback(self):
        payload = {"gpu_data": [{"gpu": 0, "asic": {"market_name": "AMD Radeon PRO W7800"},
                                 "vram": {"vram_size_mb": 32752}}]}
        rows, _ = self.detect(
            tools={"amd-smi"},
            responses={"amd-smi static --json": json.dumps(payload)},
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["gpu_name"], "AMD Radeon PRO W7800")
        self.assertEqual(rows[0]["vram_gib"], round(32752 / 1024.0, 2))

    def test_amd_smi_list_json_enriches_vram_and_name_from_sysfs_bdf(self):
        self.add_card("card0", "0x1002", vram=24 * GIB, product="AMD Radeon RX 7900 XTX", slot_name="0000:03:00.0")
        payload = [{"gpu": 0, "bdf": "0000:03:00.0", "uuid": "abc"}]
        rows, _ = self.detect(
            tools={"amd-smi"},
            responses={"amd-smi list --json": json.dumps(payload)},
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["gpu_name"], "AMD Radeon RX 7900 XTX")
        self.assertEqual(rows[0]["vram_gib"], 24.0)
        self.assertEqual((rows[0]["vendor"], rows[0]["backend"], rows[0]["source"]), ("amd", "rocm", "amd-smi"))

    def test_amd_smi_list_text_fallback(self):
        text = "GPU: 0\n    BDF: 0000:0a:00.0\n    NAME: AMD Radeon RX 7800 XT\n"
        rows, _ = self.detect(
            tools={"amd-smi"},
            responses={"amd-smi list": text},
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], "local-amd-0")
        self.assertEqual(rows[0]["gpu_name"], "AMD Radeon RX 7800 XT")
        self.assertEqual((rows[0]["vendor"], rows[0]["backend"], rows[0]["source"]), ("amd", "rocm", "amd-smi"))

    def test_rocm_smi_json_with_warning_prefix(self):
        payload = {
            "card0": {"Card Series": "Navi 31 [Radeon RX 7900 XTX]", "Card Vendor": "AMD",
                      "VRAM Total Memory (B)": str(24 * GIB), "VRAM Total Used Memory (B)": "1"},
            "system": {"Driver version": "6.8"},
        }
        rows, _ = self.detect(
            tools={"rocm-smi"},
            responses={
                "rocm-smi --showproductname --showmeminfo vram --json":
                    "WARNING: non-root mode\n" + json.dumps(payload),
            },
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], "local-amd-0")
        self.assertEqual(rows[0]["gpu_name"], "Navi 31 [Radeon RX 7900 XTX]")
        self.assertEqual(rows[0]["vram_gib"], 24.0)
        self.assertEqual((rows[0]["backend"], rows[0]["source"]), ("rocm", "rocm-smi"))

    def test_rocm_smi_text_fallback(self):
        text = (
            "============ ROCm System Management Interface ============\n"
            "GPU[0]\t\t: Card Series: \t\tNavi 21 [Radeon RX 6800 XT]\n"
            "GPU[0]\t\t: VRAM Total Memory (B): 17163091968\n"
            "GPU[0]\t\t: VRAM Total Used Memory (B): 10485760\n"
        )
        rows, _ = self.detect(
            tools={"rocm-smi"},
            responses={
                "rocm-smi --showproductname --showmeminfo vram --json": (2, "unrecognized"),
                "rocm-smi --showproductname --showmeminfo vram": text,
            },
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["gpu_name"], "Navi 21 [Radeon RX 6800 XT]")
        self.assertEqual(rows[0]["vram_gib"], round(17163091968 / GIB, 2))

    def test_sysfs_fallback_without_rocm_reports_vulkan(self):
        self.add_card("card0", "0x1002", vram=16 * GIB, pci_id="1002:73BF")
        (self.drm / "card0-DP-1").mkdir()
        self.add_card("card1", "0x8086", vram=0)
        self.add_card("card2", "0x1002", vram=8 * GIB, product="AMD Radeon RX 7600")
        rows, _ = self.detect()
        self.assertEqual([r["id"] for r in rows], ["local-amd-0", "local-amd-1"])
        self.assertEqual(rows[0]["gpu_name"], "AMD Radeon GPU (1002:73BF)")
        self.assertEqual(rows[0]["vram_gib"], 16.0)
        self.assertEqual(rows[1]["gpu_name"], "AMD Radeon RX 7600")
        for row in rows:
            self.assertTrue(BASE_KEYS <= set(row))
            self.assertEqual((row["vendor"], row["backend"], row["source"]), ("amd", "vulkan", "sysfs"))

    def test_sysfs_is_linux_only(self):
        self.add_card("card0", "0x1002", vram=16 * GIB)
        rows, _ = self.detect(platform="win32")
        self.assertEqual(rows, [])

    def test_amd_tools_preferred_over_sysfs(self):
        self.add_card("card0", "0x1002", vram=16 * GIB)
        payload = {"card0": {"Card Series": "Radeon RX 6900 XT", "VRAM Total Memory (B)": str(16 * GIB)}}
        rows, _ = self.detect(
            tools={"rocm-smi"},
            responses={"rocm-smi --showproductname --showmeminfo vram --json": json.dumps(payload)},
        )
        self.assertEqual([(r["source"], r["backend"]) for r in rows], [("rocm-smi", "rocm")])

    # Apple Silicon ----------------------------------------------------------

    def apple_responses(self, wired="0", profiler=None, memsize=str(36 * GIB)):
        if profiler is None:
            profiler = json.dumps({"SPDisplaysDataType": [
                {"_name": "Apple M3 Max", "sppci_model": "Apple M3 Max", "sppci_cores": "30",
                 "sppci_device_type": "spdisplays_gpu"},
            ]})
        return {
            "sysctl -n machdep.cpu.brand_string": "Apple M3 Max\n",
            "sysctl -n hw.memsize": memsize + "\n",
            "sysctl -n iogpu.wired_limit_mb": wired + "\n",
            "system_profiler SPDisplaysDataType -json": profiler,
        }

    def test_apple_silicon_metal_default_share(self):
        rows, runner = self.detect(platform="darwin", machine="arm64", responses=self.apple_responses())
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertTrue(BASE_KEYS <= set(row))
        self.assertEqual(row["id"], "local-apple-0")
        self.assertEqual((row["vendor"], row["backend"]), ("apple", "metal"))
        self.assertIs(row["unified_memory"], True)
        self.assertEqual(row["gpu_name"], "Apple M3 Max")
        self.assertEqual(row["gpu_cores"], 30)
        self.assertIn("30-core GPU", row["label"])
        self.assertEqual(row["ram_gib"], 36.0)
        self.assertEqual(row["vram_gib"], 27.0)
        self.assertEqual(row["gpu_memory_limit"], "default")
        for argv, kwargs in runner.calls:
            self.assertLessEqual(kwargs["timeout"], 5)

    def test_apple_silicon_wired_limit_wins_and_caps_at_ram(self):
        rows, _ = self.detect(platform="darwin", machine="arm64",
                              responses=self.apple_responses(wired="30720"))
        self.assertEqual(rows[0]["vram_gib"], 30.0)
        self.assertEqual(rows[0]["gpu_memory_limit"], "iogpu.wired_limit_mb")

        capped, _ = self.detect(platform="darwin", machine="arm64",
                                responses=self.apple_responses(wired="999999"))
        self.assertEqual(capped[0]["vram_gib"], 36.0)

    def test_apple_profiler_timeout_falls_back_to_brand_string(self):
        responses = self.apple_responses()
        responses["system_profiler SPDisplaysDataType -json"] = subprocess.TimeoutExpired("system_profiler", 3)
        rows, _ = self.detect(platform="darwin", machine="arm64", responses=responses)
        self.assertEqual(rows[0]["gpu_name"], "Apple M3 Max")
        self.assertNotIn("gpu_cores", rows[0])

    def test_apple_under_rosetta_and_intel_mac(self):
        responses = self.apple_responses()
        responses["sysctl -n hw.optional.arm64"] = "1\n"
        rows, _ = self.detect(platform="darwin", machine="x86_64", responses=responses)
        self.assertEqual([r["backend"] for r in rows], ["metal"])
        responses["sysctl -n hw.optional.arm64"] = None
        rows, _ = self.detect(platform="darwin", machine="x86_64", responses=responses)
        self.assertEqual(rows, [])

    def test_apple_probes_skipped_off_darwin(self):
        rows, runner = self.detect(platform="linux", machine="arm64", responses=self.apple_responses())
        self.assertEqual(rows, [])
        self.assertFalse(any(Path(a[0]).name in ("sysctl", "system_profiler") for a, _ in runner.calls))

    # Overlay precedence, Win32 safety and robustness -------------------------

    def test_overlay_wins_over_detected_same_id(self):
        self.overlay.write_text(json.dumps({"local_gpus": [
            {"id": "local-0", "gpu_name": "Configured Workstation GPU", "vram_gib": 15.5,
             "port": 18100, "vendor": "nvidia", "backend": "cuda"},
        ]}))
        self.overlay.chmod(0o600)
        rows, _ = self.detect(
            tools={"nvidia-smi"},
            responses={
                "nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader,nounits":
                    "0, NVIDIA GeForce RTX 4090, 24564\n1, NVIDIA RTX A2000, 6138\n",
            },
        )
        self.assertEqual([(r["id"], r["source"]) for r in rows],
                         [("local-0", "overlay"), ("local-1", "nvidia-smi")])
        self.assertEqual(rows[0]["gpu_name"], "Configured Workstation GPU")
        self.assertEqual(rows[0]["port"], 18100)
        self.assertEqual(rows[0]["backend"], "cuda")

    def test_world_readable_overlay_is_ignored(self):
        self.overlay.write_text(json.dumps({"local_gpus": [{"id": "local-0", "gpu_name": "X"}]}))
        self.overlay.chmod(0o644)
        rows, _ = self.detect()
        self.assertEqual(rows, [])

    def test_win32_overlay_and_probe_creationflags_safe(self):
        self.overlay.write_text(json.dumps({"local_gpus": [
            {"id": "win-0", "gpu_name": "Win GPU", "vram_gib": 12.0},
        ]}))
        self.overlay.chmod(0o644)
        fake_os = SimpleNamespace(name="nt", environ=os.environ)
        with patch.object(managed, "os", fake_os):
            rows, runner = self.detect(
                tools={"nvidia-smi"},
                platform="win32",
                responses={
                    "nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader,nounits":
                        "0, NVIDIA GeForce RTX 4080, 16376\n",
                },
            )
        self.assertEqual([r["id"] for r in rows], ["win-0", "local-0"])
        self.assertIn("creationflags", runner.calls[0][1])

    def test_mixed_vendors_coexist_with_distinct_ids(self):
        self.add_card("card1", "0x1002", vram=8 * GIB, product="AMD Radeon RX 7600")
        rows, _ = self.detect(
            tools={"nvidia-smi"},
            responses={"nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader,nounits":
                       "0, NVIDIA GeForce RTX 4070, 8188\n"},
        )
        self.assertEqual([r["id"] for r in rows], ["local-0", "local-amd-0"])

    def test_timeouts_and_missing_binaries_never_raise(self):
        self.add_card("card0", "0x1002", vram=16 * GIB)
        boom = {
            "nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader,nounits":
                subprocess.TimeoutExpired("nvidia-smi", 4),
            "amd-smi static --asic --vram --json": FileNotFoundError("amd-smi"),
            "amd-smi static --json": PermissionError("amd-smi"),
            "amd-smi list --json": subprocess.TimeoutExpired("amd-smi", 4),
            "amd-smi list": OSError("amd-smi"),
            "rocm-smi --showproductname --showmeminfo vram --json": subprocess.TimeoutExpired("rocm-smi", 4),
            "rocm-smi --showproductname --showmeminfo vram": OSError("rocm-smi"),
        }
        rows, runner = self.detect(tools={"nvidia-smi", "amd-smi", "rocm-smi"}, responses=boom)
        # Every tool failed, so the driver-level sysfs fallback still reports the AMD card.
        self.assertEqual([(r["id"], r["backend"]) for r in rows], [("local-amd-0", "vulkan")])
        self.assertEqual(len(runner.calls), 7)
        for argv, kwargs in runner.calls:
            self.assertLessEqual(kwargs["timeout"], 5)

    def test_apple_timeouts_never_raise(self):
        responses = {k: subprocess.TimeoutExpired(k, 2) for k in self.apple_responses()}
        rows, _ = self.detect(platform="darwin", machine="arm64", responses=responses)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["gpu_name"], "Apple Silicon GPU")
        self.assertEqual(rows[0]["vram_gib"], 0.0)

    def test_describe_local_gpu(self):
        self.assertEqual(
            managed.describe_local_gpu({"label": "Apple M3 Max (30-core GPU)", "vram_gib": 27.0,
                                        "backend": "metal", "unified_memory": True}),
            "Apple M3 Max (30-core GPU) · 27.0 GiB unified · Metal",
        )
        self.assertEqual(
            managed.describe_local_gpu({"gpu_name": "AMD Radeon RX 7600", "vram_gib": 8.0, "backend": "vulkan"}),
            "AMD Radeon RX 7600 · 8.0 GiB VRAM · Vulkan",
        )
        self.assertEqual(managed.describe_local_gpu({"id": "desk", "vram_gib": 0}), "desk")


if __name__ == "__main__":
    unittest.main()

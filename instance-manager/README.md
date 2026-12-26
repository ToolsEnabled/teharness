# ToolsEnabled Instance Manager

Run `instance-manager` in your project folder. Choose TESolo for one agent,
TEHarness for an integrated workspace, or Private API for a model endpoint.
You can use an installed CLI without renting a GPU.

## Install

Use Python 3.10 or newer on Linux or macOS. From a local package, run
`bash bootstrap/install.sh`. The installer verifies the files, tests the
commands offline and adds launchers under `~/.local/bin`. Existing independent
clients and saved settings stay in place. If your shell cannot find the
commands, run `bash bootstrap/install.sh --env` and use the PATH line it prints.

Use `bash bootstrap/install.sh --check` to verify the installation or
`bash bootstrap/install.sh --rollback` to restore the previous launchers.
With Node.js 18 or newer you can also use `npm install -g ./path/to/package.tgz`
with a local package archive. The same Python requirement applies.

## Pick a workspace

| Command | What opens |
| --- | --- |
| `instance-manager` | All choices. Use the arrow keys, Enter, number shortcuts or the mouse. Press D to switch the theme. |
| `instance-manager launch --json` | Installed programs and missing requirements. No model calls. |
| `tesolo` or `instance-manager solo` | One agent using ToolsEnabled, a connected Colab or desktop client, or an installed provider CLI. |
| `tesolo codex`, `tesolo grok`, `tesolo gemini`, `tesolo claude` | A native TESolo conversation using that CLI's own sign-in and permissions. Gemini uses agy or gemini. |
| `instance-manager harness` | The full TEHarness workspace with the Instances view open. Requires TEHarness. |
| `instance-manager harness rent` | A new managed GPU for a TEHarness lead. Requires a workspace with managed GPU support. |
| `instance-manager api` | A private model endpoint with no chat window. |

Use `/settings` and `/help` in TESolo. For GPU chats, `/limit` changes the
number of tokens available per model response. `/timeout` changes the wait
for a turn. Provider sessions use the options exposed by the selected CLI.
On a connected Colab or desktop client, `/model` opens the preset controls
for context, concurrent slots, idle time, windows and reply size.
`instance-manager colab pricing` reads current compute-unit usage. Prices
are unavailable for GPUs that Colab does not quote for the selected account.

In TEHarness each managed rental gets a separate lead. The model and
endpoint stay attached to that lead. `instance-manager managed list` shows
the active local registrations. For a separate TEHarness hub the registered
routes are visible in its Instances view. Closing the rental's workspace
window releases that rental. Detaching a lead in another window does not
cancel billing while the rental process is still running.

## Local GPUs

Instance Manager lists the GPUs in this computer next to Colab and rentals.
It finds NVIDIA GPUs with `nvidia-smi` (CUDA); AMD GPUs with `amd-smi` or
`rocm-smi` (ROCm), or on Linux without ROCm from the `amdgpu` driver for
Vulkan builds of llama.cpp; and Apple Silicon GPUs on macOS (Metal). An Apple
GPU shares the computer's memory, so the usable amount is the
`iogpu.wired_limit_mb` setting when it is set and otherwise about three
quarters of the memory. A private `~/.config/tegpu/local-gpus.json` (mode
0600) names or adds GPUs and takes precedence over what is found.
`python3 cli/tegpu_managed.py snapshot` prints the list (`--json` for all
fields). Each check has a short time limit, and a missing tool is
skipped.

## Rent a GPU

Start in [Instance Manager](https://toolsenabled.ai/tegpu/) or run
`instance-manager solo tools`. Direct rentals use SSH and the signed-in
Nebius CLI on your computer. Nebius bills your selected project directly.
Use `instance-manager nebius --live --json` to check prices without allocating.

1. Pick a GPU and host **or** press **M** (or pass `--setup-first`) to configure your entire setup (model, slots/context/preset, auto-stop minutes, and destination) *before* picking a GPU. When a setup is pre-selected, the GPU list shows exact model-sized SSD rates, flags incompatible or OOM GPUs, and jumps straight to Review on Enter.
2. Choose a model, or press **P** for your own single-file GGUF. **T** accepts
   a listed model tag and **U** checks an exact local copy of a listed model.
3. Step 2 opens the unified **Presets & Fine-tune** screen (matching the Colab setup layout): pick a GPU-scoped Pareto preset (**1–5** or **P**: Max Quality, Balanced, Deep Context, Ultra Context, Agent Swarm), adjust shared windows (**I** / **F5**), edit Context (**F2**), Concurrent slots (**F3**), Idle auto-stop (**F4**, 15m default), or Reply tokens (**F6**), and press **T** to fine-tune Quantization, Engram placement, KV pool, KV precision (`FP16`, `FP8`, `Q8_0`, `K8/V4`, `Q4_0`), Subagents, Depth, Compaction budgets, Rental minutes, Turn timeout, and Destination (**O**). Live VRAM/RAM meters and OOM checks update as you tune.
4. Review the project, price, model, duration, and memory check. Incompatible GPUs are blocked; high-risk OOM/crash configs display a critical warning and require typing **RENT UNSAFE** (normal safe rentals require typing **RENT**). Press Enter without typing to cancel.

For a saved [website setup](https://toolsenabled.ai/managed-api/), use
`instance-manager rent --setup FILE --inspect` to read the settings offline,
`--quote-only` to check your project's price or `--open solo` to review
a TESolo rental. Other destinations are `--open harness` and `--open api`.
An existing file is read as data. `--choose` starts a new setup instead.

### Model verification

ToolsEnabled lists reviewed releases in recommended order. They include
Qwen 4 35B, Qwen 3.8 Flash-Next 125B, Qwen 3.8 27B, Nanbeige 4.3 33B,
DeepSeek V4.1 Flash 1214 (3-bit for B300 and 2-bit for B200+), and
GLM 5.3 Flash (NVIDIA NVFP4 for B300 and 4-bit GGUF for B200+).
Disk sizes scale automatically by model (100 GiB standard, 160 GiB for H200
models, 224–352 GiB for B200 models, 288–448 GiB for B300 models). The
installer checks the release digests on the GPU.

Use `--model-file PATH` for a matching Qwen 4 35B or Qwen 3.8 27B weight
file. Use `--personal-gguf PATH` for a different single-file GGUF. Only
choose files from sources you trust. A personal file has no catalog review.
The launcher checks the file structure, memory budget and full SHA-256
before billing. It transfers the file directly over the private tunnel after
confirmation and verifies the copy on the GPU. Actual memory use varies by
model, runtime and context size. A successful file check cannot guarantee
runtime compatibility or model behavior.

Before opening a chat, Instance Manager checks tool support. If a personal
model passes the chat check and fails the tool check, the session shows
**Chat only** and workspace tools stay off. The runtime uses read-only model
weights and has outbound network access. The model API stays on loopback,
reachable through your private SSH tunnel. Local tools use the permissions
you grant on your computer.

### Stop a rental

Keep the computer online until release is confirmed. Close the rental chat
or press Ctrl+C in the API window. The launcher also schedules a local
release at the chosen deadline and a power-off timer on the VM. If cleanup
fails, check the provider console and retry with
`instance-manager rent --release ID` using the exact ID in the original
receipt. Charges can continue until the instance and disk are removed.

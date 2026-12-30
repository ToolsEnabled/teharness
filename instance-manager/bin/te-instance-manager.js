#!/usr/bin/env node
/**
 * Cross-platform entrypoint for te-instance-manager.
 * Locates Python 3.10+ (stdlib only) and spawns the bundled CLI.
 */
const { spawn, spawnSync } = require("child_process");
const os = require("os");
const path = require("path");
const fs = require("fs");

const root = path.join(__dirname, "..");
const cli = path.join(root, "cli", "te-instance-manager");
if (!fs.existsSync(cli)) {
  console.error("te-instance-manager: bundled CLI missing (bad install?)");
  process.exit(1);
}

function findPython() {
  const explicit = process.env.TEHARNESS_PYTHON || process.env.TEGPU_PYTHON;
  if (explicit) return explicit;
  if (process.platform === "win32") {
    for (const [cmd, args] of [["py", ["-3", "-c", "import sys; print(sys.executable)"]], ["python", ["-c", "import sys; print(sys.executable)"]]]) {
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 4000, windowsHide: true });
      if (r && r.status === 0 && r.stdout) {
        const exe = r.stdout.trim().split(/\r?\n/)[0].trim();
        if (exe && !exe.toLowerCase().includes("\\microsoft\\windowsapps\\")) return exe;
      }
    }
    return "python";
  }
  for (const cand of ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "python3"]) {
    if (cand.includes("/") && !fs.existsSync(cand)) continue;
    return cand;
  }
  return "python3";
}

const python = findPython();
const env = {
  ...process.env,
  PYTHONDONTWRITEBYTECODE: "1",
  TEGPU_ROOT: process.env.TEGPU_ROOT || root,
  TEGPU_PICKER_BIN: process.env.TEGPU_PICKER_BIN || path.join(root, "cli", "im_picker.py"),
};
const child = spawn(python, ["-EsB", cli, ...process.argv.slice(2)], { stdio: "inherit", env });
const signals = process.platform === "win32" ? ["SIGTERM", "SIGINT"] : ["SIGHUP", "SIGTERM", "SIGINT"];
const listeners = new Map();
for (const signal of signals) {
  const forward = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(signal); } catch {}
    }
  };
  listeners.set(signal, forward);
  process.on(signal, forward);
}
child.on("error", (err) => {
  console.error(`te-instance-manager: could not run ${python}: ${err.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  for (const [name, listener] of listeners) process.off(name, listener);
  if (signal) process.exit(128 + (os.constants.signals[signal] || 1));
  process.exit(code ?? 0);
});

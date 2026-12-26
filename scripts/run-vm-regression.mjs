#!/usr/bin/env node
// run-vm-regression.mjs — Generic wrapper to run either an external isolated VM/button-pushing
// regression suite (--suite-dir / TEHARNESS_VM_SUITE_DIR) or the built-in hardening test suite.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMain()) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const suiteIdx = process.argv.indexOf('--suite-dir');
  const labelIdx = process.argv.indexOf('--label');
  const suiteDir = (suiteIdx >= 0 && process.argv[suiteIdx + 1]) || process.env.TEHARNESS_VM_SUITE_DIR || '';
  const label = (labelIdx >= 0 && process.argv[labelIdx + 1]) || 'regression';

  if (suiteDir && fs.existsSync(path.join(suiteDir, 'run-vm-suite.sh'))) {
    const res = spawnSync('bash', [path.join(suiteDir, 'run-vm-suite.sh'), root, label], {
      stdio: 'inherit',
      env: process.env,
    });
    process.exit(res.status ?? 1);
  }

  // Fallback: run built-in deterministic hardening gates + regression tests.
  const gateRes = spawnSync(process.execPath, [path.join(root, 'scripts/hardening-gates.mjs'), '--repo', root], {
    stdio: 'inherit',
    env: process.env,
  });
  if (gateRes.status !== 0) process.exit(gateRes.status ?? 1);
  const testRes = spawnSync(process.execPath, ['--test', path.join(root, 'tests/test_retire_harden_20261216.mjs')], {
    stdio: 'inherit',
    env: process.env,
  });
  process.exit(testRes.status ?? 1);
}

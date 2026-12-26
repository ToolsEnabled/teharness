import { mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { tap } from 'node:test/reporters';

// Hubs that tests start through the CLI list themselves in the per-user hub registry under
// $XDG_STATE_HOME/teharness/hubs (server/lib/operator-auth.mjs). Give the test processes their own
// XDG_STATE_HOME so a test run never writes into the real user's state folder. (Windows keeps its
// LOCALAPPDATA: registry entries of exited test hubs are pruned by the next hub that registers.)
let privateStateHome = null;
if (process.platform !== 'win32') {
  privateStateHome = mkdtempSync(path.join(tmpdir(), 'teharness-suite-state-'));
  process.env.XDG_STATE_HOME = privateStateHome;
}

// New TEVault vaults default to the OS credential store on macOS and Windows (server/vendor/connectors/tevault/
// src/key-store.js). Test vaults must not land in the developer's real Keychain or DPAPI store: tests that
// exercise the OS store pass their own policy and a fake or private store.
process.env.TEVAULT_KEY_STORE ??= 'file';

// Tests drive TEHarness's built-in Instance Manager view. Never open the machine's installed shared
// Instance Manager (te-instance-manager pick) from a test terminal: it can start real GPUs.
process.env.TEHARNESS_INSTANCE_MANAGER ??= 'builtin';

// Each test file may start several real hubs and CLI processes. On busy
// workstations those processes can starve one another's HTTP and turn timers.
const files = process.argv.slice(2);
const tests = run({ files, concurrency: Math.min(availableParallelism(), 4) });
tests.on('test:fail', () => { process.exitCode = 1; });
try {
  await pipeline(tests, tap, process.stdout);
} finally {
  if (privateStateHome) rmSync(privateStateHome, { recursive: true, force: true });
}

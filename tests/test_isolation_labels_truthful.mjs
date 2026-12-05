// Tier 2 ("encrypted-folder") keeps a per-workspace keyring and an OS fence, but no run seals the folder, so its
// files are plaintext on disk. Every label and API answer must say what is actually encrypted at rest.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('no user-facing label claims Tier 2 encrypts files while folder sealing is not wired', () => {
  const server = read('server/teharness-server.mjs');
  const sealingWired = /\b(?:sealWorkspaceFolder|unlockWorkspaceFolder|runWithUnlockedFencedWorkspace)\b/.test(server);
  if (sealingWired) return; // Sealing is wired: this guard no longer applies (update the labels and this test).
  for (const file of ['web/index.html', 'web/app.js', 'tui/teharness-tui.mjs', 'server/teharness-server.mjs']) {
    assert.doesNotMatch(read(file), /Encrypted Folders?\b|encrypt folders with/i, `${file} still claims folder encryption`);
  }
  assert.match(read('web/index.html'), /value="encrypted-folder">[^<]*not yet encrypted on disk/);
  const doc = read('docs/WORKSPACE-ISOLATION.md');
  assert.match(doc, /\*\*Tier 2\*\*[^\n]*(?:not yet encrypted on disk|not\*\* automatically encrypt live workspace files on disk)/);
});

test('the hub reports which tiers encrypt workspace files at rest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-tiers-'));
  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: path.join(dir, 'state') });
  try {
    const { url } = await harness.listen();
    const res = await fetch(`${url}/api/workspaces/isolation-host`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.atRestEncryption, { standard: 'host-disk', 'encrypted-folder': 'host-disk', 'microvm-luks2': 'luks2' });
  } finally {
    await harness.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

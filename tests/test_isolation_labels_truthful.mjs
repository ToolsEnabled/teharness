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
  const tier2 = doc.split('\n').find(line => line.includes('**Tier 2**')) || '';
  assert.match(tier2, /not yet encrypted on disk/);
  // No cell of the Tier 2 row may promise folder encryption (the platform column once did).
  assert.doesNotMatch(tier2.replace(/not yet encrypted on disk/g, '').replace(/no folder encryption/g, ''), /folder encryption|encrypted folders?\b/i);
  // The shipped security policy is a user-facing claim too.
  const policy = read('SECURITY.md');
  assert.doesNotMatch(policy, /Tier-2 AES-256-GCM encrypted folders|encrypted folders? with filename hiding/i, 'SECURITY.md still claims Tier-2 folder encryption');
  assert.match(policy, /Tier 2 does not encrypt the folder's files on disk/);
  // README and the other docs must not claim it either.
  for (const file of ['README.md', ...fs.readdirSync(path.join(ROOT, 'docs')).filter(f => f.endsWith('.md')).map(f => `docs/${f}`)]) {
    assert.doesNotMatch(read(file), /Tier-2 AES-256-GCM encrypted folders|encrypted folders? with filename hiding/i, `${file} claims Tier-2 folder encryption`);
  }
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

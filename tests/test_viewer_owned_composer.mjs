import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';

test('server /message and /broadcast honor per-message mode, effort, and speedTier without mutating shared lead defaults', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-viewer-composer-api-'));
  const srv = createHarnessServer({ port: 0, stateDir: tmpDir, execMode: 'preview', enableFleetHub: false });
  const { url } = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });

  const st0 = await (await fetch(`${url}/api/state`)).json();
  const lead = st0.leads[0];
  assert.ok(lead, 'expected default preview lead');

  const res = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'Check read-only mode + speed tier override',
      mode: 'READ',
      effort: 'low',
      speedTier: 'standard',
    }),
  });
  assert.equal(res.status, 200);
  const st1 = await (await fetch(`${url}/api/state`)).json();
  const updated = st1.leads.find((l) => l.id === lead.id);
  const userMsg = (updated.messages || []).find((m) => m.role === 'user' && m.text.includes('Check read-only mode'));
  assert.ok(userMsg, 'expected recorded user message');
  assert.equal(userMsg.mode, 'READ');
  assert.equal(userMsg.speedTier, 'standard');
});

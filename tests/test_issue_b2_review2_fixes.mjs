// Second review of the follow-up batch: findings 2, 3 and 6.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeSeatKey, sanitizeProviderSeats } from '../server/lib/connected-computers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('seat keys that look like credentials are refused everywhere, including past 120 characters', () => {
  assert.equal(sanitizeSeatKey('seat-a'), 'seat-a');
  for (const bad of ['ya29.abcdefghijklmnop', 'eyJhbGciOiJIUzI1NiJ9', '1//0abcdefghijkl', 'glpat-abcdefghijkl', 'xoxb-1234-abcd', 'Bearer', 'two words']) {
    assert.equal(sanitizeSeatKey(bad), null, bad);
  }
  assert.equal(sanitizeSeatKey('x'.repeat(130)), 'x'.repeat(120));
  assert.deepEqual(sanitizeProviderSeats({ claude: 'ya29.abcdefghijklmnop', codex: 'seat-2' }), { codex: 'seat-2' });
  const hub = fs.readFileSync(path.join(ROOT, 'server/teharness-server.mjs'), 'utf8');
  assert.match(hub, /function sanitizeConnectSeatKey\(raw\) \{\n\s+return sanitizeSeatKey\(raw\);\n\s+\}/);
});

test('a queued steer supersedes an interrupted turn only when it is known to be newer', async () => {
  const { reconcileRestart } = await import('../server/lib/restart-recovery.mjs');
  assert.equal(typeof reconcileRestart, 'function');
  const src = fs.readFileSync(path.join(ROOT, 'server/lib/restart-recovery.mjs'), 'utf8');
  assert.match(src, /return Number\.isFinite\(turnStartMs\) && Number\.isFinite\(steerMs\) && steerMs >= turnStartMs;/);
});

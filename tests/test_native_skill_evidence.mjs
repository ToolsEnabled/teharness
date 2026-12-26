// A slash command carries handoff text only when it is known to be a skill (third final review, finding 4).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNativeCommandsRegistry } from '../server/lib/native-commands.mjs';

test('unknown live commands stay control commands; workspace skill files count only inside the workspace', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-skill-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, 'work');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(path.join(work, '.claude', 'commands'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(work, '.claude', 'commands', 'fix-bug.md'), 'Fix the bug.\n');
  fs.writeFileSync(path.join(outside, 'secret.md'), 'x\n');
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(work, '.claude', 'commands', 'linked.md'));
  const reg = createNativeCommandsRegistry({
    isProviderInstalled: () => true,
    probeOverride: async (provider) => provider === 'claude' ? [{ name: 'output-style', args: '[style]', desc: 'Set output style', kind: 'slash' }, { name: 'fix-bug', args: '', desc: '', kind: 'slash' }] : [],
  });
  await reg.refreshProvider('claude', { cwd: work, force: true });
  assert.equal(reg.resolveForProvider('claude', '/output-style concise', { cwd: work }).kind, 'slash');
  assert.equal(reg.resolveForProvider('claude', '/fix-bug crash', { cwd: work }).kind, 'skill');
  assert.equal(reg.resolveForProvider('claude', '/linked', { cwd: work }).kind, 'slash');
  assert.equal(reg.resolveForProvider('claude', '/fix-bug crash', { cwd: null }).kind, 'slash');
});

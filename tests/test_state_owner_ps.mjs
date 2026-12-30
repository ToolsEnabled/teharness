import test from 'node:test';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';

test('ps ownership protects a live hub and releases its claim while its PID is still a zombie', {
  skip: !['darwin', 'linux'].includes(process.platform), timeout: 30000,
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-ps-owner-'));
  afterLifo(t, () => rmDirResilient(dir));
  const module = new URL('../server/lib/state-directory-owner.mjs', import.meta.url);
  const setup = `
    import { claimStateDirectory } from ${JSON.stringify(module.href)};
    // Both children use the packaged ps branch. Linux exercises it with real
    // processes too, so a macOS-only regression is visible in ordinary CI.
    if (process.platform === 'linux') Object.defineProperty(process, 'platform', { value: 'darwin' });
    const dir = process.argv[1];
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', setup + `
    claimStateDirectory(dir);
    console.log('claimed');
    setInterval(() => {}, 1000);
  `, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(owner, 'close');
  afterLifo(t, async () => { owner.kill(); await closed; });
  await Promise.race([
    once(owner.stdout, 'data').then(([chunk]) => assert.match(chunk.toString(), /claimed/)),
    closed.then(() => { throw new Error('Owner exited before claiming the directory'); }),
  ]);

  // This parent cannot reap the owner while spawnSync waits for the verifier.
  const verifier = spawnSync(process.execPath, ['--input-type=module', '-e', setup + `
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { createHash } from 'node:crypto';
    import { readdirSync } from 'node:fs';
    const pid = Number(process.argv[2]);
    const oldStamp = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    const oldToken = createHash('sha256').update(oldStamp).digest('hex').slice(0, 32);
    assert.ok(readdirSync(dir + '/.teharness-writers')[0].includes('.' + oldToken + '.'),
      'A live claim must remain recognizable across upgrades');
    assert.throws(() => claimStateDirectory(dir), { code: 'STATE_DIRECTORY_IN_USE' });
    process.kill(pid, 'SIGKILL');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 5000;
    let state;
    do {
      state = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).trim();
      if (state.startsWith('Z')) break;
      Atomics.wait(wait, 0, 0, 10);
    } while (Date.now() < deadline);
    assert.match(state, /^Z/, 'The former owner must still be an unreaped child');
    process.kill(pid, 0);
    const replacement = claimStateDirectory(dir);
    replacement.release();
  `, dir, String(owner.pid)], { encoding: 'utf8', timeout: 15000 });
  assert.equal(verifier.error, undefined);
  assert.equal(verifier.status, 0, verifier.stderr);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.teharness-writers')), []);
});

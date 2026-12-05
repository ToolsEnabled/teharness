// The SSH passkey source runs `passkey-ctaphid.py --stdio-server` on the view computer. It serves nothing until
// that computer's own opt-in (`teharness passkey share on`, passkey-share.json) says so, and reports the opt-in
// and its target allowlist to the hub, which applies them like a Connect peer's.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  PASSKEY_CTAPHID_SCRIPT_PATH, createWireFrameReader, encodeWireFrame, writeViewPasskeyConfig,
} from '../server/lib/passkey-sharing.mjs';

const skip = process.platform === 'win32' ? 'POSIX helper' : false;

function startServer(home) {
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, 'state'), XDG_RUNTIME_DIR: home,
    TEHARNESS_PASSKEY_MOCK_SERVER: '1', TEHARNESS_NO_TOUCH_OVERLAY: '1', TEHARNESS_IGNORE_EXTERNAL_RELAY: '1',
  };
  const child = spawn('python3', ['-I', '-B', PASSKEY_CTAPHID_SCRIPT_PATH, '--stdio-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const frames = [];
  child.stdout.on('data', createWireFrameReader((frame) => frames.push(Buffer.from(frame))));
  return { child, frames };
}

async function waitFor(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail('timed out');
}

const policies = (frames) => frames.filter((f) => f[0] === 0x50).map((f) => JSON.parse(f.subarray(1).toString('utf8')));

test('SSH passkey source refuses until the view computer opts in, then reports its allowlist', { skip }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-optin-'));
  const { child, frames } = startServer(home);
  try {
    await waitFor(() => policies(frames).length >= 1);
    assert.deepEqual(policies(frames)[0], { enabled: false, allowedTargets: [] });
    await waitFor(() => frames.some((f) => f[0] === 0x48));
    assert.ok(frames.filter((f) => f[0] === 0x48).every((f) => f[1] === 0), 'no key is offered without the opt-in');

    const ident = Buffer.from('01020304', 'hex');
    child.stdin.write(encodeWireFrame(Buffer.concat([Buffer.from('Q'), ident, Buffer.from([0x04])])));
    const refusal = await waitFor(() => frames.find((f) => f[0] === 0x45 && f.subarray(1, 5).equals(ident)));
    assert.equal(refusal[5], 0x27, 'CTAP2_ERR_OPERATION_DENIED');

    // A world-writable opt-in does not count.
    const loose = path.join(home, 'state', 'teharness-other');
    fs.mkdirSync(loose, { recursive: true });
    fs.writeFileSync(path.join(loose, 'passkey-share.json'), JSON.stringify({ enabled: true, updatedAt: '2999-01-01T00:00:00Z' }));
    fs.chmodSync(path.join(loose, 'passkey-share.json'), 0o666);

    writeViewPasskeyConfig(path.join(home, 'state', 'teharness-client'), { enabled: true, allowedTargets: ['workstation-a'] });
    await waitFor(() => policies(frames).some((p) => p.enabled));
    assert.deepEqual(policies(frames).at(-1), { enabled: true, allowedTargets: ['workstation-a'] });
    await waitFor(() => frames.some((f) => f[0] === 0x48 && f[1] === 1));

    // A later `share off` wins.
    writeViewPasskeyConfig(path.join(home, 'state', 'teharness-client'), { enabled: false });
    await waitFor(() => policies(frames).at(-1)?.enabled === false);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

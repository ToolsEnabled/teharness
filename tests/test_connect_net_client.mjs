/**
 * The built-in private-network client (server/lib/connect-net-client.mjs): pinned downloads, separate
 * identities, and the per-user service definitions. No network beyond loopback, no service is installed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NET_CLIENT } from '../server/lib/connect-net-pins.mjs';
import { daemonArgs, ensureNetClient, launchdPlistText, netDownloadOrigin, netLayout, systemdQuote, systemdUnitText,
  verifiedClient, windowsQuote, windowsTaskScript } from '../server/lib/connect-net-client.mjs';

const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const BIN = Buffer.from('fake client bytes');
const LICENSE = Buffer.from('license text');
const pins = { version: '9.9.9', license: { size: LICENSE.length, sha256: sha(LICENSE) },
  platforms: { [`${process.platform}-${process.arch}`]: { file: 'teharness-net', size: BIN.length, sha256: sha(BIN) } } };
const state = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-')), 'state');
const serve = bin => async url => new Response(String(url).endsWith('/LICENSE') ? LICENSE : bin, { status: 200 });
const env = { HOME: os.tmpdir(), TEHARNESS_NET_DOWNLOAD_ORIGIN: 'https://example.net' };

test('pins cover Linux, macOS and Windows on x64 and arm64 with full SHA-256 values', () => {
  assert.deepEqual(Object.keys(NET_CLIENT.platforms).sort(),
    ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
  for (const pin of Object.values(NET_CLIENT.platforms)) {
    assert.match(pin.sha256, /^[0-9a-f]{64}$/);
    assert.ok(pin.size > 10_000_000);
  }
});

test('a matching download is kept and reused without downloading again', async () => {
  const stateDir = state();
  const first = await ensureNetClient({ stateDir, env, pins, fetchImpl: serve(BIN) });
  assert.equal(first.downloaded, true);
  const again = await ensureNetClient({ stateDir, env, pins, fetchImpl: async () => { throw new Error('no download expected'); } });
  assert.equal(again.downloaded, false);
});

test('tampered, oversized or truncated bytes are refused and nothing is left behind', async () => {
  for (const bad of [Buffer.from('fake client bytez'), Buffer.concat([BIN, BIN]), BIN.subarray(0, 4)]) {
    const stateDir = state();
    await assert.rejects(ensureNetClient({ stateDir, env, pins, fetchImpl: serve(bad) }), { code: 'NET_CLIENT_PIN_MISMATCH' });
    const layout = netLayout({ stateDir, env, pins });
    assert.deepEqual(fs.readdirSync(layout.binDir), ['LICENSE']);
  }
});

test('a client changed on disk after download is never accepted', async () => {
  const stateDir = state();
  const { layout } = await ensureNetClient({ stateDir, env, pins, fetchImpl: serve(BIN) });
  fs.writeFileSync(layout.bin, 'fake client bytez');
  assert.throws(() => verifiedClient(layout), { code: 'NET_CLIENT_PIN_MISMATCH' });
});

test('downloads only come from https, and a redirect to plain http is refused', async () => {
  assert.throws(() => netDownloadOrigin('http://example.net'), { code: 'NET_DOWNLOAD_ORIGIN_INVALID' });
  const redirect = async () => new Response(null, { status: 302, headers: { location: 'http://example.net/x' } });
  await assert.rejects(ensureNetClient({ stateDir: state(), env, pins, fetchImpl: redirect }), { code: 'NET_DOWNLOAD_REDIRECT_REFUSED' });
});

test('two Connect identities never share a service, socket or state', () => {
  const a = netLayout({ stateDir: state(), env, pins });
  const b = netLayout({ stateDir: state(), env, pins });
  for (const k of ['serviceId', 'socket', 'daemonState', 'bin']) assert.notEqual(a[k], b[k], k);
});

test('services run the client in userspace mode and quote awkward paths', () => {
  const layout = { ...netLayout({ stateDir: state(), env, pins }), bin: '/home/user/a b/$x%y/teharness-net' };
  assert.ok(daemonArgs(layout).includes('--tun=userspace-networking'));
  assert.ok(systemdUnitText(layout).includes(systemdQuote(layout.bin)));
  assert.equal(systemdQuote('a$b%c'), '"a$$b%%c"');
  assert.match(launchdPlistText({ ...layout, bin: '/Users/user/a&b/teharness-net' }), /a&amp;b/);
  assert.equal(windowsQuote('C:\\a b\\'), '"C:\\a b\\\\"');
  assert.match(windowsTaskScript('install'), /-RunLevel Limited/);
});

// packaging/install.sh downloads over HTTPS only: plain HTTP is accepted solely for a loopback test server, and no
// redirect may downgrade to HTTP. A fake curl first on PATH records the arguments of the first download and fails
// it, so nothing is fetched or installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const INSTALL_SH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../packaging/install.sh');
// install.sh has standalone bundles for macOS (any arch) and Linux x86-64 only; elsewhere it stops before downloading.
const supported = process.platform === 'darwin' || (process.platform === 'linux' && process.arch === 'x64');

function runInstall(t, baseUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-install-sh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'curl-args.txt');
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$CURL_ARGS_LOG"\nexit 22\n', { mode: 0o755 });
  const run = spawnSync('/bin/sh', [INSTALL_SH, '--prefix', path.join(dir, 'prefix')], {
    env: {
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: dir,
      TMPDIR: dir,
      CURL_ARGS_LOG: log,
      TEHARNESS_DOWNLOAD_BASE: baseUrl,
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  const curlArgs = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : null;
  return { status: run.status, stderr: run.stderr, curlArgs, prefixWritten: fs.existsSync(path.join(dir, 'prefix')) };
}

function flagValue(args, flag) {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
}

test('HTTPS downloads allow only HTTPS, including redirects', { skip: !supported && 'no standalone bundle for this platform' }, (t) => {
  const result = runInstall(t, 'https://downloads.example.com/teharness/0.1.0/');
  assert.notEqual(result.status, 0, 'the fake curl fails the download');
  assert.ok(result.curlArgs, 'curl was invoked');
  assert.equal(flagValue(result.curlArgs, '--proto'), '=https');
  assert.equal(flagValue(result.curlArgs, '--proto-redir'), '=https');
  assert.equal(result.curlArgs.at(-1), 'https://downloads.example.com/teharness/0.1.0/SHA256SUMS.txt');
  assert.equal(result.prefixWritten, false);
});

test('plain HTTP is accepted only for a loopback test server, still without HTTP redirects',
  { skip: !supported && 'no standalone bundle for this platform' }, (t) => {
    for (const base of ['http://127.0.0.1:8123', 'http://localhost:8123/assets', 'http://[::1]:8123']) {
      const result = runInstall(t, base);
      assert.ok(result.curlArgs, `curl was invoked for ${base}`);
      assert.equal(flagValue(result.curlArgs, '--proto'), '=http', base);
      assert.equal(flagValue(result.curlArgs, '--proto-redir'), '=https', base);
    }
  });

test('any other URL is refused before anything is downloaded', { skip: !supported && 'no standalone bundle for this platform' }, (t) => {
  for (const base of [
    'http://downloads.example.com/teharness/0.1.0',
    'http://127.0.0.1:80@example.com/teharness',
    'http://localhost.example.com/teharness',
    'http://127.0.0.1.example.com/teharness',
    'ftp://downloads.example.com/teharness',
    'file:///tmp/teharness',
    'downloads.example.com/teharness',
  ]) {
    const result = runInstall(t, base);
    assert.equal(result.status, 1, base);
    assert.equal(result.curlArgs, null, `curl must not run for ${base}`);
    assert.match(result.stderr, /an https:\/\/ URL is required/, base);
  }
});

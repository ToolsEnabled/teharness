import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_OUT_DIR,
  MANIFEST_FILENAME,
  SHOT_SPECS,
  parsePngHeader,
  readPackageVersion,
  sha256Hex,
  verifyShotsDir,
} from '../scripts/refresh-site-shots.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(ROOT_DIR, 'scripts', 'refresh-site-shots.mjs');

function makeSyntheticPng(width, height) {
  // Minimal valid PNG header (signature + IHDR chunk + IEND chunk) for fast unit tests.
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const ihdrCrc = Buffer.alloc(4);
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]);
}

function buildSyntheticShotsDir({ versionOverride = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-shots-test-'));
  const version = versionOverride || readPackageVersion(ROOT_DIR);
  const shots = {};
  for (const spec of SHOT_SPECS) {
    const w = spec.kind === 'gui' ? 1440 : 1320;
    const h = spec.kind === 'gui' ? 900 : 824;
    const png = makeSyntheticPng(w, h);
    fs.writeFileSync(path.join(dir, spec.file), png);
    shots[spec.key] = {
      file: spec.file,
      width: w,
      height: h,
      bytes: png.length,
      sha256: sha256Hex(png),
    };
  }
  const manifest = {
    version,
    uiBuildId: crypto.createHash('sha256').update('synthetic').digest('hex').slice(0, 12),
    capturedAt: new Date().toISOString(),
    source: 'teharness-current-build',
    shots,
  };
  fs.writeFileSync(path.join(dir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

test('parsePngHeader validates PNG signature and IHDR dimensions', () => {
  const valid = parsePngHeader(makeSyntheticPng(1440, 900));
  assert.equal(valid.valid, true);
  assert.equal(valid.width, 1440);
  assert.equal(valid.height, 900);

  const badMagic = parsePngHeader(Buffer.from('not-a-png-file-at-all-1234567890'));
  assert.equal(badMagic.valid, false);

  const shortBuf = parsePngHeader(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal(shortBuf.valid, false);
});

test('refresh-site-shots --check-only passes on valid synthetic shots and fails on planted stale version', () => {
  const okDir = buildSyntheticShotsDir();
  const staleDir = buildSyntheticShotsDir({ versionOverride: '0.0.1-stale' });
  try {
    const passRun = spawnSync(process.execPath, [SCRIPT_PATH, '--check-only', '--out', okDir], {
      encoding: 'utf8',
    });
    assert.equal(passRun.status, 0, `expected exit 0, got ${passRun.status}: ${passRun.stdout} ${passRun.stderr}`);
    const passJson = JSON.parse(passRun.stdout.trim());
    assert.equal(passJson.ok, true);
    assert.equal(passJson.version, readPackageVersion(ROOT_DIR));
    assert.equal(passJson.shotsCount, 5);

    const staleRun = spawnSync(process.execPath, [SCRIPT_PATH, '--check-only', '--out', staleDir], {
      encoding: 'utf8',
    });
    assert.equal(staleRun.status, 1, 'stale manifest version must fail --check-only');
    const staleJson = JSON.parse(staleRun.stdout.trim());
    assert.equal(staleJson.ok, false);
    assert.ok(
      staleJson.errors.some((e) => /Manifest version mismatch/i.test(e)),
      `expected version mismatch error, got: ${JSON.stringify(staleJson.errors)}`
    );
  } finally {
    fs.rmSync(okDir, { recursive: true, force: true });
    fs.rmSync(staleDir, { recursive: true, force: true });
  }
});

test('verifyShotsDir detects corrupted PNG bytes, SHA-256 tamper, and missing files', () => {
  const dir = buildSyntheticShotsDir();
  try {
    // 1. Corrupt PNG header
    fs.writeFileSync(path.join(dir, 'gui-dark.png'), Buffer.from('corrupt-bytes-not-a-png-file'));
    const corruptRes = verifyShotsDir(dir, { rootDir: ROOT_DIR });
    assert.equal(corruptRes.ok, false);
    assert.ok(corruptRes.errors.some((e) => /Invalid PNG header/i.test(e)));

    // 2. Restore valid PNG with different dimensions/bytes so SHA-256 + dimension mismatch triggers
    fs.writeFileSync(path.join(dir, 'gui-dark.png'), makeSyntheticPng(1280, 720));
    const tamperRes = verifyShotsDir(dir, { rootDir: ROOT_DIR });
    assert.equal(tamperRes.ok, false);
    assert.ok(tamperRes.errors.some((e) => /SHA-256 mismatch/i.test(e)));

    // 3. Remove a required shot file completely
    fs.unlinkSync(path.join(dir, 'tui-hero.png'));
    const missingRes = verifyShotsDir(dir, { rootDir: ROOT_DIR });
    assert.equal(missingRes.ok, false);
    assert.ok(missingRes.errors.some((e) => /Missing screenshot file: tui-hero\.png/i.test(e)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('site-preview/assets/shots/ manifest and all 5 real PNGs are valid, fresh, and D74-clean', () => {
  const pkgVersion = readPackageVersion(ROOT_DIR);
  const res = verifyShotsDir(DEFAULT_OUT_DIR, { rootDir: ROOT_DIR, expectedVersion: pkgVersion });
  assert.equal(res.ok, true, `site-preview/assets/shots failed verification: ${res.errors.join('; ')}`);
  assert.equal(res.manifest.version, pkgVersion);
  assert.equal(res.manifest.source, 'teharness-current-build');
  assert.match(res.manifest.uiBuildId, /^[a-f0-9]{12}$/);

  for (const spec of SHOT_SPECS) {
    const entry = res.manifest.shots[spec.key];
    assert.ok(entry, `missing manifest entry for ${spec.key}`);
    assert.equal(entry.file, spec.file);
    assert.ok(entry.width >= 640 && entry.height >= 360, `unexpected dimensions for ${spec.file}`);
    assert.ok(entry.bytes > 1000, `expected non-trivial PNG for ${spec.file}`);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
  }

  // Ensure manifest JSON contains zero local user paths or private network strings.
  const rawManifest = fs.readFileSync(path.join(DEFAULT_OUT_DIR, MANIFEST_FILENAME), 'utf8');
  assert.doesNotMatch(rawManifest, /(?:\/[h]ome\/|\/[U]sers\/)[A-Za-z0-9._-]+/);
  assert.doesNotMatch(rawManifest, /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/);

  // Confirm CLI --check-only exits 0 against the repo's default output dir.
  const cli = spawnSync(process.execPath, [SCRIPT_PATH, '--check-only'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, `CLI --check-only failed: ${cli.stdout} ${cli.stderr}`);
  const parsed = JSON.parse(cli.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.shotsCount, 5);
});

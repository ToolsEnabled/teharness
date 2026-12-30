import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TUI_PATH = path.resolve(__dirname, '../tui/teharness-tui.mjs');

// Locked Terminal Color Scheme hashes (Dark Obsidian + Porcelain Light palettes
// and syncActivePalette in tui/teharness-tui.mjs). Do not modify these constants
// without explicit owner approval.
// 2026-12-23: only bgReply changed (dark #0E0E13, light #F2F4F8), so that the box of an answer stands out very slightly, as the owner asked.
const LOCKED_FULL_SHA256 = '5480dbf5be37303a1e3f2278b5e759af74e443c86db3d4e5011980eb8b99e1d0';
const LOCKED_DARK_SHA256_PREFIX = '8d1dd881250ae19f';
const LOCKED_LIGHT_SHA256_PREFIX = '89b7c8dd29a1bc52';

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readLockedBlocks() {
  const src = fs.readFileSync(TUI_PATH, 'utf8');
  const iC = src.indexOf('const C = {');
  const iPL = src.indexOf('const PALETTE_LIGHT = {');
  const iSync = src.indexOf('function syncActivePalette');
  const iViews = src.indexOf('const VIEWS = [');
  assert.ok(iC >= 0, 'Missing marker: const C = {');
  assert.ok(iPL > iC, 'Missing or misordered marker: const PALETTE_LIGHT = {');
  assert.ok(iSync > iPL, 'Missing or misordered marker: function syncActivePalette');
  assert.ok(iViews > iSync, 'Missing or misordered marker: const VIEWS = [');
  return {
    full: src.slice(iC, iViews),
    dark: src.slice(iC, iPL),
    light: src.slice(iPL, iSync),
  };
}

test('TUI terminal color scheme full block matches owner-locked SHA-256', () => {
  const { full } = readLockedBlocks();
  assert.equal(
    full.length,
    9627,
    `Locked TUI color scheme block length changed (${full.length} !== 9627); explicit owner approval required.`,
  );
  assert.equal(
    sha256Hex(full),
    LOCKED_FULL_SHA256,
    'Locked TUI color scheme block (C, RD, PALETTE_DARK, RD_DARK, PALETTE_LIGHT, RD_LIGHT, syncActivePalette) was modified without explicit owner approval.',
  );
});

test('TUI Dark Obsidian palette sub-block matches owner-locked SHA-256 prefix', () => {
  const { dark } = readLockedBlocks();
  const actual = sha256Hex(dark);
  assert.ok(
    actual.startsWith(LOCKED_DARK_SHA256_PREFIX),
    `Dark Obsidian palette hash mismatch: got ${actual.slice(0, 16)}, expected prefix ${LOCKED_DARK_SHA256_PREFIX}`,
  );
});

test('TUI Porcelain Light palette sub-block matches owner-locked SHA-256 prefix', () => {
  const { light } = readLockedBlocks();
  const actual = sha256Hex(light);
  assert.ok(
    actual.startsWith(LOCKED_LIGHT_SHA256_PREFIX),
    `Porcelain Light palette hash mismatch: got ${actual.slice(0, 16)}, expected prefix ${LOCKED_LIGHT_SHA256_PREFIX}`,
  );
});

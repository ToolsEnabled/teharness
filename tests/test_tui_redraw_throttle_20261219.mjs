#!/usr/bin/env node
// Regression test for Plan A redraw & refresh throttling in TEHarness TUI.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mi = await import(path.join(ROOT, 'server/lib/model-instances.mjs'));
const tuiSrc = fs.readFileSync(path.join(ROOT, 'tui/teharness-tui.mjs'), 'utf8');

// 1. Pricing & idle refresh intervals are >= 2 minutes everywhere
assert.ok(mi.INSTANCE_PRICING_TTL_MS >= 120_000, `INSTANCE_PRICING_TTL_MS=${mi.INSTANCE_PRICING_TTL_MS}`);
const autoMatch = /const INSTANCES_AUTO_REFRESH_MS\s*=\s*([0-9_]+);/.exec(tuiSrc);
assert.ok(autoMatch, 'INSTANCES_AUTO_REFRESH_MS missing');
assert.ok(Number(autoMatch[1].replace(/_/g, '')) >= 120_000, `INSTANCES_AUTO_REFRESH_MS=${autoMatch[1]}`);

const slotMatch = /const SLOT_RENTALS_REFRESH_MS\s*=\s*([0-9_]+);/.exec(tuiSrc);
assert.ok(slotMatch, 'SLOT_RENTALS_REFRESH_MS missing');
assert.ok(Number(slotMatch[1].replace(/_/g, '')) >= 120_000, `SLOT_RENTALS_REFRESH_MS=${slotMatch[1]}`);

// 2. Background refresh suppresses no-op redraws via instancesSnapshotDigest
assert.ok(tuiSrc.includes('function instancesSnapshotDigest('), 'instancesSnapshotDigest missing');
assert.ok(tuiSrc.includes('if (!background || instancesSnapshotDigest(iv) !== beforeDigest)'), 'no-op redraw guard missing');

// 3. Spinner does not repaint 4x/sec while sitting idle in instances view
assert.ok(tuiSrc.includes("if (ui.view === 'instances' && !ui.instancesView?.busy) return;"), 'idle instances spinner guard missing');

// 4. Full-screen repaints (`scheduleRender(true)`) are strictly limited to resize, Ctrl+L, resumeTerminal, theme, and view switches
const forceFullCalls = tuiSrc.match(/scheduleRender\(\s*true\s*\)/g) || [];
assert.ok(forceFullCalls.length <= 7, `expected <=7 scheduleRender(true) sites, found ${forceFullCalls.length}`);

console.log(`PASS test_tui_redraw_throttle_20261219 (forceFull=${forceFullCalls.length})`);

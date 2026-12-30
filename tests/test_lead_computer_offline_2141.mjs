// B4 (2026-12-09): an enrolled but offline Connect work computer must produce the honest
// lead_computer_offline reason, never the flat folder-selection message. Regression tests for
// the 2026-12-09 Windows helper crash incident, following this lane's pure-lib test convention.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyLeadComputerRefusal } from '../server/lib/auto-worker-placement.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = fs.readFileSync(path.join(HERE, '..', 'server', 'teharness-server.mjs'), 'utf8');
const LOCAL = 'local';
const offline = { status: 'offline', allowWorkers: true, deviceWorkAllowed: true, label: 'Workstation-A' };
const viewer = { status: 'offline', allowWorkers: false, deviceWorkAllowed: false, label: 'Viewer-Only' };
const lookup = id => (id === 'pair-a' ? offline : id === 'pair-b' ? viewer : null);

test('an offline Connect work computer is reported as offline, not as a folder problem', () => {
  const refusal = classifyLeadComputerRefusal({ computerId: 'pair-a', lookup }, LOCAL);
  assert.equal(refusal.error, 'lead_computer_offline');
  assert.match(refusal.message, /Workstation-A is offline/);
  assert.match(refusal.message, /wake it or pick another computer in this workspace/);
});

test('a viewer-only or paused machine keeps the ordinary not-allowed refusal', () => {
  const refusal = classifyLeadComputerRefusal({ computerId: 'pair-b', lookup }, LOCAL);
  assert.equal(refusal.error, 'lead_computer_not_allowed');
  assert.match(refusal.message, /attached workspace folder/);
});

test('an unknown or local target keeps the ordinary not-allowed refusal', () => {
  for (const computerId of ['pair-unknown', LOCAL, '', null, undefined]) {
    const refusal = classifyLeadComputerRefusal({ computerId, lookup }, LOCAL);
    assert.equal(refusal.error, 'lead_computer_not_allowed', String(computerId));
  }
});

test('a throwing lookup degrades to the ordinary refusal instead of crashing', () => {
  const refusal = classifyLeadComputerRefusal({ computerId: 'pair-a', lookup: () => { throw Error('boom'); } }, LOCAL);
  assert.equal(refusal.error, 'lead_computer_not_allowed');
});

test('every lead placement refusal site uses the shared classifier', () => {
  assert.match(SERVER, /function leadPlacementRefusal\(lead\) \{\s*\n\s*return classifyLeadComputerRefusal\(/);
  const flat = SERVER.match(/error: 'lead_computer_not_allowed', message: 'Choose an attached workspace folder on a computer with worker permission\.' \}/g) || [];
  // The classifier fallback and refuseLeadPlacement's no-lead default are the only legal copies.
  assert.ok(flat.length <= 2, `flat folder messages must not be duplicated at handler sites: ${flat.length}`);
  assert.match(SERVER, /return \{ status: 403, body: \{ ok: false, \.\.\.leadPlacementRefusal\(lead\) \} \}/);
  assert.equal(SERVER.match(/refuseLeadPlacement\(res\);/g)?.length ?? 0, 0, 'every refuseLeadPlacement call passes its lead');
  // The cross-computer reach folder branch distinguishes an offline Connect machine too.
  assert.match(SERVER, /const cc = findConnectLeadComputerSync\(row\.id\);/);
});
// Every configured Colab account is visible and selectable in the Instance Manager, with what it can
// start right now; no invented slot limits; switching answers at once (2026-12-20).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  extractLivePricing, colabAccountRows, colabAccountShortStatus, instanceRateLabel,
  formatCloudAccountsSummary, formatCloudAccountCorner, formatLeadInstanceBadge,
} from '../server/lib/model-instances.mjs';
import { formatCloudAccountsTable } from '../bin/instance-manager-command.mjs';

const now = Date.now();
const epoch = now / 1000 - 5;
const allTargets = (eligible) => Object.fromEntries(['t4', 'l4', 'a100-40', 'a100', 'g4', 'h100']
  .map((id) => [id, { rate_cu_hr: null, live_now: false, source: 'unavailable', eligible: eligible.includes(id) }]));

function pricingPayload(active) {
  return {
    ok: true, source: 'colab_ccu', fetched_epoch: epoch, active_profile: active,
    account_order: ['te', '21', '95', '96'],
    accounts: {
      te: { balance_cu: 262.24, rate_cu_hr: 0, assignments_count: 0, eligible_gpus: ['H100', 'G4', 'A100', 'L4', 'T4'], sampled_epoch: epoch, targets: allTargets(['t4', 'l4', 'a100-40', 'a100', 'g4', 'h100']) },
      95: { balance_cu: 0, rate_cu_hr: 0, assignments_count: 0, eligible_gpus: ['T4'], sampled_epoch: epoch, targets: allTargets(['t4']) },
      21: { balance_cu: 0, rate_cu_hr: 0, assignments_count: 0, eligible_gpus: ['T4'], sampled_epoch: epoch, targets: allTargets(['t4']) },
      96: { balance_cu: 0, rate_cu_hr: 0, assignments_count: 0, eligible_gpus: [], sampled_epoch: epoch, targets: allTargets([]) },
    },
    targets: allTargets(active === 'te' ? ['t4', 'l4', 'a100-40', 'a100', 'g4', 'h100'] : ['t4']),
  };
}

const accountStatus = {
  ok: true, mode: 'te', effective_profile: 'te',
  accounts: [
    { key: 'te', account: 'owner@example.test', authenticated: true, balance_cu: 262.24, active_assignments: 0, max_assignments: null, free_slots: null, active: true, eligible_gpus: ['H100', 'G4', 'A100', 'L4', 'T4'] },
    { key: '21', account: 'a21@example.test', authenticated: true, balance_cu: 0, active_assignments: 0, max_assignments: null, free_slots: null, active: false, eligible_gpus: ['T4'] },
    { key: '95', account: 'a95@example.test', authenticated: true, balance_cu: 0, active_assignments: 0, max_assignments: null, free_slots: null, active: false, eligible_gpus: ['T4'] },
    { key: '96', account: 'a96@example.test', authenticated: true, balance_cu: 0, active_assignments: 0, max_assignments: null, free_slots: null, active: false, eligible_gpus: null },
  ],
};

test('pricing keeps every account, in runner order, with what each can start', () => {
  const pr = extractLivePricing(pricingPayload('te'), null, now);
  assert.deepEqual(pr.accounts.map((a) => a.key), ['te', '21', '95', '96']);
  const byKey = Object.fromEntries(pr.accounts.map((a) => [a.key, a]));
  assert.equal(byKey.te.selected, true);
  assert.deepEqual(byKey['21'].eligible, ['t4']);
  assert.deepEqual(byKey['96'].eligible, []);
  assert.equal(colabAccountShortStatus(byKey.te), '262 CU');
  assert.equal(colabAccountShortStatus(byKey['21']), 'T4 free');
  assert.equal(colabAccountShortStatus(byKey['96']), '0 CU');
});

test('GPU rows say Needs CU / Free tier for a zero-CU account', () => {
  const pr = extractLivePricing(pricingPayload('21'), null, now);
  assert.equal(instanceRateLabel(pr, 'l4', now), 'Needs CU');
  assert.equal(instanceRateLabel(pr, 'h100', now), 'Needs CU');
  assert.equal(instanceRateLabel(pr, 't4', now), 'Free tier');
  const te = extractLivePricing(pricingPayload('te'), null, now);
  assert.equal(instanceRateLabel(te, 'l4', now), 'No quote');
});

test('account rows merge emails and order from account status', () => {
  const rows = colabAccountRows(extractLivePricing(pricingPayload('te'), null, now), accountStatus);
  assert.deepEqual(rows.map((r) => r.key), ['te', '21', '95', '96']);
  assert.equal(rows[1].account, 'a21@example.test');
  const fromStatusOnly = colabAccountRows(null, accountStatus);
  assert.equal(colabAccountShortStatus(fromStatusOnly[1]), 'T4 free');
  assert.equal(colabAccountShortStatus(fromStatusOnly[3]), '0 CU');
});

test('summaries never invent a 2-slot limit', () => {
  const text = formatCloudAccountsSummary(accountStatus);
  assert.ok(!/free \(\d\/\d used\)/.test(text), text);
  assert.match(text, /21 \(a21@example\.test\): 0\.0 CU, T4 free only, idle/);
  assert.match(text, /\*te \(owner@example\.test\): 262\.2 CU, idle/);
  const corner = formatCloudAccountCorner({ profile: 'te', account: 'owner@example.test', authenticated: true, balanceCu: 262.2, activeAssignments: 0, maxAssignments: 2, freeSlots: 2 });
  assert.ok(!corner.includes('free ('), corner);
  const badge = formatLeadInstanceBadge({ id: 'l', provider: 'custom', modelInstance: { target: 'h100', slot: 1 } }, null, { profile: 'te', balanceCu: 262, freeSlots: 2, maxAssignments: 2, activeAssignments: 0 });
  assert.ok(!/\bte\b|CU/.test(badge.text) && !badge.text.includes('free ('), badge.text);
});

test('CLI account table lists every account with what it can start', () => {
  const text = formatCloudAccountsTable({ ...accountStatus, cached: true, cachedAgeSeconds: 12 });
  const lines = text.split('\n');
  assert.match(lines[0], /selected: te · checked 12s ago/);
  assert.match(lines[1], /● te\s+owner@example\.test\s+262\.2 CU\s+any GPU\s+idle/);
  assert.match(lines[2], /21\s+a21@example\.test\s+0\.0 CU\s+T4 \(free tier\)/);
  assert.match(lines[4], /96\s+a96@example\.test\s+0\.0 CU\s+needs CU/);
  assert.match(lines[5], /teharness im account <key\|auto>/);
});

test('TUI shows the account strip, advertises c, and switches without waiting', () => {
  const src = readFileSync(new URL('../tui/teharness-tui.mjs', import.meta.url), 'utf8');
  assert.ok(src.includes('function instancesAccountStrip('));
  assert.equal((src.match(/[^ ]instancesAccountStrip\(iv, /g) || []).length, 3, 'three render sites');
  assert.ok(src.includes("c Colab account"));
  const cyc = src.slice(src.indexOf('async function cycleInstancesViewAccount()'), src.indexOf('async function commitInstancesViewAccount('));
  assert.ok(cyc.includes('iv.accountPending = next;') && cyc.includes('setTimeout('), 'highlight first, send after a pause');
  assert.ok(!cyc.includes("apiCall('/api/instances/accounts/use'"), 'no blocking switch on keypress');
});

test('hub answers account status from cache and refreshes in the background', () => {
  const src = readFileSync(new URL('../server/lib/instance-routes.mjs', import.meta.url), 'utf8');
  const route = src.slice(src.indexOf("pathname === '/api/instances/accounts')"), src.indexOf("pathname === '/api/instances/accounts/use'"));
  assert.ok(route.includes('cached: true') && route.includes('void refreshAccountStatus()'));
  assert.ok(src.includes('accounts: latestCloudAccountsList,'));
});

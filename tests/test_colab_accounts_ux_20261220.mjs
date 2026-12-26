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
    account_order: ['main', 'a1', 'a2', 'a3'],
    accounts: {
      main: { balance_cu: 262.24, rate_cu_hr: 0, assignments_count: 0, eligible_gpus: ['H100', 'G4', 'A100', 'L4', 'T4'], sampled_epoch: epoch, targets: allTargets(['t4', 'l4', 'a100-40', 'a100', 'g4', 'h100']) },
      a2: { balance_cu: 0, rate_cu_hr: 0, assignments_count: 0, eligible_gpus: ['T4'], sampled_epoch: epoch, targets: allTargets(['t4']) },
      a1: { balance_cu: 0, rate_cu_hr: 0, assignments_count: 0, eligible_gpus: ['T4'], sampled_epoch: epoch, targets: allTargets(['t4']) },
      a3: { balance_cu: 0, rate_cu_hr: 0, assignments_count: 0, eligible_gpus: [], sampled_epoch: epoch, targets: allTargets([]) },
    },
    targets: allTargets(active === 'main' ? ['t4', 'l4', 'a100-40', 'a100', 'g4', 'h100'] : ['t4']),
  };
}

const accountStatus = {
  ok: true, mode: 'main', effective_profile: 'main',
  accounts: [
    { key: 'main', account: 'primary@example.com', authenticated: true, balance_cu: 262.24, active_assignments: 0, max_assignments: null, free_slots: null, active: true, eligible_gpus: ['H100', 'G4', 'A100', 'L4', 'T4'] },
    { key: 'a1', account: 'acct1@example.com', authenticated: true, balance_cu: 0, active_assignments: 0, max_assignments: null, free_slots: null, active: false, eligible_gpus: ['T4'] },
    { key: 'a2', account: 'acct2@example.com', authenticated: true, balance_cu: 0, active_assignments: 0, max_assignments: null, free_slots: null, active: false, eligible_gpus: ['T4'] },
    { key: 'a3', account: 'acct3@example.com', authenticated: true, balance_cu: 0, active_assignments: 0, max_assignments: null, free_slots: null, active: false, eligible_gpus: null },
  ],
};

test('pricing keeps every account, in runner order, with what each can start', () => {
  const pr = extractLivePricing(pricingPayload('main'), null, now);
  assert.deepEqual(pr.accounts.map((a) => a.key), ['main', 'a1', 'a2', 'a3']);
  const byKey = Object.fromEntries(pr.accounts.map((a) => [a.key, a]));
  assert.equal(byKey.main.selected, true);
  assert.deepEqual(byKey.a1.eligible, ['t4']);
  assert.deepEqual(byKey.a3.eligible, []);
  assert.equal(colabAccountShortStatus(byKey.main), '262 CU');
  assert.equal(colabAccountShortStatus(byKey.a1), 'T4 free');
  assert.equal(colabAccountShortStatus(byKey.a3), '0 CU');
});

test('GPU rows say Needs CU / Free tier for a zero-CU account', () => {
  const pr = extractLivePricing(pricingPayload('a1'), null, now);
  assert.equal(instanceRateLabel(pr, 'l4', now), 'Needs CU');
  assert.equal(instanceRateLabel(pr, 'h100', now), 'Needs CU');
  assert.equal(instanceRateLabel(pr, 't4', now), 'Free tier');
  const te = extractLivePricing(pricingPayload('main'), null, now);
  assert.equal(instanceRateLabel(te, 'l4', now), 'No quote');
});

test('account rows merge emails and order from account status', () => {
  const rows = colabAccountRows(extractLivePricing(pricingPayload('main'), null, now), accountStatus);
  assert.deepEqual(rows.map((r) => r.key), ['main', 'a1', 'a2', 'a3']);
  assert.equal(rows[1].account, 'acct1@example.com');
  const fromStatusOnly = colabAccountRows(null, accountStatus);
  assert.equal(colabAccountShortStatus(fromStatusOnly[1]), 'T4 free');
  assert.equal(colabAccountShortStatus(fromStatusOnly[3]), '0 CU');
});

test('summaries never invent a 2-slot limit', () => {
  const text = formatCloudAccountsSummary(accountStatus);
  assert.ok(!/free \(\d\/\d used\)/.test(text), text);
  assert.match(text, /a1 \(acct1@example\.com\): 0\.0 CU, T4 free only, idle/);
  assert.match(text, /\*main \(primary@example\.com\): 262\.2 CU, idle/);
  const corner = formatCloudAccountCorner({ profile: 'main', account: 'primary@example.com', authenticated: true, balanceCu: 262.2, activeAssignments: 0, maxAssignments: 2, freeSlots: 2 });
  assert.ok(!corner.includes('free ('), corner);
  const badge = formatLeadInstanceBadge({ id: 'l', provider: 'custom', modelInstance: { target: 'h100', slot: 1 } }, null, { profile: 'main', balanceCu: 262, freeSlots: 2, maxAssignments: 2, activeAssignments: 0 });
  assert.ok(!/\bmain\b|CU/.test(badge.text) && !badge.text.includes('free ('), badge.text);
});

test('CLI account table lists every account with what it can start', () => {
  const text = formatCloudAccountsTable({ ...accountStatus, cached: true, cachedAgeSeconds: 12 });
  const lines = text.split('\n');
  assert.match(lines[0], /selected: main · checked 12s ago/);
  assert.match(lines[1], /● main\s+primary@example\.com\s+262\.2 CU\s+any GPU\s+idle/);
  assert.match(lines[2], /a1\s+acct1@example\.com\s+0\.0 CU\s+T4 \(free tier\)/);
  assert.match(lines[4], /a3\s+acct3@example\.com\s+0\.0 CU\s+needs CU/);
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

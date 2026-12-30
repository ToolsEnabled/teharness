import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountUnavailableReason } from '../server/lib/telogins-local.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const unavailable = (extra = {}) => ({ catalog: { status: 'unavailable' }, ...extra });

test('an unavailable subscription gives its reason from the note, in plain words', () => {
  assert.equal(accountUnavailableReason(unavailable({ note: 'team \u00b7 unauthenticated \u00b7 usage unknown' })), 'signed out');
  assert.equal(accountUnavailableReason(unavailable({ note: 'team \u00b7 expired \u00b7 7d 15% used (previous reading)' })), 'sign-in expired');
  assert.equal(accountUnavailableReason(unavailable({ note: 'pro \u00b7 identity_unverified \u00b7 usage unknown' })), 'identity unverified');
});

test('a reason stored in the catalog wins over the note', () => {
  assert.equal(accountUnavailableReason({ catalog: { status: 'unavailable', reason: 'expired' }, note: 'team \u00b7 unauthenticated \u00b7 x' }), 'sign-in expired');
});

test('no reason is shown for an available, placeholder or unexplained subscription, or for odd text', () => {
  assert.equal(accountUnavailableReason({ catalog: { status: 'ready' }, note: 'team \u00b7 unauthenticated \u00b7 x' }), null);
  assert.equal(accountUnavailableReason({ catalog: { status: 'unavailable', placeholder: true }, note: 'a \u00b7 b \u00b7 c' }), null);
  assert.equal(accountUnavailableReason(unavailable({ note: 'Default CLI profile: switched off here.' })), null);
  assert.equal(accountUnavailableReason(unavailable({ note: 'team \u00b7 someone@example.com \u00b7 x' })), null);
  assert.equal(accountUnavailableReason(unavailable({ note: 'team \u00b7 ' + 'x'.repeat(60) + ' \u00b7 y' })), null);
  assert.equal(accountUnavailableReason(null), null);
});

test('both account screens show the reason in place of the bare word', () => {
  const tui = fs.readFileSync(path.join(root, 'tui/teharness-tui.mjs'), 'utf8');
  assert.match(tui, /a\.catalog\?\.status === 'unavailable' \? \(a\.unavailableReason \|\| 'unavailable'\)/);
  const hub = fs.readFileSync(path.join(root, 'server/lib/telogins-local.mjs'), 'utf8');
  assert.equal((hub.match(/unavailableReason: accountUnavailableReason\(/g) || []).length, 2);
});

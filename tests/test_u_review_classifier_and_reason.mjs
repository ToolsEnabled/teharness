// Final review of the combined release: findings 3 and 5.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transientProviderFailure as t, corruptedSessionFailure as c, missingConversationFailure as m, agyModelCapacityFailure } from '../server/lib/subscription-continuation.mjs';
import { accountUnavailableReason } from '../server/lib/telogins-local.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const f = (text, extra = {}) => ({ status: 'failed', text, ...extra });

test('sign-in, quota and rate-limit failures are never transient or a broken session', () => {
  for (const p of ['claude', 'codex', 'grok', 'antigravity']) {
    for (const text of ['401 Unauthorized: invalid session', 'CLI_EXIT_1: session token not found', 'Error: session cookie not found',
      'session credentials not found', 'API_ERROR: Rate limit exceeded (HTTP 429)',
      '{"type":"api_error","code":"insufficient_quota","message":"You exceeded your current quota"}',
      'API_ERROR: You have hit your usage limit', 'Grok service unavailable: account not signed in (401)',
      'CLI_EXIT_1: Not logged in · Please run /login', 'CLI_EXIT_1: Credit balance is too low']) {
      assert.equal(t(p, f(text)), null, `${p} transient: ${text}`);
      assert.equal(c(p, f(text)), null, `${p} corrupted: ${text}`);
      assert.equal(m(p, f(text)), null, `${p} missing: ${text}`);
    }
  }
});

test('real transient errors and broken or missing sessions are still recognized', () => {
  assert.ok(t('claude', f('overloaded_error (HTTP 529)')));
  assert.ok(t('claude', f('{"type":"api_error","message":"Internal server error"}')));
  assert.ok(t('codex', f('UNAVAILABLE (code 503)')));
  assert.ok(t('grok', f('internal server error (HTTP 500)')));
  assert.equal(t('codex', f('NOT_FOUND (code 404): Requested entity was not found.')), null);
  assert.ok(t('antigravity', f('RESOURCE_EXHAUSTED (code 429): No capacity available for model m on the server.')));
  assert.ok(c('claude', f('CLI_EXIT_1', { diagnostic: 'No conversation found with session ID: [redacted]' })));
  assert.ok(c('codex', f('thread "thr_abc123" not found')));
  assert.ok(c('codex', f('rollout not found')));
  assert.ok(c('codex', f('function call output for call_1 not found')));
  assert.ok(c('grok', f('session "sess_xyz9" not found')));
  assert.ok(c('claude', f('invalid session id abc')));
  assert.equal(c('claude', f('invalid session')), null);
  for (const p of ['claude', 'codex', 'grok', 'antigravity']) {
    assert.ok(m(p, f('session "sess_xyz9" not found')), p);
    assert.ok(m(p, f('thread thr_abc123 not found')), p);
    assert.ok(m(p, f('CLI_EXIT_1', { diagnostic: 'conversation [redacted] not found' })), p);
  }
});

test('an unavailable account shows a plain reason, never a stored placeholder or a raw error', () => {
  const acc = (catalog, note) => ({ catalog: { status: 'unavailable', ...catalog }, note });
  assert.equal(accountUnavailableReason(acc({ reason: null, unavailableReason: 'probe_unavailable' }, 'team · unauthenticated · usage unknown')), 'signed out');
  assert.equal(accountUnavailableReason(acc({ reason: null, unavailableReason: 'probe_unavailable' }, 'team')), null);
  assert.equal(accountUnavailableReason(acc({ reason: 'HTTP 401: token expired at /v1/usage' }, 'team · expired · 7d 15% used')), 'sign-in expired');
  assert.equal(accountUnavailableReason(acc({ reason: 'probe_unavailable' }, 'team')), null);
});

test('backend overload with a 429 code stays transient; paths with billing or rate_limit words do not hide errors', () => {
  assert.ok(t('claude', f('HTTP 429 Too Many Requests: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')));
  assert.ok(t('codex', f('status 429: API is temporarily overloaded, please retry')));
  assert.ok(t('codex', f('UNAVAILABLE (code 503): Backend unavailable', { diagnostic: 'cwd /srv/billing-app reading src/rate_limiter.ts' })));
  assert.ok(c('claude', f('CLI_EXIT_1', { diagnostic: 'No conversation found with session ID 12345678-abcd in /srv/billing-app' })));
  assert.equal(t('claude', f('rate_limit_error: rate limit exceeded (HTTP 429)')), null);
  assert.equal(t('codex', f('billing error: payment method declined')), null);
});

test('a credential in a probe reason is never shown or kept', () => {
  const fake = ['Bearer', 'sk-' + 'q7'.repeat(16)].join(' ');
  assert.equal(accountUnavailableReason({ catalog: { status: 'unavailable', reason: fake }, note: 'team' }), null);
});

test('a credential in a saved probe reason never reaches the account snapshot', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-u-reason-'));
  try {
    const fake = ['Bearer', 'sk-' + 'q7'.repeat(16)].join(' ');
    fs.writeFileSync(path.join(dir, 'telogins-local.json'), JSON.stringify({
      version: 1,
      accounts: [{ id: 'codex-c', provider: 'codex', authKind: 'local-cli', cliBin: 'codex', enabled: true, note: 'team', catalog: { status: 'unavailable', reason: fake } }],
    }), { mode: 0o600 });
    const store = createLocalTeloginsStore({ stateDir: dir, deferCliDiscovery: true });
    const text = JSON.stringify(store.getPublicSnapshot());
    assert.ok(text.includes('codex-c'), 'the account is listed');
    assert.equal(/q7q7q7q7q7q7/.test(text), false, 'the credential is not shown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sign-in, quota, credit and rate-limit failures win over overload text and are never transient', () => {
  const overload = { diagnostic: '[retry 1] HTTP 529 Overloaded; HTTP 503 Service Unavailable (Overloaded); api_error: model is at capacity' };
  for (const text of ['HTTP 401 Unauthorized: Not logged in · Please run /login', 'HTTP 403 Forbidden',
    'insufficient_quota: You exceeded your current quota', 'HTTP 429 rate_limit_error: 5-hour usage limit reached',
    'billing error: payment method declined']) {
    assert.equal(t('claude', f(text, overload)), null, text);
  }
  for (const [p, text] of [
    ['claude', 'api_error: {"error":"rate_limit","message":"rate limit: resets 11pm"}'],
    ['claude', 'api_error: Claude Opus 4.7 requires usage credits'],
    ['codex', 'api_error: sessionBudgetExceeded — session budget exceeded'],
    ['codex', 'api_error: usageLimitExceeded'],
    ['codex', 'api_error: billing_hard_limit_reached'],
    ['antigravity', 'UNAVAILABLE (code 503): Individual quota reached. Resets in 2h30m'],
    ['antigravity', 'UNAVAILABLE (code 503): You have exhausted your quota'],
    ['antigravity', "UNAVAILABLE (code 503): Your organization's prepaid balance is insufficient"],
    ['grok', 'api_error: subscription:free-usage-exhausted'],
  ]) {
    assert.equal(t(p, f(text)), null, `${p} transient: ${text}`);
  }
  assert.equal(c('claude', f('CLI_EXIT_1: could not resume session: OAuth token has expired')), null);
  assert.ok(t('claude', f('HTTP 429 Too Many Requests: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')));
  assert.ok(t('claude', f('HTTP 503 Service Unavailable')));
});

test('backend overload in any case exempts a bare 429; sign-in or quota is never model capacity', () => {
  assert.ok(t('claude', f('api_error: HTTP 429 Too Many Requests — Temporarily overloaded')));
  assert.ok(t('claude', f('api_error: HTTP 429 Too Many Requests: API is overloaded')));
  assert.ok(t('claude', f('HTTP 529 Overloaded', { diagnostic: '[retry 1] HTTP 429 Too Many Requests' })));
  assert.ok(c('claude', f('CLI_EXIT_1', { diagnostic: 'No conversation found with session ID 12345678-abcd; [retry 1] HTTP 429 overloaded_error' })));
  assert.equal(agyModelCapacityFailure({ text: 'HTTP 401 Unauthorized: Not logged in (after MODEL_CAPACITY_EXHAUSTED)' }), null);
  assert.equal(agyModelCapacityFailure({ text: 'Individual quota reached; earlier: model is at capacity' }), null);
  assert.ok(agyModelCapacityFailure({ text: 'MODEL_CAPACITY_EXHAUSTED: selected model is at capacity' }));
  assert.equal(t('claude', f('HTTP 429 Too Many Requests')), null);
});


import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { localVaultRequest, takeVaultPrompt, vaultResponse } from '../server/lib/vault-ui.mjs';

test('Private vault HTTP requests round-trip through the packaged TEVault and never enter the hub state', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'teharness-vault-test-'));
  const env = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(TEAA_VAULT_|TEVAULT_|TEHARNESS_TEVAULT_BIN$)/.test(key)) delete process.env[key];
  }
  const store = path.join(tmp, 'vault');
  Object.assign(process.env, { HOME: tmp, USERPROFILE: tmp, TEVAULT_HOME: store, TEAA_VAULT_HOME: store });
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub') });
  const preview = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'preview', stateDir: path.join(tmp, 'preview') });
  try {
    const { url } = await hub.listen();
    const { url: previewUrl } = await preview.listen();
    const origin = new URL(url).origin;
    const headers = { 'X-TEHarness-Vault': '1', origin };
    const inventoryUrl = new URL('/api/vault', url);
    const get = () => fetch(inventoryUrl, { headers });
    const save = fields => fetch(new URL('/api/vault/logins', url), { method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(fields) });
    assert.equal((await fetch(inventoryUrl)).status, 403);
    for (const extra of [{ origin: 'https://example.org' }, { 'x-forwarded-for': '192.0.2.1' }, { 'sec-fetch-site': 'cross-site' }, { 'x-teharness-run-token': 'invalid' }]) {
      assert.equal((await fetch(inventoryUrl, { headers: { ...headers, ...extra } })).status, 403);
    }
    assert.equal((await fetch(new URL('/api/vault', previewUrl), {headers: {'X-TEHarness-Vault':'1'}})).status, 403);
    const empty = await get();
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get('cache-control'), 'no-store');
    const emptyBody = await empty.json();
    assert.equal(emptyBody.ok, true);
    assert.deepEqual(emptyBody.sites, []);
    assert.deepEqual(emptyBody.cards, []);
    assert.equal(emptyBody.toolCount, 24);
    const login = { site: 'example.com', username: 'sample-account', password: randomBytes(36).toString('base64') + '🐈' };
    const saved = await save(login);
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).ok, true);
    assert.equal((await save(login)).status, 409);
    const savedSites = await (await get()).json();
    assert.deepEqual(savedSites.sites, [{ site: login.site, accounts: [{
      label: login.username, hasLogin: true, hasSession: false, hasPasskey: false, hasTotp: false }] }]);
    assert.equal((await save({})).status, 400);
    assert.equal(readFileSync(hub.stateFile, 'utf8').includes(login.password), false);
    assert.equal(readFileSync(hub.stateFile, 'utf8').includes(login.username), false);
  } finally {
    await Promise.all([hub.close(), preview.close()]);
    for (const key of ['HOME', 'USERPROFILE', 'TEVAULT_HOME', 'TEAA_VAULT_HOME']) delete process.env[key];
    Object.assign(process.env, env);
  }
});

test('Vault errors and unexpected fields never become inventory or credential responses', async () => {
  const failed = await vaultResponse('list', null, async () => ({ ok: true, sites: [{}] }));
  assert.equal(failed[0], 503);
  const lost = await vaultResponse('save', { site: 'example.com', username:'test', password:'synthetic' }, async () => { throw Error('private value'); });
  assert.equal(lost[0], 503);
  assert.match(lost[1].message, /Refresh/);
  assert.doesNotMatch(lost[1].message, /private value/);
  const req = { socket: {remoteAddress: '127.0.0.1'}, headers: { host: '127.0.0.1', 'x-teharness-vault':'1' } };
  assert.equal(localVaultRequest(req, '0.0.0.0'), false);
  assert.equal(localVaultRequest({...req, socket:{remoteAddress:'192.0.2.1'}}, '127.0.0.1'), false);
});


test('Only a standalone final domain can attach a chat vault form', () => {
  assert.deepEqual(takeVaultPrompt('Save the login here.\n\n[TEVault login: Example.org]'), {
    site: 'example.org', text: 'Save the login here.',
  });
  for (const value of ['[TEVault login: localhost]', '[TEVault login: 127.0.0.1]',
    '[TEVault login: https://example.org/path]', 'Markdown [TEVault login: example.org]',
    '~~~\n[TEVault login: example.org]', '[TEVault login: example.org]\nLater text']) {
    assert.equal(takeVaultPrompt(value), null);
  }
});

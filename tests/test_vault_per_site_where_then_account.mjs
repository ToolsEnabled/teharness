import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { normalizeVaultSite } from '../server/lib/vault-ui.mjs';
import { createVault } from '../server/vendor/connectors/tevault/src/vault.js';
import { loadTui } from './ui-vm.mjs';

test('normalizeVaultSite accepts bare domains and clean HTTPS URLs while rejecting credentials and invalid hosts', () => {
  assert.equal(normalizeVaultSite('My.Portal.Example.EDU'), 'my.portal.example.edu');
  assert.equal(normalizeVaultSite('https://My.Portal.Example.EDU/user/login?next=/app'), 'my.portal.example.edu');
  assert.equal(normalizeVaultSite('portal.example.edu/user/login'), 'portal.example.edu');
  assert.equal(normalizeVaultSite('https://user:pass@portal.example.edu/login'), '');
  assert.equal(normalizeVaultSite('http://portal.example.edu/login'), '');
  assert.equal(normalizeVaultSite('localhost'), '');
  assert.equal(normalizeVaultSite('not a host'), '');
});

test('Same email holds independent passwords per site (WHERE -> ACCOUNT) and stale site labels promote cleanly on replace', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'teharness-vault-persite-'));
  const savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(TEAA_VAULT_|TEVAULT_|TEHARNESS_TEVAULT_BIN$)/.test(key)) delete process.env[key];
  }
  const store = path.join(tmp, 'vault');
  Object.assign(process.env, { HOME: tmp, USERPROFILE: tmp, TEVAULT_HOME: store, TEAA_VAULT_HOME: store });

  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub') });
  try {
    const { url } = await hub.listen();
    const origin = new URL(url).origin;
    const headers = { 'X-TEHarness-Vault': '1', origin, 'content-type': 'application/json' };
    const getVault = (qs = '') => fetch(new URL('/api/vault' + qs, url), { headers: { 'X-TEHarness-Vault': '1', origin } });
    const saveLogin = (body) => fetch(new URL('/api/vault/logins', url), { method: 'POST', headers, body: JSON.stringify(body) });

    const sharedEmail = 'student@campus.example.edu';
    const passA = 'synthetic-pass-site-alpha-111';
    const passB = 'synthetic-pass-site-beta-222';
    const passC = 'synthetic-pass-site-gamma-333';

    // Save the SAME email across three DIFFERENT sites with three DIFFERENT passwords
    const rA = await saveLogin({ site: 'auth.campus.example.edu', username: sharedEmail, password: passA, replace: false });
    assert.equal(rA.status, 200);
    const rB = await saveLogin({ site: 'abroad.system.example.edu', username: sharedEmail, password: passB, replace: false });
    assert.equal(rB.status, 200);
    const rC = await saveLogin({ site: 'https://portal.research.example.edu/user/login', username: sharedEmail, password: passC, replace: false });
    assert.equal(rC.status, 200);

    // Duplicate on the SAME site without replace returns 409 naming the SITE and existing label (never global)
    const dup = await saveLogin({ site: 'abroad.system.example.edu', username: sharedEmail, password: 'other', replace: false });
    assert.equal(dup.status, 409);
    const dupBody = await dup.json();
    assert.equal(dupBody.code, 'LOGIN_ALREADY_SAVED');
    assert.equal(dupBody.site, 'abroad.system.example.edu');
    assert.equal(dupBody.existingLabel, sharedEmail);
    assert.match(dupBody.message, /abroad\.system\.example\.edu/);
    assert.match(dupBody.message, /per site \+ account/i);

    // Seed a stale admin-labeled entry on a fourth site whose login.username is the same email
    const v = createVault({ env: process.env, home: store });
    await v.saveLogin({
      site: 'stale.system.example.edu',
      account: 'student-reset-pending-20261126',
      username: sharedEmail,
      password: 'stale-broken-password',
      replace: true,
    });
    await v.closeAll();

    // Saving without replace identifies the exact site and stale label
    const staleConflict = await saveLogin({
      site: 'stale.system.example.edu',
      username: sharedEmail,
      password: 'new-working-password',
      replace: false,
    });
    assert.equal(staleConflict.status, 409);
    const staleBody = await staleConflict.json();
    assert.equal(staleBody.site, 'stale.system.example.edu');
    assert.equal(staleBody.existingLabel, 'student-reset-pending-20261126');
    assert.match(staleBody.message, /stale\.system\.example\.edu/);
    assert.match(staleBody.message, /student-reset-pending-20261126/);

    // Replacing on stale.system.example.edu promotes its label to student@campus.example.edu
    // without touching any other site's password for the same email
    const replaced = await saveLogin({
      site: 'stale.system.example.edu',
      username: sharedEmail,
      password: 'new-working-password',
      replace: true,
    });
    assert.equal(replaced.status, 200);
    const replacedBody = await replaced.json();
    assert.equal(replacedBody.login.site, 'stale.system.example.edu');
    assert.equal(replacedBody.login.label, sharedEmail);

    // Site-scoped GET /api/vault?site=... returns ONLY that site's accounts
    const siteList = await (await getVault('?site=stale.system.example.edu')).json();
    assert.equal(siteList.ok, true);
    assert.equal(siteList.requestedSite, 'stale.system.example.edu');
    assert.equal(siteList.siteAccounts.length, 1);
    assert.equal(siteList.siteAccounts[0].label, sharedEmail);

    // Assisted signInLogin (exact_account: true + replace: true) also promotes a stale label for the same email
    const vExact = createVault({ env: process.env, home: store });
    await vExact.call('vault_save_login', {
      site: 'assisted.system.example.edu',
      account: 'student-reset-pending-20261126',
      username: sharedEmail,
      password: 'old-assisted-password',
      replace: true,
    });
    const exactNoReplace = await vExact.call('vault_save_login', {
      site: 'assisted.system.example.edu',
      account: sharedEmail,
      username: sharedEmail,
      password: 'new-assisted-password',
      replace: false,
      exact_account: true,
    });
    assert.equal(exactNoReplace.ok, false);
    assert.equal(exactNoReplace.code, 'ARGUMENT_INVALID');
    const exactWithReplace = await vExact.call('vault_save_login', {
      site: 'assisted.system.example.edu',
      account: sharedEmail,
      username: sharedEmail,
      password: 'new-assisted-password',
      replace: true,
      exact_account: true,
    });
    assert.equal(exactWithReplace.ok, true);
    assert.equal(exactWithReplace.label, sharedEmail);
    assert.equal(exactWithReplace.readback, true);
    await vExact.closeAll();

    // Verify independent passwords stored per site inside TEVault
    const vCheck = createVault({ env: process.env, home: store });
    const doc = vCheck.store.read().data;
    assert.equal(doc.sites['auth.campus.example.edu'].accounts[0].login.password, passA);
    assert.equal(doc.sites['abroad.system.example.edu'].accounts[0].login.password, passB);
    assert.equal(doc.sites['portal.research.example.edu'].accounts[0].login.password, passC);
    assert.equal(doc.sites['stale.system.example.edu'].accounts.length, 1);
    assert.equal(doc.sites['stale.system.example.edu'].accounts[0].account, sharedEmail);
    assert.equal(doc.sites['stale.system.example.edu'].accounts[0].login.password, 'new-working-password');
    await vCheck.closeAll();

    // Zero secrets or usernames leaked to hub state
    const hubText = readFileSync(hub.stateFile, 'utf8');
    for (const val of [sharedEmail, passA, passB, passC, 'new-working-password']) {
      assert.equal(hubText.includes(val), false);
    }
  } finally {
    await hub.close();
    for (const key of ['HOME', 'USERPROFILE', 'TEVAULT_HOME', 'TEAA_VAULT_HOME']) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }
});

test('the TUI TEVault flow enforces the WHERE -> ACCOUNT hierarchy and shows site-scoped accounts', async () => {

  const tui = loadTui({
    fetch: async (rawUrl) => {
      const u = new URL(rawUrl);
      if (u.pathname === '/api/vault' && u.searchParams.get('site') === 'abroad.system.example.edu') {
        return Response.json({
          ok: true,
          requestedSite: 'abroad.system.example.edu',
          siteAccounts: [{ label: 'student-reset-pending-20261126', hasLogin: true, hasSession: false }],
          sites: [{ site: 'abroad.system.example.edu', accounts: [{ label: 'student-reset-pending-20261126', hasLogin: true, hasSession: false }] }],
          logins: [{ site: 'abroad.system.example.edu', label: 'student-reset-pending-20261126', hasLogin: true, hasSession: false }],
          cards: [], tokens: [], records: [], policy: {}, vaultScope: 'user', toolCount: 24,
        });
      }
      if (u.pathname === '/api/vault') {
        return Response.json({
          ok: true,
          sites: [
            { site: 'abroad.system.example.edu', accounts: [{ label: 'student-reset-pending-20261126', hasLogin: true, hasSession: false }] },
            { site: 'auth.campus.example.edu', accounts: [{ label: 'student@campus.example.edu', hasLogin: true, hasSession: true }] },
          ],
          logins: [
            { site: 'abroad.system.example.edu', label: 'student-reset-pending-20261126', hasLogin: true, hasSession: false },
            { site: 'auth.campus.example.edu', label: 'student@campus.example.edu', hasLogin: true, hasSession: true },
          ],
          cards: [], tokens: [], records: [], policy: {}, vaultScope: 'user', toolCount: 24,
        });
      }
      return Response.json({ ok: true });
    },
    createAwayView: () => ({ banner: null, dismiss() { return false; }, scroll() { return false; }, saveExit() {} }),
    globals: { setInterval: () => ({ unref() {} }) },
  });
  tui.ui.connected = true;
  tui.ui.view = 'leads';
  const loginMsg = {
    id: 'm_u1',
    role: 'assistant',
    at: new Date().toISOString(),
    text: 'Save login below.',
    streaming: false,
    vaultLoginSite: 'abroad.system.example.edu',
    vaultLoginWorkspaceId: null,
  };
  tui.ui.server = {
    activeLeadId: 'lead-main',
    sideLeadIds: [],
    execMode: 'live-cli',
    providers: { claude: { id: 'claude', name: 'Claude', short: 'CLD' } },
    leads: [{ id: 'lead-main', name: 'Main', provider: 'claude', model: 'claude-opus-5-5', status: 'ready', branch: 'main', workspaceId: null, messages: [loginMsg] }],
  };

  // Inline card shows WHERE -> ACCOUNT
  const chatFrame = tui.buildFrame(130, 34).map(tui.stripAnsi).join('\n');
  assert.match(chatFrame, /1\. Where: abroad\.system\.example\.edu/);
  assert.match(chatFrame, /2\. Account:/);

  // Alt+K opens vault-login modal, hydrates existing site accounts, and auto-checks Replace on this site
  tui.handleKey('', { name: 'k', meta: true });
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
  const modalFrame = tui.buildFrame(110, 32).map(tui.stripAnsi).join('\n');
  assert.match(modalFrame, /WHERE → ACCOUNT/);
  assert.match(modalFrame, /1\. Where\s+abroad\.system\.example\.edu/);
  assert.match(modalFrame, /Saved on this site: student-reset-pending-20261126/);
  assert.match(modalFrame, /2\. Account\*/);
  assert.match(modalFrame, /\[x\] Replace \(Ctrl\+U\)/);
  assert.match(modalFrame, /\[masked\] Peek \(Ctrl\+R\)/);

  // Close login modal and test /vault grouped WHERE -> ACCOUNT browser
  tui.handleKey('', { name: 'escape' });
  assert.equal(tui.ui.modal, null);
  tui.handleSlashCommand('/vault');
  for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r));
  const vaultFrame = tui.buildFrame(110, 32).map(tui.stripAnsi).join('\n');
  assert.match(vaultFrame, /Per-site logins \(Where → Account\)/);
  assert.match(vaultFrame, /abroad\.system\.example\.edu/);
  assert.match(vaultFrame, /student-reset-pending-20261126/);
  assert.match(vaultFrame, /auth\.campus\.example\.edu/);

  // Row 0 is site abroad.system.example.edu -> Enter opens Add login scoped to that site
  tui.handleKey('', { name: 'return' });
  for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r));
  const siteAddFrame = tui.buildFrame(110, 32).map(tui.stripAnsi).join('\n');
  assert.equal(tui.ui.modal, 'vault-login');
  assert.match(siteAddFrame, /1\. Where\*\s+abroad\.system\.example\.edu/);
  assert.match(siteAddFrame, /\[ \] Replace \(Ctrl\+U\)/);

  // Close back to /vault, move down to account row 1, Enter opens Update prefilled with replace=true
  tui.handleKey('', { name: 'escape' });
  assert.equal(tui.ui.modal, 'vault');
  tui.handleKey('', { name: 'down' });
  tui.handleKey('', { name: 'return' });
  for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r));
  const acctUpdateFrame = tui.buildFrame(110, 32).map(tui.stripAnsi).join('\n');
  assert.equal(tui.ui.modal, 'vault-login');
  assert.match(acctUpdateFrame, /UPDATE SITE LOGIN/);
  assert.match(acctUpdateFrame, /1\. Where\*\s+abroad\.system\.example\.edu/);
  assert.match(acctUpdateFrame, /2\. Account\*\s+student-reset-pending-20261126/);
  assert.match(acctUpdateFrame, /\[x\] Replace \(Ctrl\+U\)/);
});

// Sign-in flow: cross-domain SSO auto-discovery + inline-only person capture.
// The vault must find a stored identity provider (e.g. auth.campus.edu
// feeding drive.campusmail.net) without the caller naming sso_site, and person
// capture must never open a non-inline (:0) desktop window.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createVault } from '../server/vendor/connectors/tevault/src/vault.js';

async function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-sso-discovery-'));
  const old = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(TEAA_VAULT_|TEVAULT_|TEHARNESS_(TEVAULT_BIN|OWNER_WORKSPACE_ID|SIGN_IN_CONNECTOR_WORKSPACE_ID))/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: tmp, XDG_RUNTIME_DIR: tmp,
    TEVAULT_HOME: path.join(tmp, 'vault'), TEAA_VAULT_HOME: path.join(tmp, 'vault') });
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

// Fake browser driver: SP identify form -> IdP login form -> signed in.
// `attached` controls whether open() behaves like the inline Computer Card.
function makeDriver({ attached = true } = {}) {
  const opened = [];
  const driver = {
    name: 'fake-sso-discovery',
    opened,
    async open({ cookies = [], visible = false, site, url } = {}) {
      const session = {
        isolated: true,
        attached,
        display: attached ? null : ':0',
        stage: 'init',
        jar: [...cookies],
        async goto(u) { this.stage = 'sp_identify'; this.url = u; },
        async facts() {
          if (this.stage === 'sp_identify') return { url: 'https://drive.campusmail.net/signin', hasUser: true, hasPassword: false };
          if (this.stage === 'idp_login') return { url: 'https://auth.campus.edu/login', hasUser: true, hasPassword: true };
          if (this.stage === 'signed_in') return { url: 'https://drive.campusmail.net/home', signedIn: true, markerFound: true };
          return { url: this.url || 'about:blank' };
        },
        classify(f) {
          if (f.signedIn) return { state: 'signed_in', basis: 'marker' };
          if (f.hasPassword) return { state: 'login_form', basis: 'form' };
          if (f.hasUser) return { state: 'identify_form', basis: 'form' };
          return { state: 'unknown', basis: 'other' };
        },
        async fill(kind, value) {
          if (this.stage === 'sp_identify' && kind === 'username') { this.stage = 'idp_login'; return 'ok'; }
          if (this.stage === 'idp_login' && kind === 'username') return 'ok';
          if (this.stage === 'idp_login' && kind === 'password' && value === 'synthetic-idp-secret-999') {
            this.jar.push({ name: 'session_tok', value: 'synthetic-session-cookie-abc', domain: 'drive.campusmail.net', path: '/', secure: true, httpOnly: true });
            this.stage = 'signed_in';
            return 'ok';
          }
          return 'ok';
        },
        async cookies() { return this.jar; },
        async settle() { return await this.facts(); },
        async close() {},
      };
      opened.push(session);
      return session;
    },
  };
  return driver;
}

test('vault_ensure_auth discovers a cross-domain IdP without sso_site', async t => {
  const tmp = await fixture(t);
  const driver = makeDriver();
  const vault = createVault({ home: path.join(tmp, 'vault'), driver, env: { TEVAULT_GROUPS: 'use,admin' } });
  try {
    const saved = await vault.call('vault_save_login', {
      site: 'auth.campus.edu',
      account: 'student@example.org',
      username: 'student@example.org',
      password: 'synthetic-idp-secret-999',
    });
    assert.equal(saved.ok, true, JSON.stringify(saved));

    // No record on drive.campusmail.net, no sso_site passed: discovery must
    // bootstrap from the stored auth.campus.edu login.
    const res = await vault.call('vault_ensure_auth', {
      site: 'drive.campusmail.net',
      account: 'student@example.org',
      url: 'https://drive.campusmail.net/home',
      capture_inline: false,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.state, 'signed_in');
    assert.ok(['stored_login', 'stored_sso_login'].includes(res.via), `via=${res.via}`);
    assert.equal(res.sso_site, 'auth.campus.edu');
    assert.equal(driver.opened.length, 1);
  } finally {
    await vault.closeAll();
  }
});

test('ambiguous IdP candidates do not bootstrap (no guess)', async t => {
  const tmp = await fixture(t);
  const driver = makeDriver();
  const vault = createVault({ home: path.join(tmp, 'vault'), driver, env: { TEVAULT_GROUPS: 'use,admin' } });
  try {
    for (const site of ['auth.campus.edu', 'auth.other.example.org']) {
      const saved = await vault.call('vault_save_login', {
        site,
        account: 'student@example.org',
        username: 'student@example.org',
        password: 'synthetic-idp-secret-999',
      });
      assert.equal(saved.ok, true, JSON.stringify(saved));
    }
    const res = await vault.call('vault_ensure_auth', {
      site: 'drive.campusmail.net',
      account: 'student@example.org',
      url: 'https://drive.campusmail.net/home',
      capture_inline: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'NO_RECORD');
    assert.equal(driver.opened.length, 0, 'no browser opened for an ambiguous IdP');
  } finally {
    await vault.closeAll();
  }
});

test('person capture refuses a non-inline (:0) window', async t => {
  const tmp = await fixture(t);
  const driver = makeDriver({ attached: false });
  const vault = createVault({ home: path.join(tmp, 'vault'), driver, env: { TEVAULT_GROUPS: 'use,admin' } });
  try {
    // No record anywhere: ensure-auth falls through to sign-in, finds no
    // IdP, and person capture must refuse the non-inline window.
    const res = await vault.call('vault_ensure_auth', {
      site: 'drive.campusmail.net',
      account: 'student@example.org',
      url: 'https://drive.campusmail.net/home',
      capture_inline: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.state, 'needs_person');
    assert.equal(res.window_opened, false);
    assert.equal(res.code, 'PERSON_CAPTURE_INLINE_ONLY');
  } finally {
    await vault.closeAll();
  }
});

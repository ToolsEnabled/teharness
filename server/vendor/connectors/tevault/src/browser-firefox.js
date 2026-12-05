// Firefox driver: the vault's OWN Firefox on a vault-owned profile, driven over
// WebDriver BiDi on loopback. It never attaches to the person's everyday
// browser and never shares a profile with another tool.
//
// Driver interface (the vault is written against this, tests inject a fake):
//   driver.open({ cookies, visible }) -> session   (throws code BROWSER_UNAVAILABLE / NO_DISPLAY)
//   driver.exportProfile({ dir, cookies })         (writes a cookies-only profile copy)
//   session: goto(url) facts(marker) fill(kind,value,submit) settle(before)
//            cookies(site) activeAccounts?(site, opts) display close()
import { CARD_FILL_SCRIPT } from './card-page.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { launchFirefox, navigate, findFirefox, resolveVisibleDisplay, findX11WindowId, evaluate } from './firefox/launch.js';
import { pageFacts, classify, fillField, settle, CLICK_SIGN_IN_ENTRY_SCRIPT, CLICK_ALT_AUTH_SCRIPT, CLICK_STAY_SIGNED_IN_SCRIPT, CLICK_CONSENT_SCRIPT } from './firefox/page.js';
import { cookieMatchesSite } from './names.js';

const DAY = 24 * 3600 * 1000;

export function toBidiCookie(c, { persist = false } = {}) {
  const out = {
    name: c.name, value: { type: 'string', value: c.value ?? '' }, domain: c.domain, path: c.path || '/',
    httpOnly: !!c.httpOnly, secure: !!c.secure,
  };
  // Firefox SQLite sameSite=256 and BiDi unset cookies are 'default'. Setting
  // SameSite=None on non-Secure cookies (such as .google.com SID/HSID) makes
  // BiDi storage.setCookie reject them.
  if (c.sameSite === 'lax' || c.sameSite === 'strict' || (c.sameSite === 'none' && c.secure)) {
    out.sameSite = c.sameSite;
  }
  // A session cookie has no expiry and lives only in the running browser's
  // memory; a profile copy needs one or it would be empty on disk. Capped at a
  // day; the SITE decides whether the session is still valid.
  if (c.expiresMs) out.expiry = Math.floor(c.expiresMs / 1000);
  else if (persist) out.expiry = Math.floor((Date.now() + DAY) / 1000);
  return out;
}

const LIST_ACCOUNTS_SCRIPT = `async () => {
  const r = await fetch('/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard', { method: 'POST', credentials: 'include' });
  if (!r.ok) return null;
  const data = JSON.parse(await r.text());
  const rows = Array.isArray(data?.[1]) ? data[1] : null;
  if (!rows) return null;
  const active = [];
  const listed = [];
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[3] !== 'string') continue;
    listed.push(row[3]);
    if (row[5] === 1 && row[9] === 1) active.push(row[3]);
  }
  return { active, listed };
}`;

export function createFirefoxDriver({ env = process.env, workRoot, platform = process.platform } = {}) {
  const failUnavailable = () => Object.assign(new Error('Firefox unavailable'), { code: 'BROWSER_UNAVAILABLE' });

  async function start({ cookies = [], visible = false, display: explicitDisplay = null, persist = false, profileDir }) {
    try { findFirefox(env); } catch { throw failUnavailable(); }
    let launchEnv = env;
    let resolvedDisplay = null;
    if (visible) {
      const disp = resolveVisibleDisplay(env, platform, explicitDisplay);
      if (!disp) throw Object.assign(new Error('no display'), { code: 'NO_DISPLAY' });
      launchEnv = { ...env, ...disp.env };
      resolvedDisplay = disp.display;
    }
    const own = !profileDir;
    if (own) { await fs.mkdir(workRoot, { recursive: true, mode: 0o700 }); profileDir = await fs.mkdtemp(path.join(workRoot, 'profile-')); }
    let h;
    try { h = await launchFirefox({ profileDir, headless: !visible, ...(resolvedDisplay ? { display: resolvedDisplay } : {}), env: launchEnv }); }
    catch { if (own) await fs.rm(profileDir, { recursive: true, force: true }); throw failUnavailable(); }
    try {
      for (const c of cookies) {
        try { await h.bidi.send('storage.setCookie', { cookie: toBidiCookie(c, { persist }) }); } catch { /* a cookie Firefox refuses is skipped */ }
      }
    } catch (e) { await h.close(); throw e; }
    return { h, profileDir, own, resolvedDisplay };
  }

  return {
    name: 'firefox',
    async open({ cookies = [], visible = false, display = null } = {}) {
      const { h, profileDir, own, resolvedDisplay } = await start({ cookies, visible, display });
      const activeDisplay = visible ? (resolvedDisplay || h.display) : null;
      return {
        display: activeDisplay,
        windowId: () => visible ? findX11WindowId({ pid: h.proc?.pid, display: activeDisplay, env }) : Promise.resolve(null),
        followSignInEntry: () => evaluate(h, CLICK_SIGN_IN_ENTRY_SCRIPT),
        goto: url => navigate(h, url),
        facts: (marker, markerCheck) => pageFacts(h, marker, markerCheck),
        classify: (f, o) => classify(f, o),
        fillCard: (field, value, origin) => evaluate(h, CARD_FILL_SCRIPT, [field, value, origin]),
        fill: (kind, value, submit) => fillField(h, kind, value, submit),
        chooseAuthMethod: (mode = 'password') => evaluate(h, CLICK_ALT_AUTH_SCRIPT, [mode]),
        confirmStaySignedIn: () => evaluate(h, CLICK_STAY_SIGNED_IN_SCRIPT, []),
        confirmConsent: (category, expectedAccount = '') => evaluate(h, CLICK_CONSENT_SCRIPT, [category, expectedAccount]),
        settle: before => settle(h, before),
        async addCookies(extraCookies = []) {
          for (const c of extraCookies) {
            try { await h.bidi.send('storage.setCookie', { cookie: toBidiCookie(c) }); } catch { /* skip rejected cookie */ }
          }
        },
        async cookies(site) {
          const r = await h.bidi.send('storage.getCookies', {});
          return r.cookies.filter(c => cookieMatchesSite(c.domain, site)).map(c => ({
            name: c.name, value: c.value?.value ?? '', domain: c.domain, path: c.path, secure: !!c.secure, httpOnly: !!c.httpOnly,
            sameSite: c.sameSite || 'default', expiresMs: c.expiry ? Number(c.expiry) * 1000 : null,
          }));
        },
        async activeAccounts(site, { restorePage = false } = {}) {
          if (!(site === 'google.com' || site.endsWith('.google.com'))) return null;
          let cur = '';
          try { cur = await evaluate(h, '() => location.href'); } catch { cur = ''; }
          let origin = '';
          try { origin = new URL(cur).origin; } catch { origin = ''; }
          const moved = origin !== 'https://accounts.google.com';
          if (moved) await navigate(h, 'https://accounts.google.com/robots.txt', 15000);
          let info = null;
          try { info = await evaluate(h, LIST_ACCOUNTS_SCRIPT); } catch { info = null; }
          if (moved && restorePage && cur && /^https?:/.test(cur)) {
            await navigate(h, cur, 15000).catch(() => {});
          }
          return info;
        },
        async close() { await h.close(); if (own) await fs.rm(profileDir, { recursive: true, force: true }); },
      };
    },

    // A profile COPY for another browser tool: a fresh directory holding only
    // cookies.sqlite for the stored site. ToolsEngine's
    // browser.transfer_firefox_profile accepts a directory of plain files owned
    // by the account, so only that file is left behind.
    async exportProfile({ dir, cookies }) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.chmod(dir, 0o700);
      const { h } = await start({ cookies, persist: true, profileDir: dir });
      await new Promise(r => setTimeout(r, 400)); // let the cookie database flush
      await h.close();
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(path.join(dir, 'cookies.sqlite'));
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
      for (const name of await fs.readdir(dir)) if (name !== 'cookies.sqlite') await fs.rm(path.join(dir, name), { recursive: true, force: true });
      await fs.chmod(path.join(dir, 'cookies.sqlite'), 0o600);
    },
  };
}

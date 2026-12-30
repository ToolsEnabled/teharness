import fs from 'node:fs/promises';
import os from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createVault } from '../../server/vendor/connectors/tevault/src/vault.js';
import { readHardwareFidoRelay } from '../../server/vendor/connectors/tevault/src/browser-chrome.js';
import { vaultEnvironment } from '../../server/lib/workspace-vault.mjs';

const exec = promisify(execFile);
const host = fileURLToPath(new URL('./host.py', import.meta.url));
const state = (cardId, reason) => ({ cardId, reason, state: reason === 'unavailable' ? 'unavailable' : 'needs_person' });
const allowedAccount = value => typeof value === 'string' && /^[\w.+@-]{1,120}$/.test(value) && value !== 'unidentified';
function sameSiteOrigin(a, b) {
  if (a === b) return true;
  try {
    const ua = new URL(a), ub = new URL(b);
    if (ua.protocol !== 'https:' || ub.protocol !== 'https:' || ua.port || ub.port) return false;
    const ha = ua.hostname.toLowerCase(), hb = ub.hostname.toLowerCase();
    return ha === hb || ha === 'www.' + hb || hb === 'www.' + ha;
  } catch { return false; }
}

// An authorization request (client_id plus a redirect/response/scope
// parameter, or an /oauth2/auth-style path). The flow signs in to the IdP
// origin first with the stored login, then completes consent inside the
// authenticated session; credentials are never filled on the request itself.
function isOAuthAuthorizationRequest(u) {
  const keys = new Set();
  for (const k of u.searchParams.keys()) keys.add(k.toLowerCase());
  if (keys.has('client_id') && (keys.has('redirect_uri') || keys.has('response_type') || keys.has('scope') || keys.has('request_uri') || keys.has('request'))) return true;
  return /\/(?:o\/)?oauth2?\/(?:v[0-9.]+\/)?(?:authorize|auth)(?:\/|$)/i.test(u.pathname);
}

function cardCall(dir, account, action, value, token, ssoOrigin = '', expectedUrl = '') {
  return new Promise((resolve, reject) => {
    let line = '';
    const socket = net.createConnection(path.join(dir, 'sign-in.sock'));
    socket.setEncoding('utf8').setTimeout(7000, () => socket.destroy(new Error('Card timed out')));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify({ account, action, value, token, ...(ssoOrigin ? { ssoOrigin } : {}), ...(expectedUrl ? { expectedUrl } : {}) }) + '\n'));
    socket.on('data', chunk => {
      line += chunk;
      if (line.length > 4096) socket.destroy(new Error('Invalid card response'));
    });
    socket.on('end', () => {
      try { resolve(JSON.parse(line)); } catch { reject(Error('Card unavailable')); }
    });
  });
}

function fallbackRuntimeDir(env = process.env) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const suffix = uid !== null
    ? String(uid)
    : String(env?.USERNAME || env?.USER || 'user').replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(os.tmpdir(), `teharness-runtime-${suffix}`);
}

async function nativeRuntime() {
  const configured = process.env.XDG_RUNTIME_DIR || '';
  if (process.platform === 'linux') {
    if (configured && await fs.stat(path.join(configured, 'bus')).then(s => s.isSocket(), () => false)) return configured;
    return typeof process.getuid === 'function' ? '/run/user/' + process.getuid() : fallbackRuntimeDir();
  }
  return configured || fallbackRuntimeDir();
}

export async function signInBrowser(flow, scope, { observeOnly = false, fillAllowed = true, openCard = null } = {}) {
  const { cardId, account } = flow;
  if (!/^[a-f0-9]{32}$/.test(cardId) || !/^[a-zA-Z0-9_-]{1,120}$/.test(flow.id || '') ||
      (account && !allowedAccount(account)) || flow.workspaceId !== scope.workspaceId || flow.vaultScope !== scope.vaultScope)
    return state(cardId, 'unavailable');
  try {
    const expected = new URL(flow.url);
    const isOAuth = isOAuthAuthorizationRequest(expected);
    if (expected.protocol !== 'https:' || expected.hostname !== flow.site || expected.port || expected.username || expected.password ||
        (!isOAuth && expected.search) || expected.hash) return state(cardId, 'unavailable');
    const dir = path.join(await nativeRuntime(), 'teharness-computer', cardId);
    const req = JSON.parse(await fs.readFile(path.join(dir, 'request.json'), 'utf8'));
    const prepared = req.url === expected.href || (new URL(req.url).origin === expected.origin &&
      await fs.stat(path.join(dir, 'destination-' + createHash('sha256').update(expected.href).digest('hex'))).then(s => s.isFile(), () => false));
    if (!prepared || req.workspace !== (scope.workspaceId || 'local') || req.assisted !== true)
      return state(cardId, 'unavailable');
    if (await fs.stat(path.join(dir, 'closed')).then(() => true, () => false)) return state(cardId, 'unavailable');
    if (!observeOnly) {
      if (typeof openCard === 'function') await openCard(cardId, dir);
      else await exec('python3', [host, 'open-sign-in', cardId], { timeout: 75000, maxBuffer: 8192 });
    }
    let claim;
    const call = (action, value, ssoOrigin = '') => cardCall(dir, account, action, value, claim, ssoOrigin, expected.href);
    const observe = async (waitForChange = false) => {
      let result;
      const until = Date.now() + (waitForChange ? 5500 : 3000);
      do {
        result = await call('observe');
        if (!['loading', 'unavailable'].includes(result.state) &&
            (!waitForChange || result.state === 'signed_in' || result.state === 'wrong_account' || result.state === 'challenge' || typeof result.callbackUrl === 'string')) break;
        await delay(180);
      } while (Date.now() < until);
      return result;
    };
    // Complete an OAuth consent page inside the authenticated session and
    // return the authorization code from the redirect, or null. Consent is
    // clicked only after the IdP sign-in above has succeeded in this
    // session, and only when fills are allowed (never for an observe-only
    // check). The callback is bound to the original request: same origin,
    // and the state and redirect_uri from the request must match. The code
    // is handed back to the initiating tool, never to a human card.
    const tryConsent = async () => {
      if (!isOAuth || observeOnly || !fillAllowed || result.state !== 'consent') return null;
      let ownClaim = false;
      try {
        if (!claim) {
          const res = await call('claim');
          if (res.state !== 'claimed' || !res.token) return null;
          claim = res.token;
          ownClaim = true;
        }
        if ((await call('consent')).state !== 'consented') return null;
        result = await observe(true);
        if (typeof result.callbackUrl !== 'string') return null;
        let cb;
        try { cb = new URL(result.callbackUrl); } catch { return null; }
        const codes = cb.searchParams.getAll('code');
        if (codes.length !== 1 || !codes[0]) return null;
        const code = codes[0];
        const wantState = expected.searchParams.get('state');
        const gotStates = cb.searchParams.getAll('state');
        if (wantState) {
          if (gotStates.length !== 1 || gotStates[0] !== wantState) return null;
        } else if (gotStates.length !== 0) return null;
        // The callback must land on the exact registered redirect_uri:
        // same origin and path, and every fixed query parameter of the
        // redirect_uri present exactly once with the same value. Or, when
        // the request had no redirect_uri at all, on the IdP origin.
        const wantRedirect = expected.searchParams.get('redirect_uri');
        if (expected.searchParams.has('redirect_uri')) {
          if (!wantRedirect) return null;
          let want;
          try { want = new URL(wantRedirect); } catch { return null; }
          if (cb.origin !== want.origin || cb.pathname !== want.pathname) return null;
          for (const [key, value] of want.searchParams) {
            const got = cb.searchParams.getAll(key);
            if (got.length !== 1 || got[0] !== value) return null;
          }
        } else if (!sameSiteOrigin(cb.origin, expected.origin)) return null;
        return { state: 'oauth_code', cardId, account, code, url: cb.origin + cb.pathname };
      } finally {
        if (ownClaim && claim) {
          await call('release').catch(() => {});
          claim = undefined;
        }
      }
    };
    const passkeyAllowed = scope.passkeyAllowed !== false;
    const relayStatus = () => passkeyAllowed
      ? readHardwareFidoRelay(vaultEnvironment(scope))
      : { connected: false, device: null, operationPending: false, completedOperations: 0 };
    const preferredMethod = ['session', 'passkey', 'password', 'sso'].includes(flow.preferredMethod || flow.lastSuccessfulMethod)
      ? (flow.preferredMethod || flow.lastSuccessfulMethod) : null;
    const project = (result, method = null) => {
      if (result.state === 'signed_in' && allowedAccount(result.account) && (!account || account === result.account)) {
        const actual = new URL(result.url);
        if (sameSiteOrigin(actual.origin, expected.origin) && !actual.username && !actual.password && !actual.search && !actual.hash &&
            actual.pathname.length <= 1024 && /^\/[\w./%~-]*$/.test(actual.pathname)) {
          return { state: 'signed_in', cardId, account: result.account, url: actual.href, ...(method ? { method } : {}) };
        }
      }
      if (result.state === 'passkey') {
        const relay = relayStatus();
        const connected = Boolean(passkeyAllowed && relay.connected);
        return {
          ...state(cardId, connected ? 'passkey_pending' : 'passkey_unavailable'),
          passkey: {
            connected,
            allowed: passkeyAllowed,
            device: connected ? (relay.device || 'teharness-passkey-relay') : null,
            operationPending: Boolean(connected && relay.operationPending),
          },
        };
      }
      return state(cardId, ['login_required','challenge','wrong_account','unavailable'].includes(result.state) ? result.state : 'unverified');
    };
    const maybeTriggerPasskey = async currentResult => {
      if (observeOnly || currentResult?.state !== 'passkey' || !currentResult.hasTrigger) return currentResult;
      const relay = relayStatus();
      if (!passkeyAllowed || !relay.connected) return currentResult;
      let ownClaim = false;
      try {
        if (!claim) {
          const res = await call('claim');
          if (res.state !== 'claimed' || !res.token) return currentResult;
          claim = res.token;
          ownClaim = true;
        }
        const trig = await call('trigger_passkey');
        if (trig.state === 'triggered') {
          await delay(300);
          return await observe(true);
        }
      } finally {
        if (ownClaim && claim) {
          await call('release').catch(() => {});
          claim = undefined;
        }
      }
      return currentResult;
    };
    // The page shows exactly this account in its own chrome on the expected origin.
    const shownAccount = (r, anywhere) => r.state === 'unverified' && account && typeof r.url === 'string' &&
      sameSiteOrigin(new URL(r.url).origin, expected.origin) && (anywhere ? r.accountShown === true : r.accountInChrome === true)
      ? { state: 'signed_in', account, url: r.url } : r;
    let result = shownAccount(await observe(), false);
    const earlyConsent = await tryConsent();
    if (earlyConsent) return earlyConsent;
    if (result.state === 'signed_in') return project(result, 'session');
    if (result.state === 'passkey') {
      result = await maybeTriggerPasskey(result);
      return project(result, result.state === 'signed_in' ? 'passkey' : null);
    }
    const hasFillableFields = r => (r.state === 'login_required' || r.state === 'sso_login_required' || r.state === 'challenge') && Boolean(r.username || r.password);
    if (observeOnly || result.state === 'wrong_account') return project(result);
    if (result.state === 'challenge' && !(fillAllowed && account && flow.hasLogin && hasFillableFields(result))) return project(result);
    // D352 Step 2: even when no login is stored in TEVault, visit/enter the sign-in screen
    // first to probe whether the site supports passkey (NFC security key) or passwordless auth.
    if (result.state === 'unverified') {
      const entry = await call('enter');
      if (entry.state === 'navigating') {
        await delay(300);
        result = await observe();
      }
      // Script-rendered sites show the login form (or redirect to it) after the
      // document finishes loading. Give the page a few seconds to render.
      for (const until = Date.now() + 6000; result.state === 'unverified' && Date.now() < until;) {
        await delay(400);
        result = shownAccount(await call('observe'), false);
        if (result.state === 'loading') result = { state: 'unverified' };
      }
    }
    if (result.state === 'signed_in') return project(result, 'session');
    if (result.state === 'passkey') {
      result = await maybeTriggerPasskey(result);
      return project(result, result.state === 'signed_in' ? 'passkey' : null);
    }
    // D352 Step 2: when NO TEVault login is stored OR the login's preferred/last-successful
    // method is passkey, try the site's passkey/security-key option FIRST.
    if (result.state === 'login_required' && result.hasPasskey && (!flow.hasLogin || preferredMethod === 'passkey')) {
      const relay = relayStatus();
      if (passkeyAllowed && relay.connected) {
        const pkRes = await maybeTriggerPasskey({ state: 'passkey', hasTrigger: result.hasTrigger !== false });
        return project(pkRes, pkRes.state === 'signed_in' ? 'passkey' : null);
      }
      if (!flow.hasLogin) {
        return project({ state: 'passkey', hasTrigger: result.hasTrigger !== false });
      }
    }
    const isSsoFill = result.state === 'sso_login_required' && typeof result.ssoSite === 'string' && typeof result.ssoOrigin === 'string';
    if (!fillAllowed || !hasFillableFields(result)) return project(result);
    if (!isSsoFill && (!account || !flow.hasLogin)) return project(result);
    const isolated = scope.vaultDir && scope.workspaceId && scope.vaultScope === 'workspace:' + scope.workspaceId;
    const bindings = (process.env.TEHARNESS_SIGN_IN_CONNECTOR_WORKSPACE_ID || process.env.TEHARNESS_OWNER_WORKSPACE_ID || '')
      .split(',').map(s => s.trim()).filter(Boolean);
    const owner = scope.vaultScope === 'user' && !scope.vaultDir && scope.workspaceId &&
      (scope.ownerVaultAllowed === true || bindings.includes(scope.workspaceId));
    // An externally configured vault executable is a different custody provider.
    // Never read the local default store on its behalf.
    if (!(isolated || owner) || process.env.TEHARNESS_TEVAULT_BIN) return project(result);
    let fillSite = flow.site;
    let fillAccount = account;
    let fillOrigin = '';
    if (isSsoFill) {
      const probeVault = createVault({ env: vaultEnvironment(scope), home: scope.vaultDir || undefined });
      let listed = null;
      try {
        listed = await probeVault.call('vault_list', { site: result.ssoSite });
      } catch {
        listed = null;
      } finally {
        await probeVault.closeAll().catch(() => {});
      }
      const siteEntry = (listed?.sites || []).find(s => String(s?.site || '').toLowerCase() === result.ssoSite.toLowerCase());
      const loginAccounts = (siteEntry?.accounts || []).filter(a => Array.isArray(a?.has) && a.has.includes('login') && allowedAccount(a?.label));
      if (!loginAccounts.length) return project(result);
      let picked = null;
      if (loginAccounts.length === 1) {
        picked = loginAccounts[0].label;
      } else if (account) {
        const exact = loginAccounts.find(a => a.label.toLowerCase() === account.toLowerCase());
        const localPart = account.includes('@') ? account.split('@')[0].toLowerCase() : account.toLowerCase();
        const byLocal = loginAccounts.filter(a => a.label.toLowerCase() === localPart || a.label.toLowerCase().startsWith(localPart + '@'));
        picked = exact?.label || (byLocal.length === 1 ? byLocal[0].label : null);
      }
      if (!picked) return project(result);
      fillSite = result.ssoSite;
      fillAccount = picked;
      fillOrigin = result.ssoOrigin;
    }
    const reservation = await call('claim');
    if (reservation.state !== 'claimed' || !reservation.token) return project(result);
    claim = reservation.token;
    // The native gate checks policy and the saved account on each call. The
    // driver has one attached card. No other browser/profile can be selected.
    const driver = {
      name: 'teharness-card',
      attachExistingTab: async ({ site }) => site !== fillSite ? null : ({
        facts: async () => {
          const now = await call('observe', undefined, fillOrigin);
          const targetHref = isSsoFill ? (fillOrigin + '/') : expected.href;
          return { url: hasFillableFields(now) ? targetHref : 'about:blank' };
        },
        fill: async (field, value) => {
          if (!['username','password'].includes(field)) return 'no-field';
          return (await call(field, value, fillOrigin)).state === 'filled' ? 'ok' : 'no-field';
        },
        close: async () => {},
      }),
    };
    const vault = createVault({ env: vaultEnvironment(scope), home: scope.vaultDir || undefined, driver });
    const fill = async field => {
      const ack = await vault.call('vault_fill', { site: fillSite, account: fillAccount, field, exact_account: true });
      return ack?.ok && ack.site === fillSite && ack.label === fillAccount && ack.field === field &&
        ack.filled === true && ack.submitted === false;
    };
    try {
      try {
        await fs.writeFile(path.join(dir, 'assisted-' + flow.id), '', { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if (e.code === 'EEXIST') return project(result);
        throw e;
      }
      result = await observe();
      let filledPassword = false;
      // A fill can fail while the page is still rendering. Re-observe and
      // retry the same field once before giving up; only a second failure
      // ends the attempt. A human card is a last resort, never the first.
      const fillWithRetry = async field => {
        if (await fill(field)) return true;
        result = await observe();
        return hasFillableFields(result) && await fill(field);
      };
      // One username step, then at most one password submission. Persist the
      // attempt before either action, including across server restarts.
      for (let step = 0; step < 2 && hasFillableFields(result); step++) {
        if (!result.password && step > 0) break;
        if (result.username && result.usernameMatches !== true && !await fillWithRetry('username')) break;
        if (result.password && !filledPassword) {
          if (!await fillWithRetry('password')) break;
          filledPassword = true;
        }
        if (result.state === 'challenge' || result.canSubmit === false) {
          result = await observe();
          break;
        }
        if ((await call('submit', undefined, fillOrigin)).state !== 'submitted') break;
        const submittedPassword = result.password;
        await delay(300);
        result = await observe(true);
        if (submittedPassword) {
          // A submitting login page briefly looks like a challenge. Follow it
          // until the site settles, and accept the account it now shows in its
          // own chrome on this origin as the account whose login was just submitted.
          for (const until = Date.now() + 10000; Date.now() < until &&
            !['signed_in', 'wrong_account', 'passkey'].includes(result.state) && !result.accountShown;) {
            if (isSsoFill && result.state === 'unverified' && typeof result.url === 'string' &&
                sameSiteOrigin(new URL(result.url).origin, expected.origin)) {
              break;
            }
            await delay(400);
            result = await call('observe');
          }
          result = shownAccount(result, true);
          break;
        }
      }
      const postFillConsent = await tryConsent();
      if (postFillConsent) return postFillConsent;
      let usedPasskey = false;
      if (result.state === 'passkey') {
        usedPasskey = true;
        result = await maybeTriggerPasskey(result);
      }
            if (isSsoFill && result.state === 'unverified' && typeof result.url === 'string' &&
          sameSiteOrigin(new URL(result.url).origin, expected.origin)) {
        result = { state: 'signed_in', account: account || fillAccount, url: result.url };
      }
      return project(result, result.state === 'signed_in' ? (usedPasskey ? 'passkey' : (isSsoFill ? 'sso' : 'password')) : null);
    } finally { await vault.closeAll(); await call('release').catch(() => {}); }
  } catch { return state(cardId, 'unavailable'); }
}

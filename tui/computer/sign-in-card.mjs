// The card owns this browser and its private pipe. Its Unix socket accepts only
// the fixed sign-in operations below. No page text, cookies or debugger endpoint leave it.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { findChrome } from '../../server/vendor/connectors/tevault/src/browser-chrome.js';

const [runtime, profile] = process.argv.slice(2);
// --cdp-url/--target-id: the card's own tab in the workspace's saved browser VM. The driver uses only that
// tab and never closes the browser, which other cards share.
const argValue = flag => { const i = process.argv.indexOf(flag); return i > 1 ? String(process.argv[i + 1] || '').trim() : ''; };
const cdpHttpUrl = argValue('--cdp-url');
const fixedTargetId = argValue('--target-id');
const request = JSON.parse(fs.readFileSync(path.join(runtime, 'request.json')));
if (request.assisted !== true) throw Error('This card does not support assisted sign-in');
const origin = new URL(request.url).origin;
let sendPayload = null;
let browserPid = process.pid;
if (cdpHttpUrl) {
  const parsedHttp = new URL(cdpHttpUrl);
  if (parsedHttp.hostname !== '127.0.0.1' || !/^[A-F0-9]{32}$/i.test(fixedTargetId)) throw Error('Invalid saved browser target');
  const version = await (await fetch(cdpHttpUrl.replace(/\/+$/, '') + '/json/version', { signal: AbortSignal.timeout(10000) })).json();
  const wsUrl = new URL(String(version?.webSocketDebuggerUrl || ''));
  wsUrl.hostname = parsedHttp.hostname;
  wsUrl.port = parsedHttp.port;
  const ws = new WebSocket(wsUrl.href);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Error('Saved browser connection timed out')), 10000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(t); reject(Error('Saved browser connection failed')); }, { once: true });
  });
  ws.addEventListener('message', ev => { try { dispatch(JSON.parse(String(ev.data || ''))); } catch {} });
  ws.addEventListener('close', () => {
    try { fs.writeFileSync(path.join(runtime, 'browser-exited'), '', { mode: 0o600 }); } catch {}
    process.exit(0);
  });
  process.on('exit', () => { try { ws.close(); } catch {} });
  sendPayload = payload => ws.send(JSON.stringify(payload));
} else {
  const browser = spawn(findChrome().binary, [
    '--remote-debugging-pipe', '--password-store=basic', '--no-first-run', '--no-default-browser-check',
    '--disable-sync', '--disable-background-networking', '--disable-session-crashed-bubble',
    '--user-data-dir=' + profile, '--new-window', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  browserPid = browser.pid;
  browser.once('error', () => process.exit(1));
  browser.once('exit', code => {
    fs.writeFileSync(path.join(runtime, 'browser-exited'), '', { mode: 0o600 });
    process.exit(code ?? 1);
  });
  process.on('exit', () => { try { browser.kill(); } catch {} });
  let fragment = '';
  browser.stdio[4].setEncoding('utf8');
  browser.stdio[4].on('data', bytes => {
    fragment += bytes;
    for (let i; (i = fragment.indexOf('\0')) >= 0;) {
      const raw = fragment.slice(0, i);
      fragment = fragment.slice(i + 1);
      if (!raw) continue;
      let msg;
      try { msg = JSON.parse(raw); } catch { continue; }
      dispatch(msg);
    }
  });
  sendPayload = payload => browser.stdio[3].write(JSON.stringify(payload) + '\0');
}
fs.writeFileSync(path.join(runtime, 'sign-in.pid'), String(browserPid), { mode: 0o600 });

let sequence = 0;
const pending = new Map();
const promotedSessions = new Map();
let promotedCdpHandler = null;
function dispatch(msg) {
  if (promotedCdpHandler) promotedCdpHandler(msg);
  else pending.get(msg.id)?.(msg);
}
function command(method, params = {}, sessionId, timeoutMs = 5000) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const finish = msg => {
      clearTimeout(timer);
      pending.delete(id);
      if (msg.error) {
        const detail = typeof msg.error === 'object' && msg.error.message ? `: ${msg.error.message}` : '';
        reject(Error('Browser operation unavailable: ' + method + detail));
      } else {
        resolve(msg.result);
      }
    };
    const timer = setTimeout(() => finish({ error: { message: 'timeout' } }), method === 'Target.getTargets' ? 15000 : timeoutMs);
    pending.set(id, finish);
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    sendPayload(payload);
  });
}

const targets = (await command('Target.getTargets')).targetInfos;
const target = fixedTargetId ? targets.find(t => t.type === 'page' && t.targetId === fixedTargetId)
  : targets.find(t => t.type === 'page' && t.url === 'about:blank');
if (!target) throw Error('Sign-in tab did not open');
const { sessionId } = await command('Target.attachToTarget', { targetId: target.targetId, flatten: true });
const send = (method, params) => command(method, params, sessionId);
await send('Page.enable');
await send('Page.navigate', { url: request.url });

// Runs in an isolated JS world of this card's original top-level tab. URL, form,
// and submit target are checked again at the moment of every credential operation.
async function interact(expectedOrigin, expectedAccount, action, value, ssoOrigin, expectedUrl) {
  if (!window.isSecureContext || window !== window.top)
    return { state: 'unavailable' };
  if (document.readyState === 'loading') return { state: 'loading' };
  const sameSiteOrigin = (a, b) => {
    if (a === b) return true;
    try {
      const ua = new URL(a), ub = new URL(b);
      if (ua.protocol !== 'https:' || ub.protocol !== 'https:' || ua.port || ub.port) return false;
      const ha = ua.hostname.toLowerCase(), hb = ub.hostname.toLowerCase();
      return ha === hb || ha === 'www.' + hb || hb === 'www.' + ha;
    } catch { return false; }
  };
  const visible = e => !!e && e.getClientRects().length > 0 && !e.hidden &&
    getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none';
  const text = (document.body?.innerText || '').slice(0, 10000);
  const passkeyPrompt = /\b(?:use (?:your |a )?(?:security key|passkey)|touch your security key|insert (?:your )?security key|tap your (?:security key|yubikey)|verify (?:it['’]?s you )?(?:with|by using) (?:your )?(?:security key|passkey)|waiting for (?:your )?security key)\b/i.test(text);
  const passkeyButtons = [...document.querySelectorAll('button,a,[role="button"],input[type="button"],input[type="submit"]')].filter(el => {
    if (!visible(el) || el.disabled) return false;
    const lbl = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
    return /^(?:use (?:a |your )?(?:security key|passkey)|sign in with (?:a )?(?:security key|passkey)|security key|passkey|try again)$/i.test(lbl);
  });
  const hasPasskeyScreen = passkeyPrompt || passkeyButtons.some(el => !/^try again$/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').trim()));
  if (action === 'trigger_passkey') {
    const btn = passkeyButtons.find(el => !/^try again$/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '').trim()))
      || (passkeyPrompt ? passkeyButtons[0] : null);
    if (!btn) return { state: hasPasskeyScreen ? 'passkey' : 'unverified', hasTrigger: false };
    btn.click();
    return { state: 'triggered' };
  }
  const onSite = sameSiteOrigin(location.origin, expectedOrigin);
  const address = location.origin + location.pathname;
  const loginRoute = /\/(?:login|log-in|sign-?in|oauth2?|authorize)(?:[/.]|$)/i.test(location.pathname);
  const authRoute = /\/(?:login|log-in|sign-?in|oauth2?|authorize|challenge|mfa|recover|reset|changepassword|forgot|sign-?up|register)(?:[/.]|$)/i.test(location.pathname);
  const forms = [...document.forms].filter(visible);
  const inputs = [...document.querySelectorAll('input')].filter(visible);
  const passwords = inputs.filter(e => e.type === 'password');
  const interactiveChallenge = [...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"]')]
    .some(el => visible(el) && el.getBoundingClientRect().width >= 140 && el.getBoundingClientRect().height >= 50);
  const managedChallenge = !passwords.length && document.querySelector('script[src*="/cdn-cgi/challenge-platform/"]') &&
    /just a moment|verifying|security verification|checking your browser/i.test(document.title + ' ' + text);
  const otpChallenge = inputs.some(e => e.autocomplete === 'one-time-code') ||
    /\b(?:enter (?:your |the |a )?(?:verification|security|one-time) code|approve (?:the|this) sign-in)\b/i.test(text);
  const captchaChallenge = interactiveChallenge ||
    /\b(?:verify you are human|complete (?:the |this )?captcha)\b/i.test(text);
  const challengeSignal = Boolean(managedChallenge || captchaChallenge || otpChallenge);
  // OAuth consent: the browser is already signed in to this origin (the
  // caller filled the IdP sign-in form first), the URL is still an
  // authorization request, and the page shows exactly one primary consent
  // button naming the expected account. Consent is clicked only here, in
  // the authenticated session; credentials are never filled on an
  // authorization request.
  const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };
  const queryKeys = new Set(location.search.replace(/^\?/, '').split('&').filter(Boolean)
    .map(p => safeDecode((p.split('=')[0] || '').toLowerCase())));
  // Consent is bound to the initiating request, not just to a page shape:
  // the current URL must carry the same client_id, redirect_uri,
  // response_type and state values as the request the flow was opened for.
  // A path match alone never enables consent.
  let requestParams = null;
  try {
    if (typeof expectedUrl === 'string' && expectedUrl) {
      const u = new URL(expectedUrl);
      requestParams = new URLSearchParams(u.search);
    }
  } catch { requestParams = null; }
  // Exact parsed-value binding: each initiating parameter must appear
  // exactly once on both sides with the identical non-empty decoded value,
  // and the live origin and path must be the initiating request's. A
  // parameter absent from the initiating request never counts as a match.
  let liveParams = null;
  try { liveParams = new URLSearchParams(location.search); } catch { liveParams = null; }
  const paramMatches = (key) => {
    if (!requestParams || !liveParams || !requestParams.has(key)) return false;
    const want = requestParams.getAll(key);
    const got = liveParams.getAll(key);
    return want.length === 1 && want[0] !== '' && got.length === 1 && got[0] === want[0];
  };
  const sameRequestTarget = (() => { try { return location.origin === new URL(expectedUrl).origin && location.pathname === new URL(expectedUrl).pathname; } catch { return false; } })();
  // The live authorization request must be the initiating request exactly:
  // the same origin and path, the same set of query parameters, each
  // appearing exactly once with the identical non-empty value.
  const isOAuthRequest = Boolean(requestParams && liveParams && sameRequestTarget &&
    ['client_id', 'redirect_uri', 'response_type', 'state'].every(key => requestParams.has(key)) &&
    [...requestParams.keys()].length === [...liveParams.keys()].length &&
    [...requestParams.keys()].every(key => paramMatches(key)));
  // The account must be presented in rendered page text, not merely appear
  // in the DOM source. innerText is the rendered text: it excludes hidden
  // elements and script contents, separates block elements, and joins
  // inline fragments, so an address rendered across child elements (even
  // directly under body) is found while a hidden copy never counts.
  // Exactly one distinct account may be presented, and it must be the
  // expected one.
  const emailsIn = s => new Set([...String(s || '').matchAll(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi)].map(m => m[0].toLowerCase()));
  const distinctAccounts = emailsIn(document.body?.innerText || '');
  const accountShown = Boolean(expectedAccount) && distinctAccounts.size === 1 &&
    distinctAccounts.has(expectedAccount.toLowerCase());
  // The consent control itself must be bound to the expected account: the
  // form it submits, or the nearest ancestor presenting an address in
  // rendered text, must name exactly the expected account and no other.
  // An account shown elsewhere on the page never authorizes clicking an
  // unrelated control.
  const consentButtonBound = btn => {
    if (!expectedAccount) return false;
    let scope = null;
    try { scope = btn.form || btn.closest?.('form') || null; } catch { scope = null; }
    if (!scope) {
      let el = btn.parentElement || null;
      for (let depth = 0; depth < 6 && el && el !== document.body && el !== document.documentElement; depth += 1) {
        if (visible(el) && typeof el.innerText === 'string' && emailsIn(el.innerText).size > 0) { scope = el; break; }
        el = el.parentElement || null;
      }
    }
    // A hidden scope's innerText can still return text in some engines, so
    // the selected scope itself must be rendered before it counts.
    if (!scope || scope === document.body || scope === document.documentElement || !visible(scope)) return false;
    const scoped = emailsIn(scope.innerText);
    return scoped.size === 1 && scoped.has(expectedAccount.toLowerCase());
  };
  // Only real controls count: a <button> or a submit input. Links and
  // role=button elements are never clicked for consent.
  const consentButtons = [...document.querySelectorAll('button,input[type="submit"]')].filter(el => {
    if (!visible(el) || el.disabled) return false;
    const lbl = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
    return /^(?:continue|allow|confirm|ok|accept)$/i.test(lbl);
  });
  const isConsentPage = onSite && isOAuthRequest && consentButtons.length === 1 && !passwords.length &&
    !challengeSignal && accountShown && consentButtonBound(consentButtons[0]);
  // A callback carrying an authorization code is reported separately from
  // `url` (which stays origin+pathname) so the caller can bind the code to
  // the original request before it is ever used. The callback lands on the
  // client's redirect_uri, which is usually a different origin than the IdP,
  // so this is reported on any credential-free https origin.
  const callbackUrl = location.protocol === 'https:' && !location.username && !location.password &&
    queryKeys.has('code') ? location.href : undefined;
  if (action === 'consent') {
    if (!isConsentPage) return { state: 'unverified' };
    consentButtons[0].click();
    return { state: 'consented' };
  }
  if (isConsentPage) return { state: 'consent', canConsent: true };
  if (managedChallenge || (otpChallenge && !passwords.length))
    return { state: 'challenge', ...(callbackUrl ? { callbackUrl } : {}) };
  if (passkeyPrompt && !passwords.length && !interactiveChallenge)
    return { state: 'passkey', hasTrigger: passkeyButtons.length > 0, ...(callbackUrl ? { callbackUrl } : {}) };
  const validSsoPage = !onSite && location.protocol === 'https:' && !location.port && Boolean(location.hostname);
  const ssoOriginMatches = Boolean(validSsoPage && ssoOrigin && sameSiteOrigin(location.origin, ssoOrigin));
  if (!onSite) {
    if (challengeSignal) return { state: 'challenge', ...(callbackUrl ? { callbackUrl } : {}) };
    if (hasPasskeyScreen && !passwords.length) return { state: 'passkey', hasTrigger: passkeyButtons.length > 0, ...(callbackUrl ? { callbackUrl } : {}) };
    if (!validSsoPage) return { state: 'unverified', ...(callbackUrl ? { callbackUrl } : {}) };
    if (['username', 'password', 'submit'].includes(action) && !ssoOriginMatches) {
      return { state: 'unverified', ...(callbackUrl ? { callbackUrl } : {}) };
    }
  }
  const formOrigin = onSite ? expectedOrigin : location.origin;
  if (/\/(?:reset|recover|forgot|signup|sign-up|register|changepassword|password\/new)(?:[/.]|$)/i.test(location.pathname) ||
      inputs.some(e => e.autocomplete === 'new-password'))
    return challengeSignal ? { state: 'challenge', ...(callbackUrl ? { callbackUrl } : {}) } : { state: 'unverified', ...(callbackUrl ? { callbackUrl } : {}) };

  if (onSite && authRoute && !passwords.length && !challengeSignal && expectedAccount &&
      /\b(?:have\s+successfully\s+logged\s+in|log\s*in\s+successful|successfully\s+authenticated)\b/i.test(text) &&
      text.toLowerCase().includes(expectedAccount.toLowerCase())) {
    return { state: 'signed_in', account: expectedAccount, url: address, ...(callbackUrl ? { callbackUrl } : {}) };
  }
  if (onSite && !authRoute && !passwords.length && !challengeSignal) {
    if (expectedOrigin === 'https://dash.cloudflare.com') {
      // This endpoint authenticates the browser's current session. Read only
      // the principal, in this isolated world, independently of dashboard HTML.
      try {
        const endpoint = expectedOrigin + '/api/v4/user';
        const r = await fetch(endpoint, {
          method: 'GET', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
          redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(3000),
        });
        if (r.ok && r.url === endpoint && r.headers.get('content-type')?.includes('application/json')) {
          const body = await r.json();
          const account = body?.result?.email;
          if (body.success === true && Array.isArray(body.errors) && !body.errors.length &&
              /^[0-9a-f]{32}$/i.test(body.result?.id || '') &&
              typeof account === 'string' && /^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(account) && account.length <= 120) {
            return expectedAccount && expectedAccount !== account ? { state: 'wrong_account' } : { state: 'signed_in', account, url: address, ...(callbackUrl ? { callbackUrl } : {}) };
          }
        }
      } catch { /* A signed-out or unverified page may still have a sign-in form. */ }
    }
    const labels = new Set();
    const add = s => { if (typeof s === 'string' && /^[\w.+@-]{1,120}$/.test(s.trim())) labels.add(s.trim()); };
    if (location.hostname === 'github.com') add(document.querySelector('meta[name="user-login"]')?.content);
    if ((location.hostname === 'www.npmjs.com' || location.hostname === 'npmjs.com') && expectedAccount) {
      const npmProfile = [...document.querySelectorAll('header a[href],nav a[href]')].some(el => {
        try {
          const u = new URL(el.href);
          return sameSiteOrigin(u.origin, expectedOrigin) &&
            (u.pathname === '/~' + expectedAccount || u.pathname.startsWith('/settings/' + expectedAccount + '/'));
        } catch { return false; }
      });
      if (npmProfile) add(expectedAccount);
    }
    if (location.hostname === 'mail.google.com') {
      for (const el of document.querySelectorAll('a[href^="https://accounts.google.com/SignOutOptions"]')) {
        if (visible(el)) add((el.getAttribute('aria-label') || '').match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i)?.[0]);
      }
    }
    // Generic sites must show both the identity and the authenticated sign-out
    // control together in account navigation. User content is never searched.
    for (const region of expectedOrigin === 'https://dash.cloudflare.com' ? [] : document.querySelectorAll('header,nav,[role="navigation"],[role="menu"]')) {
      const logout = [...region.querySelectorAll('a,button')].some(el => visible(el) &&
        /^(?:log out|sign out)$/i.test((el.getAttribute('aria-label') || el.innerText).trim()));
      if (!visible(region) || !logout) continue;
      for (const el of region.querySelectorAll('[aria-label],a[rel~="me"]')) {
        if (!visible(el)) continue;
        const label = el.getAttribute('aria-label') || '';
        const identity = /^(?:signed in as|current account|my account|account)\s*[:(]?\s+([\w.+@-]+)\)?$/i.exec(label);
        if (identity) add(identity[1]);
        else if (el.matches('a[rel~="me"]')) add(el.innerText);
      }
    }
    if (labels.size === 1) {
      const account = [...labels][0];
      if (expectedAccount && expectedAccount !== account) return { state: 'wrong_account' };
      return { state: 'signed_in', account, url: address, ...(callbackUrl ? { callbackUrl } : {}) };
    }
    if (labels.size > 1) return { state: 'unverified', ...(callbackUrl ? { callbackUrl } : {}) };
  }

  const loginButtonLabel = /^(?:log ?in|sign ?in|continue|next|submit)$/i;
  const nonLoginActionPath = /(?:sign[-_]?up|register|reset|forgot|changepassword|delete|remove|recover|checkout|subscribe|newsletter|unsubscribe|contact|feedback|search|settings|profile)/i;
  const isPasswordField = e => e.type === 'password' && e.autocomplete !== 'new-password';
  const isUsernameField = e => {
    if (!['text', 'email'].includes(e.type) || e.autocomplete === 'one-time-code') return false;
    const meta = (e.name || '') + ' ' + (e.id || '') + ' ' + (e.placeholder || '') + ' ' + (e.getAttribute('aria-label') || '');
    if (/(?:otp|totp|2fa|two[-_\s]?factor|mfa|captcha|verification|security[-_\s]?code|sms[-_\s]?code|passcode|token|challenge|recovery|\b(?:code|pin)\b)/i.test(meta)) return false;
    return ['email', 'username'].includes(e.autocomplete) ||
      /(?:user|email|login|identifier)/i.test((e.name || '') + ' ' + (e.id || '')) ||
      [e.placeholder, e.getAttribute('aria-label')].some(s =>
        /^(?:user ?name|e-?mail|user ?name or e-?mail|e-?mail or user ?name|e-?mail address|login|account|identifier)(?:\s*[:*])?$/i.test((s || '').trim())) ||
      e.type === 'email';
  };
  const checkPasswordBinding = (container, { inputsOnly = false } = {}) => {
    const fixed = [...(container.querySelectorAll?.('input[autocomplete="username"],input[type="email"]') || [])]
      .filter(e => (!inputsOnly || !e.form) && (e.readOnly || e.disabled || e.type === 'hidden')).map(e => (e.value || '').trim());
    const shown = inputsOnly ? [] : ((container.innerText || '').match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g) || []);
    const identities = new Set([...fixed, ...shown].filter(Boolean));
    if (!expectedAccount || identities.size !== 1) return 'skip';
    return identities.has(expectedAccount) ? 'ok' : 'wrong_account';
  };
  const allSubmitControls = [...document.querySelectorAll('button,input[type="submit"],input[type="image"]')];
  const candidates = [];
  for (const form of forms) {
    const fields = inputs.filter(e => e.form === form && !e.disabled && !e.readOnly);
    const password = fields.filter(isPasswordField);
    const username = fields.filter(isUsernameField);
    if (password.length > 1 || username.length > 1 || (!password.length && !username.length)) continue;
    if (!loginRoute && !password.length) continue;
    if (password.length && !username.length) {
      // A preselected account on the password step can differ from the
      // requested account. Withhold the password unless this form binds it.
      const binding = checkPasswordBinding(form);
      if (binding === 'wrong_account') return { state: 'wrong_account' };
      if (binding !== 'ok') continue;
    }
    const formButtons = [...form.querySelectorAll('button,input[type="submit"]')].filter(e => visible(e) && e.form === form);
    const submit = formButtons.filter(e => !e.disabled && loginButtonLabel.test((e.innerText || e.value || e.getAttribute('aria-label') || '').trim()));
    if (!loginRoute && submit.length !== 1) continue;
    const button = submit.length === 1 ? submit[0] : null;
    const rawAction = button?.getAttribute('formaction') || form.getAttribute?.('action') || (typeof form.action === 'string' ? form.action : '') || location.href;
    let target;
    try { target = new URL(rawAction, document.baseURI || location.href); } catch { continue; }
    const method = (button?.getAttribute('formmethod') || form.getAttribute?.('method') || (typeof form.method === 'string' ? form.method : '') || 'post').toLowerCase();
    const formTarget = button?.getAttribute('formtarget') || form.getAttribute?.('target') || (typeof form.target === 'string' ? form.target : '') || '';
    if (!sameSiteOrigin(target.origin, formOrigin) || target.username || target.password ||
        nonLoginActionPath.test(target.pathname)) continue;
    const badFormAction = allSubmitControls.some(e => {
      if (e.form !== form) return false;
      const fa = e.getAttribute('formaction');
      if (!fa) return false;
      try {
        const u = new URL(fa, document.baseURI || location.href);
        return !sameSiteOrigin(u.origin, formOrigin) || Boolean(u.username || u.password) || nonLoginActionPath.test(u.pathname);
      } catch { return true; }
    });
    if (badFormAction) continue;
    if (!button) {
      const anyLoginBtn = formButtons.some(e => loginButtonLabel.test((e.innerText || e.value || e.getAttribute('aria-label') || '').trim()));
      const nonLoginSubmit = formButtons.some(e =>
        (e.type || '').toLowerCase() !== 'button' && !loginButtonLabel.test((e.innerText || e.value || e.getAttribute('aria-label') || '').trim()));
      const loginFormHint = /(?:login|log[-_]?in|sign[-_]?in|auth)/i.test((form.id || '') + ' ' + (form.name || '') + ' ' + target.pathname);
      if (nonLoginSubmit || (!password.length && !anyLoginBtn && !loginFormHint)) continue;
    }
    // A GET form is accepted for submit only for script-handled sign-in: submit()
    // below cancels any native GET submission so credentials never enter a URL.
    const canSubmit = Boolean(button && !challengeSignal && ['post', 'get'].includes(method) && ['', '_self'].includes(formTarget));
    candidates.push({ password: password[0], username: username[0], button, form, nativeGet: method === 'get', canSubmit });
  }
  if (!candidates.length && loginRoute && !nonLoginActionPath.test(location.pathname)) {
    // Support same-site login screens whose visible inputs live outside a <form>
    // (fill-only before returning the Computer card; never auto-submit).
    const freeFields = inputs.filter(e => !e.form && !e.disabled && !e.readOnly);
    const password = freeFields.filter(isPasswordField);
    const username = freeFields.filter(isUsernameField);
    if (password.length <= 1 && username.length <= 1 && (password.length || username.length)) {
      let ok = true;
      if (password.length && !username.length) {
        const binding = checkPasswordBinding(document, { inputsOnly: true });
        if (binding === 'wrong_account') return { state: 'wrong_account' };
        ok = binding === 'ok';
      }
      if (ok) candidates.push({ password: password[0], username: username[0], button: null, form: null, nativeGet: false, canSubmit: false });
    }
  }
  if (candidates.length === 1) {
    const { username, password, button, form, nativeGet, canSubmit } = candidates[0];
    if (action === 'username' || action === 'password') {
      const input = action === 'password' ? password : username;
      if (!input) return { state: 'unverified' };
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { state: 'filled' };
    }
    if (action === 'submit') {
      if (challengeSignal) return { state: 'challenge' };
      if (!canSubmit || !button || (password && !password.value) || (username && !username.value)) return { state: 'unverified' };
      // Page handlers run before this last window listener. If none of them took
      // over the submission, cancel it rather than send credentials in a GET URL.
      let refused = false;
      const guard = event => {
        if (event.target === form && !event.defaultPrevented) { event.preventDefault(); refused = true; }
      };
      if (nativeGet) window.addEventListener('submit', guard);
      try { button.click(); } finally { if (nativeGet) window.removeEventListener('submit', guard); }
      return { state: refused ? 'unverified' : 'submitted' };
    }
    const fieldInfo = {
      username: !!username,
      password: !!password,
      usernameMatches: Boolean(username && expectedAccount && (username.value || '').trim().toLowerCase() === expectedAccount.toLowerCase()),
      canSubmit: Boolean(canSubmit),
    };
    if (!onSite) {
      if (challengeSignal) return { state: 'challenge', ...fieldInfo, ...(callbackUrl ? { callbackUrl } : {}) };
      return { state: 'sso_login_required', ssoSite: location.hostname.toLowerCase(), ssoOrigin: location.origin, ...fieldInfo, ...(callbackUrl ? { callbackUrl } : {}) };
    }
    return challengeSignal ? { state: 'challenge', ...fieldInfo, ...(callbackUrl ? { callbackUrl } : {}) } : { state: 'login_required', ...fieldInfo, ...(callbackUrl ? { callbackUrl } : {}) };
  }
  if (challengeSignal) return { state: 'challenge', ...(callbackUrl ? { callbackUrl } : {}) };
  if (!onSite) return { state: 'unverified', ...(callbackUrl ? { callbackUrl } : {}) };
  if (action === 'enter' && !authRoute && !passwords.length) {
    const links = [...document.querySelectorAll('a[href]')].filter(el => {
      if (!visible(el) || !/^(?:sign in|log in|login)$/i.test(el.innerText.trim())) return false;
      const url = new URL(el.href);
      return sameSiteOrigin(url.origin, expectedOrigin) && !url.username && !url.password && !url.search && !url.hash &&
        /\/(?:login|log-in|signin|sign-in)(?:[/.]|$)/i.test(url.pathname);
    });
    const urls = new Set(links.map(el => el.href));
    if (urls.size === 1) { location.assign(links[0].href); return { state: 'navigating' }; }
  }
  if (authRoute || passwords.length) return { state: 'unverified', ...(callbackUrl ? { callbackUrl } : {}) };
  // Report where the page shows exactly the requested account outside page
  // content and form fields: accountShown anywhere in the page chrome (used only
  // right after the caller submitted that account's saved login), accountInChrome
  // only in account navigation (header, nav, sidebar).
  const shown = !expectedAccount ? [] : [...document.querySelectorAll('body *')].filter(el =>
    el.children.length === 0 && visible(el) && el.textContent.trim().toLowerCase() === expectedAccount.toLowerCase() &&
    !el.closest('main,article,[role="main"],form,[contenteditable],input,textarea,select,iframe'));
  return { state: 'unverified', url: address, accountShown: shown.length > 0,
    accountInChrome: shown.some(el => el.closest('header,nav,aside,[role="navigation"],[role="banner"],[data-sidebar]')),
    ...(callbackUrl ? { callbackUrl } : {}) };
}
let holder = null;
let promoted = false;
async function operation(op) {
  if (op.action === 'close' && fs.existsSync(path.join(runtime, 'closed'))) {
    if (cdpHttpUrl) {
      setTimeout(() => process.exit(0), 50);
      return { state: 'closing' };
    }
    await command('Browser.close');
    return { state: 'closing' };
  }
  if (op.action === 'promote_form') {
    const promoteFile = path.join(runtime, 'promote-form.json');
    if (promoted || !fs.existsSync(promoteFile)) return { state: 'unavailable' };
    let targetUrl = '';
    try {
      const parsedReq = JSON.parse(fs.readFileSync(promoteFile, 'utf8'));
      const u = new URL(String(parsedReq?.url || '').trim());
      if (u.protocol !== 'https:' || !u.hostname || u.username || u.password || /[ -]/.test(u.href)) {
        return { state: 'unavailable' };
      }
      targetUrl = u.href;
    } catch {
      return { state: 'unavailable' };
    }
    promoted = true;
    holder = null;
    try { fs.unlinkSync(promoteFile); } catch {}
    // Permanently shut down sign-in.sock before opening form.sock so no credential
    // fill operations can ever execute after one-way promotion to form mode.
    try { service.close(); } catch {}
    try { fs.unlinkSync(socketPath); } catch {}
    fs.writeFileSync(path.join(runtime, 'form.pid'), String(browserPid), { mode: 0o600 });
    const { createCdpMessageHandler, startFormSocketService } = await import('./form-card.mjs');
    promotedCdpHandler = createCdpMessageHandler({ pending, sessions: promotedSessions, command });
    promotedSessions.set(sessionId, {
      sessionId,
      targetId: target.targetId,
      type: 'page',
      url: targetUrl,
      title: '',
      parentSessionId: null,
    });
    await command('Runtime.enable', {}, sessionId, 10000);
    await command('DOM.enable', {}, sessionId, 10000);
    await command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId, 10000);
    await command('Page.navigate', { url: targetUrl }, sessionId, 15000);
    await new Promise(resolve => setTimeout(resolve, 600));
    await startFormSocketService({ runtime, command, sessions: promotedSessions, mainSessionId: sessionId, keepBrowser: Boolean(cdpHttpUrl) });
    return { state: 'promoted', url: targetUrl };
  }
  if (promoted) return { state: 'unavailable' };
  if (op.action === 'claim') {
    if (holder && Date.now() < holder.until) return { state: 'busy' };
    holder = { token: randomUUID(), until: Date.now() + 45000 };
    return { state: 'claimed', token: holder.token };
  }
  if (op.action === 'release') {
    if (holder && op.token === holder.token) holder = null;
    return { state: 'released' };
  }
  if (['username', 'password', 'submit', 'trigger_passkey', 'consent'].includes(op.action)) {
    if (!holder || !op.token || op.token !== holder.token || Date.now() >= holder.until) return { state: 'busy' };
    holder.until = Date.now() + 45000;
  }
  if (!['observe','enter','username','password','submit','trigger_passkey','consent'].includes(op.action) ||
      (op.account && !/^[\w.+@-]{1,120}$/.test(op.account)) ||
      (op.value && (typeof op.value !== 'string' || op.value.length > 2048))) return { state: 'unverified' };
  const { frameTree } = await send('Page.getFrameTree');
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'TEHarness sign-in' });
  const rawSsoOrigin = typeof op.ssoOrigin === 'string' ? op.ssoOrigin.trim() : '';
  const safeSsoOrigin = /^https:\/\/[a-z0-9.-]+$/i.test(rawSsoOrigin) ? rawSsoOrigin : '';
  const rawExpectedUrl = typeof op.expectedUrl === 'string' ? op.expectedUrl.trim() : '';
  let safeExpectedUrl = '';
  try {
    const parsed = new URL(rawExpectedUrl);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && rawExpectedUrl.length <= 4096) safeExpectedUrl = rawExpectedUrl;
  } catch {}
  const { result, exceptionDetails } = await send('Runtime.callFunctionOn', {
    executionContextId, functionDeclaration: interact.toString(), returnByValue: true, awaitPromise: true,
    arguments: [origin, op.account || '', op.action, op.value || '', safeSsoOrigin, safeExpectedUrl].map(value => ({ value })),
  });
  if (exceptionDetails || !result?.value) throw Error('Page unavailable');
  return result.value;
}

const socketPath = path.join(runtime, 'sign-in.sock');
const service = net.createServer(conn => {
  let line = '';
  conn.setEncoding('utf8').setTimeout(25000, () => conn.destroy());
  conn.on('error', () => {});
  conn.on('data', data => {
    line += data;
    if (line.length > 8192) return conn.destroy();
    if (line.endsWith('\n')) {
      conn.pause();
      Promise.resolve().then(() => operation(JSON.parse(line)))
        .catch(() => ({ state: 'unavailable' }))
        .then(reply => conn.end(JSON.stringify(reply) + '\n'));
    }
  });
});
await new Promise((resolve, reject) => service.once('error', reject).listen(socketPath, resolve));
fs.chmodSync(socketPath, 0o600);

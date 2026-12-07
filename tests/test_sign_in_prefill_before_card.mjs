import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { signInBrowser } from '../tui/computer/browser-sign-in.mjs';
import { createVault } from '../server/vendor/connectors/tevault/src/vault.js';

const source = fs.readFileSync(new URL('../tui/computer/sign-in-card.mjs', import.meta.url), 'utf8');
const interaction = source.match(/(async function interact\([\s\S]*?\n\})\nlet holder/)[1];

function makeDom({
  url = 'https://portal.example.test/login',
  secure = true,
  top = true,
  text = '',
  title = '',
  forms = [],
  freeInputs = [],
  iframes = [],
  scripts = [],
  passkeyButtons = [],
  onSubmit = null,
} = {}) {
  const events = [];
  class MockEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = Boolean(opts.bubbles);
      this.defaultPrevented = false;
      this.target = null;
    }
    preventDefault() { this.defaultPrevented = true; }
  }
  class MockHTMLInputElement {}
  Object.defineProperty(MockHTMLInputElement.prototype, 'value', {
    configurable: true,
    get() { return this._value ?? ''; },
    set(v) { this._value = String(v ?? ''); },
  });

  const makeVisible = (el = {}) => ({
    hidden: false,
    disabled: false,
    readOnly: false,
    children: [],
    attrs: {},
    getClientRects() { return this.hidden ? [] : [{ width: 200, height: 80 }]; },
    getBoundingClientRect() { return this.hidden ? { width: 0, height: 0 } : { width: 200, height: 80 }; },
    getAttribute(k) { return this.attrs?.[k] ?? null; },
    closest: () => null,
    matches: () => false,
    ...el,
  });

  const makeInput = (spec = {}, form = null) => {
    const inp = Object.assign(new MockHTMLInputElement(), makeVisible({
      type: 'text',
      name: '',
      id: '',
      autocomplete: '',
      placeholder: '',
      form,
      ...spec,
    }));
    inp._value = spec.value ?? '';
    inp.dispatchEvent = (ev) => {
      events.push({ id: inp.id || inp.name || inp.type, type: ev.type, value: inp._value });
      if (typeof spec.onInput === 'function') spec.onInput(inp, ev);
      return true;
    };
    return inp;
  };

  const allInputs = [];
  const allButtons = [];
  const docForms = forms.map((fSpec) => {
    const fInputs = [];
    const fButtons = [];
    const f = makeVisible({
      id: fSpec.id ?? '',
      name: fSpec.name ?? '',
      action: fSpec.action ?? url,
      method: fSpec.method ?? 'POST',
      target: fSpec.target ?? '',
      innerText: fSpec.innerText ?? '',
      attrs: {
        ...(fSpec.action !== undefined ? { action: fSpec.action } : {}),
        ...(fSpec.method !== undefined ? { method: fSpec.method } : {}),
        ...(fSpec.target !== undefined ? { target: fSpec.target } : {}),
        ...(fSpec.attrs || {}),
      },
      querySelectorAll(sel) {
        if (sel.includes('button,input[type="submit"]')) return fButtons;
        if (sel.includes('input[autocomplete="username"]')) {
          return fInputs.filter((i) => i.autocomplete === 'username' || i.type === 'email');
        }
        return [];
      },
    });
    for (const iSpec of (fSpec.inputs || [])) {
      const inp = makeInput(iSpec, f);
      fInputs.push(inp);
      allInputs.push(inp);
    }
    for (const bSpec of (fSpec.buttons || [])) {
      const btn = makeVisible({
        innerText: bSpec.innerText ?? '',
        value: bSpec.value ?? '',
        type: bSpec.type ?? 'submit',
        form: bSpec.outsideForm && !bSpec.bindForm ? null : f,
        disabled: Boolean(bSpec.disabled),
        ...bSpec,
        click() {
          events.push({ clicked: btn.id || btn.innerText });
          if (typeof bSpec.onClick === 'function') bSpec.onClick(btn, f);
          if (typeof onSubmit === 'function') onSubmit(f, btn);
        },
      });
      allButtons.push(btn);
      if (!bSpec.outsideForm) fButtons.push(btn);
    }
    f._inputs = fInputs;
    f._buttons = fButtons;
    return f;
  });

  for (const iSpec of freeInputs) {
    allInputs.push(makeInput(iSpec, null));
  }

  const docIframes = iframes.map((spec) => makeVisible(spec));
  const docPasskeyButtons = passkeyButtons.map((spec) => makeVisible(spec));
  const listeners = new Map();
  const win = {
    isSecureContext: secure,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  win.top = top ? win : {};

  const state = { url, text, title, docForms, allInputs, allButtons, docIframes, scripts, docPasskeyButtons };
  const doc = {
    readyState: 'complete',
    get baseURI() { return state.url; },
    get title() { return state.title; },
    get body() {
      return {
        innerText: state.text,
      };
    },
    get forms() { return state.docForms; },
    querySelectorAll(sel) {
      if (sel === 'input') return state.allInputs;
      if (sel.includes('input[autocomplete="username"]')) {
        return state.allInputs.filter((i) => i.autocomplete === 'username' || i.type === 'email');
      }
      if (sel.includes('input[type="image"]')) return state.allButtons;
      if (sel.includes('iframe[src*=')) return state.docIframes;
      if (sel.includes('button,a,[role="button"]')) return [...state.docPasskeyButtons, ...state.allButtons];
      if (sel.includes('header,nav')) return [];
      if (sel === 'body *') return [];
      return [];
    },
    querySelector(sel) {
      if (sel.includes('cdn-cgi/challenge-platform') && state.scripts.some((s) => s.includes('cdn-cgi/challenge-platform'))) {
        return {};
      }
      return null;
    },
  };

  async function run(expectedOrigin, expectedAccount, action, value = '') {
    return vm.runInNewContext(
      '(' + interaction + ')(expectedOrigin, expectedAccount, action, value)',
      {
        URL,
        Event: MockEvent,
        HTMLInputElement: MockHTMLInputElement,
        expectedOrigin,
        expectedAccount,
        action,
        value,
        window: win,
        document: doc,
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
        location: new URL(state.url),
      },
    );
  }

  return { run, state, events, docForms, allInputs };
}

async function runSignInFlow(t, { site, url, account, password, dom, observeOnly = false, hasLogin = true, externalVaultBin = null }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-prefill-'));
  const prevEnv = {
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    TEHARNESS_TEVAULT_BIN: process.env.TEHARNESS_TEVAULT_BIN,
  };
  const bus = net.createServer();
  await new Promise((resolve, reject) => bus.once('error', reject).listen(path.join(tmp, 'bus'), resolve));
  process.env.XDG_RUNTIME_DIR = tmp;
  if (externalVaultBin) process.env.TEHARNESS_TEVAULT_BIN = externalVaultBin;
  else delete process.env.TEHARNESS_TEVAULT_BIN;

  const vaultDir = path.join(tmp, 'vault');
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  if (hasLogin) {
    const seedVault = createVault({ home: vaultDir, env: { ...process.env, TEVAULT_HOME: vaultDir } });
    try {
      const saved = await seedVault.call('vault_save_login', {
        site,
        username: account,
        password,
        origin: 'https://' + site,
      });
      assert.equal(saved.ok, true, 'seeded synthetic login: ' + JSON.stringify(saved));
    } finally {
      await seedVault.closeAll();
    }
  }

  const cardId = crypto.randomBytes(16).toString('hex');
  const cardDir = path.join(tmp, 'teharness-computer', cardId);
  fs.mkdirSync(cardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cardDir, 'request.json'), JSON.stringify({
    url,
    workspace: 'ws-prefill',
    assisted: true,
  }), { mode: 0o600 });

  const origin = new URL(url).origin;
  const opLog = [];
  let holder = null;
  const sock = net.createServer((conn) => {
    let line = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      line += chunk;
      if (!line.endsWith('\n')) return;
      conn.pause();
      Promise.resolve().then(async () => {
        const op = JSON.parse(line);
        opLog.push({ action: op.action, hasValue: Boolean(op.value) });
        if (op.action === 'claim') {
          holder = 'tok-1';
          return { state: 'claimed', token: holder };
        }
        if (op.action === 'release') {
          holder = null;
          return { state: 'released' };
        }
        return await dom.run(origin, op.account || '', op.action, op.value || '');
      }).then((reply) => conn.end(JSON.stringify(reply) + '\n'));
    });
  });
  await new Promise((resolve, reject) => sock.once('error', reject).listen(path.join(cardDir, 'sign-in.sock'), resolve));

  t.after(async () => {
    await new Promise((r) => sock.close(() => r()));
    await new Promise((r) => bus.close(() => r()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const flow = {
    id: 'flow-' + crypto.randomBytes(4).toString('hex'),
    cardId,
    site,
    url,
    account,
    hasLogin,
    workspaceId: 'ws-prefill',
    vaultScope: 'workspace:ws-prefill',
  };
  const scope = {
    workspaceId: 'ws-prefill',
    vaultScope: 'workspace:ws-prefill',
    vaultDir,
    passkeyAllowed: false,
  };
  const res = await signInBrowser(flow, scope, { observeOnly, fillAllowed: true, openCard: async () => {} });
  return { res, opLog };
}

test('Porkbun-style form (id=loginForm, outside disabled Continue button, iframe target) prefills email before returning Computer Card', async (t) => {
  const dom = makeDom({
    url: 'https://porkbun.com/account/login',
    title: 'porkbun.com | account login',
    text: 'Log in to an Existing Account',
    forms: [{
      id: 'loginForm',
      action: '/blank',
      method: 'POST',
      target: 'lame_login_iframe',
      inputs: [
        { type: 'text', id: 'loginUsername', name: 'loginUsername', autocomplete: 'username' },
        { type: 'password', id: 'loginPassword', name: 'loginPassword', autocomplete: 'current-password', hidden: true },
        { type: 'text', id: 'twoFactorLoginCode', autocomplete: 'one-time-code', hidden: true },
      ],
      buttons: [
        { id: 'loginContinueButton', innerText: 'Continue', disabled: true, outsideForm: true },
      ],
    }],
  });

  const { res, opLog } = await runSignInFlow(t, {
    site: 'porkbun.com',
    url: 'https://porkbun.com/account/login',
    account: 'alice@example.com',
    password: 'synthetic-porkbun-password',
    dom,
  });

  assert.equal(res.state, 'needs_person');
  assert.equal(res.reason, 'login_required');
  assert.equal(dom.allInputs[0].value, 'alice@example.com', 'email/username MUST be filled before returning Computer Card');
  assert.equal(dom.allInputs[1].value, '', 'hidden step-2 password must remain untouched on step 1');
  assert.ok(opLog.some((o) => o.action === 'username'));
  assert.ok(!opLog.some((o) => o.action === 'submit'), 'must not attempt to submit when button is outside form / disabled');
});

test('1-step login page WITH visible CAPTCHA prefills BOTH email and password before returning Computer Card (never submits past CAPTCHA)', async (t) => {
  const dom = makeDom({
    url: 'https://portal.example.test/login',
    text: 'Sign in to Portal. Complete the captcha below to continue.',
    iframes: [{ src: 'https://challenges.cloudflare.com/turnstile/v0/widget' }],
    forms: [{
      action: '/login',
      method: 'POST',
      inputs: [
        { type: 'email', id: 'email', name: 'email', autocomplete: 'username' },
        { type: 'password', id: 'password', name: 'password', autocomplete: 'current-password' },
      ],
      buttons: [{ id: 'signin', innerText: 'Sign in' }],
    }],
  });

  const { res, opLog } = await runSignInFlow(t, {
    site: 'portal.example.test',
    url: 'https://portal.example.test/login',
    account: 'alice@example.com',
    password: 'synthetic-captcha-password',
    dom,
  });

  assert.equal(res.state, 'needs_person');
  assert.equal(res.reason, 'challenge');
  assert.equal(dom.allInputs[0].value, 'alice@example.com', 'email MUST be filled before returning challenge Computer Card');
  assert.equal(dom.allInputs[1].value, 'synthetic-captcha-password', 'password MUST be filled before returning challenge Computer Card');
  assert.ok(!opLog.some((o) => o.action === 'submit'), 'must NEVER auto-submit past a CAPTCHA challenge');
});

test('Disabled-button login form prefills BOTH email and password before returning Computer Card without extra auto-submit', async (t) => {
  let submitted = false;
  const dom = makeDom({
    url: 'https://portal.example.test/login',
    text: 'Sign in',
    forms: [{
      action: '/login',
      method: 'POST',
      inputs: [
        { type: 'email', id: 'email', name: 'email', autocomplete: 'email' },
        { type: 'password', id: 'pass', name: 'password', autocomplete: 'current-password' },
      ],
      buttons: [{
        id: 'submitBtn',
        innerText: 'Log in',
        disabled: true,
        onClick() { submitted = true; },
      }],
    }],
  });

  const { res, opLog } = await runSignInFlow(t, {
    site: 'portal.example.test',
    url: 'https://portal.example.test/login',
    account: 'alice@example.com',
    password: 'synthetic-disabled-btn-password',
    dom,
  });

  assert.equal(dom.allInputs[0].value, 'alice@example.com');
  assert.equal(dom.allInputs[1].value, 'synthetic-disabled-btn-password');
  assert.equal(submitted, false, 'fill-only disabled button must not auto-submit');
  assert.ok(!opLog.some((o) => o.action === 'submit'));
  assert.equal(res.state, 'needs_person');
  assert.equal(res.reason, 'login_required');
});

test('Overwrites stale prefilled wrong-account email and stale autofilled password before returning Card', async (t) => {
  const dom = makeDom({
    url: 'https://portal.example.test/login',
    text: 'Sign in. Complete the captcha below.',
    forms: [{
      action: '/login',
      method: 'POST',
      inputs: [
        { type: 'email', id: 'email', name: 'email', autocomplete: 'username', value: 'bob@example.com' },
        { type: 'password', id: 'password', name: 'password', autocomplete: 'current-password', value: 'stale-browser-autofill' },
      ],
      buttons: [{ id: 'signin', innerText: 'Sign in' }],
    }],
  });

  const { res } = await runSignInFlow(t, {
    site: 'portal.example.test',
    url: 'https://portal.example.test/login',
    account: 'alice@example.com',
    password: 'synthetic-alice-password',
    dom,
  });

  assert.equal(res.state, 'needs_person');
  assert.equal(res.reason, 'challenge');
  assert.equal(dom.allInputs[0].value, 'alice@example.com', 'must overwrite stale wrong-account username');
  assert.equal(dom.allInputs[1].value, 'synthetic-alice-password', 'must overwrite stale browser-autofilled password');
});

test('Non-<form> SPA login screen on /login (including dual placeholder + aria-label) prefills BOTH email and password before returning Computer Card', async (t) => {
  const dom = makeDom({
    url: 'https://portal.example.test/login',
    text: 'Welcome back',
    freeInputs: [
      { type: 'text', placeholder: 'Email address', attrs: { 'aria-label': 'Email address' } },
      { type: 'password', placeholder: 'Password' },
    ],
  });

  const { res, opLog } = await runSignInFlow(t, {
    site: 'portal.example.test',
    url: 'https://portal.example.test/login',
    account: 'alice@example.com',
    password: 'synthetic-nonform-password',
    dom,
  });

  assert.equal(res.state, 'needs_person');
  assert.equal(res.reason, 'login_required');
  assert.equal(dom.allInputs[0].value, 'alice@example.com');
  assert.equal(dom.allInputs[1].value, 'synthetic-nonform-password');
  assert.ok(!opLog.some((o) => o.action === 'submit'));
});

test('2-step login where step 2 has password + CAPTCHA prefills BOTH step 1 email and step 2 password before returning Card', async (t) => {
  const dom = makeDom({
    url: 'https://portal.example.test/login',
    text: 'Sign in',
    forms: [{
      action: '/login',
      method: 'POST',
      inputs: [
        { type: 'text', id: 'loginUsername', name: 'loginUsername', autocomplete: 'username' },
        { type: 'password', id: 'loginPassword', name: 'loginPassword', autocomplete: 'current-password', hidden: true },
      ],
      buttons: [{
        id: 'continueBtn',
        innerText: 'Continue',
        onClick() {
          dom.allInputs[0].disabled = true;
          dom.allInputs[1].hidden = false;
          dom.state.text = 'Next, enter your password. Complete the captcha below.';
        },
      }],
    }],
  });

  const { res } = await runSignInFlow(t, {
    site: 'portal.example.test',
    url: 'https://portal.example.test/login',
    account: 'alice@example.com',
    password: 'synthetic-step2-password',
    dom,
  });

  assert.equal(res.state, 'needs_person');
  assert.equal(res.reason, 'challenge');
  assert.equal(dom.allInputs[0].value, 'alice@example.com');
  assert.equal(dom.allInputs[1].value, 'synthetic-step2-password');
});

test('/login with a footer newsletter form still prefills the real login form (never blocked or leaked to newsletter)', async (t) => {
  const dom = makeDom({
    url: 'https://portal.example.test/login',
    text: 'Sign in',
    forms: [
      {
        id: 'loginForm',
        action: '/blank',
        method: 'POST',
        target: 'lame_login_iframe',
        inputs: [{ type: 'text', id: 'loginUsername', name: 'loginUsername', autocomplete: 'username' }],
        buttons: [{ id: 'continueBtn', innerText: 'Continue', disabled: true, outsideForm: true }],
      },
      {
        id: 'footerNewsletter',
        action: '/subscribe',
        method: 'POST',
        inputs: [{ type: 'email', id: 'newsletterEmail', name: 'email', autocomplete: 'email' }],
        buttons: [{ id: 'subBtn', innerText: 'Subscribe' }],
      },
    ],
  });

  const { res } = await runSignInFlow(t, {
    site: 'portal.example.test',
    url: 'https://portal.example.test/login',
    account: 'alice@example.com',
    password: 'synthetic-password',
    dom,
  });

  assert.equal(res.state, 'needs_person');
  assert.equal(res.reason, 'login_required');
  assert.equal(dom.allInputs[0].value, 'alice@example.com', 'real login form must be prefilled');
  assert.equal(dom.allInputs[1].value, '', 'newsletter form must NEVER be filled');
});

test('Security controls: blocks cross-origin/malicious formaction, settings forms, MFA/OTP inputs, interactiveChallenge-over-passkey, external vault reason, and observeOnly', async (t) => {
  // 1. Disabled button with malicious cross-origin formaction: refuses fill
  const evilFormAction = makeDom({
    url: 'https://portal.example.test/login',
    forms: [{
      action: '',
      method: 'POST',
      inputs: [
        { type: 'email', name: 'email', autocomplete: 'username' },
        { type: 'password', name: 'password', autocomplete: 'current-password' },
      ],
      buttons: [{
        innerText: 'Sign in',
        disabled: true,
        attrs: { formaction: 'https://evil.example.test/steal' },
      }],
    }],
  });
  assert.equal((await evilFormAction.run('https://portal.example.test', 'alice@example.com', 'observe')).state, 'unverified');
  assert.equal((await evilFormAction.run('https://portal.example.test', 'alice@example.com', 'username', 'alice@example.com')).state, 'unverified');
  assert.equal(evilFormAction.allInputs[0].value, '');

  // 2. Non-auth /settings/smtp form with "Save settings" button: refuses fill
  const smtpSettings = makeDom({
    url: 'https://portal.example.test/settings/smtp',
    forms: [{
      action: '/settings/smtp',
      method: 'POST',
      inputs: [
        { type: 'text', name: 'smtp_user', autocomplete: 'username' },
        { type: 'password', name: 'smtp_password', autocomplete: 'current-password' },
      ],
      buttons: [{ innerText: 'Save settings' }],
    }],
  });
  assert.equal((await smtpSettings.run('https://portal.example.test', 'alice@example.com', 'observe')).state, 'unverified');
  assert.equal(smtpSettings.allInputs[0].value, '');

  // 3. Non-form free password+email inputs on /checkout or /settings: refuses fill
  const freeCheckout = makeDom({
    url: 'https://portal.example.test/checkout',
    freeInputs: [
      { type: 'email', name: 'email' },
      { type: 'password', name: 'password' },
    ],
  });
  assert.equal((await freeCheckout.run('https://portal.example.test', 'alice@example.com', 'observe')).state, 'unverified');
  assert.equal(freeCheckout.allInputs[0].value, '');

  // 4. MFA / OTP challenge route & code-labeled inputs: refuses email fill
  for (const spec of [
    { url: 'https://portal.example.test/mfa', text: 'Enter your verification code', input: { type: 'text', name: 'email_code', placeholder: 'Verification code' } },
    { url: 'https://portal.example.test/login', text: 'Sign in', input: { type: 'text', id: 'loginCode', placeholder: 'Email verification code' } },
    { url: 'https://portal.example.test/login', text: 'Sign in', input: { type: 'text', id: 'twoFactorLoginCode', name: 'twoFactorLoginCode' } },
    { url: 'https://portal.example.test/challenge', text: 'Sign in', input: { type: 'text', id: 'email', name: 'email' } },
  ]) {
    const d = makeDom({
      url: spec.url,
      text: spec.text,
      forms: [{ id: 'loginForm', action: '/login', method: 'POST', inputs: [spec.input] }],
    });
    const r = await d.run('https://portal.example.test', 'alice@example.com', 'username', 'alice@example.com');
    assert.notEqual(r.state, 'filled', 'must NEVER fill OTP/MFA input: ' + JSON.stringify(spec));
    assert.equal(d.allInputs[0].value, '');
  }

  // 5. interactiveChallenge wins over passkeyPrompt when no password field (never click passkey past CAPTCHA)
  const captchaAndPasskey = makeDom({
    url: 'https://portal.example.test/login',
    text: 'Touch your security key to continue',
    iframes: [{ src: 'https://challenges.cloudflare.com/turnstile/v0/widget' }],
    passkeyButtons: [{ innerText: 'Use passkey' }],
  });
  assert.equal((await captchaAndPasskey.run('https://portal.example.test', 'alice@example.com', 'observe')).state, 'challenge');

  // 6. Off-site origin with CAPTCHA + inputs: refuses fill
  const offSite = makeDom({
    url: 'https://evil.example.test/login',
    text: 'Please verify you are human',
    forms: [{
      action: '/login',
      method: 'POST',
      inputs: [
        { type: 'email', name: 'email', autocomplete: 'username' },
        { type: 'password', name: 'password', autocomplete: 'current-password' },
      ],
    }],
  });
  assert.equal((await offSite.run('https://portal.example.test', 'alice@example.com', 'username', 'alice@example.com')).state, 'challenge');
  assert.equal(offSite.allInputs[0].value, '');

  // 7. Password-only step bound to different account: returns wrong_account
  const wrongAcct = makeDom({
    url: 'https://portal.example.test/login',
    forms: [{
      action: '/login',
      method: 'POST',
      innerText: 'Signing in as bob@example.com',
      inputs: [{ type: 'password', name: 'password', autocomplete: 'current-password' }],
    }],
  });
  assert.equal((await wrongAcct.run('https://portal.example.test', 'alice@example.com', 'password', 'secret')).state, 'wrong_account');
  assert.equal(wrongAcct.allInputs[0].value, '');

  // 8. External TEHARNESS_TEVAULT_BIN on a challenge page preserves reason='challenge' (never misreports login_required)
  const extVaultDom = makeDom({
    url: 'https://portal.example.test/login',
    text: 'Complete the captcha below',
    forms: [{
      action: '/login',
      method: 'POST',
      inputs: [
        { type: 'email', name: 'email', autocomplete: 'username' },
        { type: 'password', name: 'password', autocomplete: 'current-password' },
      ],
    }],
  });
  const extRes = await runSignInFlow(t, {
    site: 'portal.example.test',
    url: 'https://portal.example.test/login',
    account: 'alice@example.com',
    password: 'synthetic-password',
    dom: extVaultDom,
    externalVaultBin: '/nonexistent/tevault-external',
  });
  assert.equal(extRes.res.state, 'needs_person');
  assert.equal(extRes.res.reason, 'challenge');
  assert.equal(extVaultDom.allInputs[0].value, '');

  // 9. observeOnly: true never fills
  const obsDom = makeDom({
    url: 'https://portal.example.test/login',
    forms: [{
      action: '/login',
      method: 'POST',
      inputs: [
        { type: 'email', id: 'email', name: 'email', autocomplete: 'username' },
        { type: 'password', id: 'password', name: 'password', autocomplete: 'current-password' },
      ],
    }],
  });
  await runSignInFlow(t, {
    site: 'portal.example.test',
    url: 'https://portal.example.test/login',
    account: 'alice@example.com',
    password: 'synthetic-password',
    dom: obsDom,
    observeOnly: true,
  });
  assert.equal(obsDom.allInputs[0].value, '');
  assert.equal(obsDom.allInputs[1].value, '');
});

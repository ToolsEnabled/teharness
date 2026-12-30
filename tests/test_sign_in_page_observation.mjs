import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Exercise the actual function sent to the isolated Chromium world.
const source = readFileSync(new URL('../tui/computer/sign-in-card.mjs', import.meta.url), 'utf8');
const interaction = source.match(/(async function interact\([\s\S]*?\n\})\nlet holder/)[1];
const origin = 'https://portal.example.test';

function observe({
  url = origin + '/login',
  secure = true,
  top = true,
  text = '',
  title = '',
  action = 'observe',
  inputs = [],
  iframes = [],
  buttons = [],
  scripts = [],
} = {}) {
  const window = { isSecureContext: secure };
  window.top = top ? window : {};
  const visibleMock = (el) => ({
    hidden: false,
    disabled: false,
    readOnly: false,
    children: [],
    getClientRects: () => [{ width: 200, height: 80 }],
    getBoundingClientRect: () => ({ width: 200, height: 80 }),
    getAttribute: (k) => el.attrs?.[k] ?? null,
    closest: () => null,
    matches: () => false,
    click: () => {},
    ...el,
  });
  const docInputs = inputs.map(visibleMock);
  const docIframes = iframes.map(visibleMock);
  const docButtons = buttons.map(visibleMock);
  const document = {
    readyState: 'complete',
    body: { innerText: text },
    title,
    forms: [],
    querySelectorAll: (sel) => {
      if (sel === 'input') return docInputs;
      if (sel.includes('iframe[src*=')) return docIframes;
      if (sel.includes('button,a,[role="button"]')) return docButtons;
      return [];
    },
    querySelector: (sel) => {
      if (sel.includes('cdn-cgi/challenge-platform') && scripts.some((s) => s.includes('cdn-cgi/challenge-platform'))) {
        return {};
      }
      return null;
    },
  };
  const getComputedStyle = () => ({ visibility: 'visible', display: 'block' });
  return vm.runInNewContext(
    '(' + interaction + ')(origin, "fixture", action, "")',
    { URL, origin, action, window, document, getComputedStyle, location: new URL(url) },
  );
}

test('S2: an empty login route or an inaccessible document cannot fabricate a human challenge', async () => {
  assert.equal((await observe()).state, 'unverified');
  assert.equal((await observe({ secure: false })).state, 'unavailable');
  assert.equal((await observe({ top: false })).state, 'unavailable');
});

test('S2: bare redirects and trigger_passkey require observed evidence before reporting challenge', async () => {
  const url = 'https://identity.example.test/login';
  for (const action of ['observe', 'enter', 'username', 'password', 'submit', 'trigger_passkey']) {
    assert.equal((await observe({ url, action })).state, 'unverified', action);
  }
  // Off-site passkey screen still reports passkey cleanly
  const offSitePasskey = await observe({
    url,
    buttons: [{ innerText: 'Sign in with a passkey' }],
  });
  assert.equal(offSitePasskey.state, 'passkey');
  assert.equal(offSitePasskey.hasTrigger, true);

  // Genuine observed verification challenges still report challenge on both same-site and redirected origins
  for (const page of [url, origin + '/login']) {
    assert.equal((await observe({ url: page, text: 'Enter your verification code' })).state, 'challenge');
    assert.equal((await observe({ url: page, text: 'Please verify you are human to continue.' })).state, 'challenge');
    assert.equal((await observe({ url: page, inputs: [{ type: 'text', autocomplete: 'one-time-code' }] })).state, 'challenge');
    assert.equal((await observe({ url: page, iframes: [{ src: 'https://challenges.cloudflare.com/turnstile' }] })).state, 'challenge');
    assert.equal((await observe({
      url: page,
      title: 'Just a moment...',
      scripts: ['/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1'],
    })).state, 'challenge');
  }
});

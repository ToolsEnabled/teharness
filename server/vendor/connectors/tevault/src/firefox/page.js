// What the vault looks for on a page. Facts are enums/booleans used inside the
// vault; page text never leaves this module.
import { evaluate } from './launch.js';

// Challenge text (pageTitle, promptExcerpt) is cut to its 120 and 160
// characters by the vault, after redaction (vault.js, challengeExcerpt). The
// page is asked for this many characters more, so that a saved value starting
// inside the answer is seen whole there: 2048 is more than the longest saved
// card field in either form (cards.js: 200 characters, 1800 percent-encoded).
// The extra text stays in the vault process. No vault value, and nothing
// derived from one, is passed to the page.
export const CHALLENGE_TEXT_LOOKAHEAD = 2048;

export function detectVisibleBlockingCaptchaDom() {
  const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 1280;
  const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 800;
  const isAncestryVisible = el => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hidden === true || cur.getAttribute('aria-hidden') === 'true') return false;
      const s = getComputedStyle(cur);
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' || Number(s.opacity) <= 0.1) return false;
      cur = cur.parentElement;
    }
    const selfStyle = getComputedStyle(el);
    if (selfStyle.pointerEvents === 'none') return false;
    return true;
  };
  const inViewportWithSize = (el, minW, minH) => {
    if (!el || !isAncestryVisible(el)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < minW || r.height < minH) return false;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) return false;
    return true;
  };
  const isPassiveOrInvisible = el => {
    if (!el) return true;
    if (el.closest && el.closest('.grecaptcha-badge, [data-size="invisible"], [data-appearance="execute"]')) return true;
    const dSize = String(el.getAttribute('data-size') || '').toLowerCase();
    const dApp = String(el.getAttribute('data-appearance') || '').toLowerCase();
    if (dSize === 'invisible' || dApp === 'execute') return true;
    if (el.tagName === 'IFRAME') {
      const src = String(el.getAttribute('src') || '');
      if (/[?#&]size=invisible\b|#frame=(?:checkbox-)?invisible\b|HumanSecurity|iovation|GoogleTagManager|m-outer-/i.test(src)) return true;
      if (/recaptcha\/(?:api2|enterprise)\/anchor/i.test(src)) {
        const r = el.getBoundingClientRect();
        if (r.width <= 270 && r.height <= 70) return true;
      }
    }
    return false;
  };
  const iframeSel = [
    'iframe[src*="recaptcha/api2/anchor"]',
    'iframe[src*="recaptcha/enterprise/anchor"]',
    'iframe[src*="recaptcha/api2/bframe"]',
    'iframe[src*="recaptcha/enterprise/bframe"]',
    'iframe[src*="hcaptcha.com"][src*="frame=checkbox"]',
    'iframe[src*="hcaptcha.com"][src*="frame=challenge"]',
    'iframe[src*="challenges.cloudflare.com"]',
    'iframe[src*="arkoselabs.com"]',
    'iframe[src*="funcaptcha.com"]',
    'iframe[src*="captcha-delivery.com"]'
  ].join(', ');
  for (const ifr of document.querySelectorAll(iframeSel)) {
    if (!isPassiveOrInvisible(ifr) && inViewportWithSize(ifr, 140, 50)) return true;
  }
  for (const box of document.querySelectorAll('.g-recaptcha, .h-captcha, .cf-turnstile, #captcha, .captcha')) {
    if (box.tagName === 'BUTTON' || box.tagName === 'INPUT' || box.tagName === 'SCRIPT') continue;
    if (isPassiveOrInvisible(box)) continue;
    const childIfr = box.querySelector('iframe');
    if (childIfr) {
      if (!isPassiveOrInvisible(childIfr) && inViewportWithSize(childIfr, 140, 50)) return true;
      continue;
    }
    const boxText = String(box.innerText || '').replace(/\s+/g, ' ').trim();
    const hasInteractiveChild = Boolean(box.querySelector('canvas, img, input:not([type="hidden"]), button, [role="checkbox"]'));
    const hasExplicitPrompt = /\b(prove you are human|verify you are human|i['\u2019]?m not a robot|complete the captcha|solve the captcha|security check)\b/i.test(boxText)
      && !/protected by (?:re|h)?captcha/i.test(boxText);
    if ((hasInteractiveChild && inViewportWithSize(box, 120, 45)) || (hasExplicitPrompt && inViewportWithSize(box, 80, 16))) {
      return true;
    }
  }
  const rawText = (document.body ? document.body.innerText : '').slice(0, 20000);
  const stripped = rawText.replace(/(?:this\s+site\s+is\s+)?protected\s+by\s+(?:re|h)?captcha[^\n.]{0,200}(?:\.\s*(?:the\s+google\s+)?privacy\s+policy[^\n.]{0,160})?/gi, ' ');
  const hasVisiblePw = [...document.querySelectorAll('input[type="password"]')].some(i => inViewportWithSize(i, 20, 12));
  if (/\b(complete the (?:security )?captcha|solve the captcha|press and hold to confirm you are)\b/i.test(stripped)) {
    return true;
  }
  if (!hasVisiblePw && /\b(prove you are human|verify you are human|verify that you are (?:a )?human|i['\u2019]?m not a robot|checking if the site connection is secure)\b/i.test(stripped)) {
    return true;
  }
  return false;
}


export const FACTS_SCRIPT = `(marker, markerCheckJson = '') => {
  const vis = el => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const label = i => [i.name, i.id, i.autocomplete, i.type, i.getAttribute('aria-label') || '', i.placeholder || ''].join(' ');
  const isSearch = i => i.type === 'search'
    || i.getAttribute('role') === 'searchbox'
    || i.inputMode === 'search'
    || i.enterKeyHint === 'search'
    || !!(i.closest && i.closest('[role="search"], search'))
    || (/\\bsearch\\b/i.test(label(i)) && !/^(username|email)$/i.test(i.autocomplete || ''));
  const pw = inputs.filter(i => i.type === 'password');
  const textish = inputs.filter(i => ['text', 'email', 'tel'].includes(i.type) && !isSearch(i));
  const otp = inputs.find(i => i.autocomplete === 'one-time-code' || /otp|totp|2fa|mfa|one.?time|verification.?code|auth.?code|security.?code/i.test(label(i)));
  const user = textish.find(i => i !== otp && /user|email|login|account|identifier/i.test(label(i))) || (pw.length ? textish.find(i => i !== otp) : null);
  const text = (document.body ? document.body.innerText : '').slice(0, 20000);
  const captcha = (${detectVisibleBlockingCaptchaDom.toString()})();
  const push = /approve (the |this )?(sign.?in|login|request)|push notification|duo push|send a push|verified duo push|open duo mobile|check your (iphone|ipad|phone|device|android)|open the (gmail|google|youtube) app|google sent a notification|tap (yes|approve)|number matching|get a sign.?in request|send a sign.?in request|send a request to your device to sign in|approve a request on (?:my|your) microsoft authenticator/i.test(text);
  const activeKeyChallenge = /(?:touch|insert|tap|present|connect) your (?:security key|hardware key|passkey|yubikey)|waiting for security key/i.test(text);
  const ctrlVis = el => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const ctrlText = el => [el.innerText || el.textContent || '', el.value || '', el.getAttribute('aria-label') || '', el.title || ''].join(' ').replace(/\\s+/g, ' ').trim();
  const controls = [...document.querySelectorAll('a[href], button, [role="button"], [role="link"], [role="option"], [role="listitem"], [data-challengetype], input[type="button"], input[type="submit"]')].filter(ctrlVis);
  const isAuthRoute = /(log|sign)[-_]?(in|on)|[/]auth|[/]sso|[/]oauth|[/]u[/]login|[/]session|[/]challenge|[/]verify|[/]mfa|[/]2fa|[/]passkey|[/]webauthn/i.test(location.pathname + location.search);
  const hasSignOut = controls.some(el => /\\b(sign\\s*out|log\\s*out|logout)\\b/i.test(ctrlText(el)) || /[/](log[-_]?out|sign[-_]?out)\\b/i.test(el.getAttribute('href') || ''));
  const hasSignInEntry = !pw.length && !user && !otp && !activeKeyChallenge && !hasSignOut && controls.some(el => {
    const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    const href = el.getAttribute('href') || '';
    if (/^(log\\s*in|sign\\s*in|member\\s*log\\s*in|client\\s*log\\s*in|account\\s*log\\s*in|portal\\s*log\\s*in)$/i.test(t)) return true;
    return /[/](log[-_]?in|sign[-_]?in|auth[/]login|sso[/]login)([/]|$|[?]|#)/i.test(href) && !/sign\\s*up|register|create|out/i.test(t);
  });
  const hasAltMethodToggle = controls.some(el => {
    const t = ctrlText(el);
    return /other ways to sign in|try another way|sign in another way|more ways to (?:sign in|verify)|use a different (?:method|option|verification)|i can'?t use my .* right now|show more verification|switch sign.?in method/i.test(t)
      && !/sign\\s*up|create\\s*account|cancel|back/i.test(t);
  });
  const hasPasswordOption = controls.some(el => {
    const t = ctrlText(el);
    return /(?:use|enter|sign\\s*in\\s*with)\\s*(?:my|your|a)?\\s*password|^password$/i.test(t)
      && !/forgot|reset|change|create|new\\s*password|show\\s*password|hide\\s*password/i.test(t);
  });
  const hasTotpOption = controls.some(el => {
    const t = ctrlText(el);
    return /use a verification code|enter (?:a )?(?:verification|security|one.?time) code|authenticator app code|code from (?:my|your) authenticator|google authenticator|totp|one.?time code/i.test(t)
      && !/push|approve a request|sign.?in request|resend|didn'?t get/i.test(t);
  });
  const hasPasskeyOption = controls.some(el => {
    const t = ctrlText(el);
    return /face,?\\s*fingerprint,?\\s*pin,?\\s*(?:or\\s*)?security\\s*key|sign\\s*in\\s*with\\s*(?:a\\s*)?passkey|use\\s*(?:a\\s*)?passkey|use\\s*(?:your\\s*)?(?:security\\s*key|hardware\\s*key|yubikey|windows\\s*hello)|passkey\\s*or\\s*security\\s*key|security\\s*key/i.test(t)
      && !/learn\\s*more|read\\s*more|blog|pricing|sign\\s*up|create\\s*account|open\\s*account|without\\s*(?:a\\s*)?(?:passkey|security\\s*key)|cancel|back/i.test(t);
  });
  const hardDenyLegal = /docusign|adobe\\s*sign|hellosign|dropbox\\s*sign|electronic\\s*signature|e-?sign(?:ature)?|type your full name to sign|draw your signature|legally binding|binding arbitration|power of attorney|under penalty of perjury|declaration and power|patent application/i.test(text);
  const hardDenySpend = /credit\\s*card|debit\\s*card|card\\s*number|\\bcvv\\b|\\bcvc\\b|billing\\s*address|order\\s*total|total\\s*due|place (?:your )?order|pay\\s*now|complete\\s*purchase|authorize\\s*payment|confirm\\s*purchase|buy\\s*now|subscription\\s*fee|\\$\\s*\\d+(?:\\.\\d{2})?\\s*(?:\\/mo|per\\s*month|total|due)/i.test(text);
  const hardDenyDestructive = /delete (?:your )?account|permanently\\s*delete|close\\s*(?:your )?account|revoke\\s*all|terminate\\s*(?:your )?account|cannot\\s*be\\s*undone|transfer\\s*ownership|wire\\s*transfer|withdraw\\s*funds/i.test(text);
  const consentBlockedReason = hardDenyLegal ? 'legal_signature' : (hardDenySpend ? 'payment_or_spend' : (hardDenyDestructive ? 'destructive_action' : null));
  const noAuthInput = !pw.length && !user && !otp && !captcha && !activeKeyChallenge;
  const hasStaySignedInPrompt = noAuthInput && !consentBlockedReason
    && /stay signed in\\??|keep me signed in|reduce the number of times you are asked to sign in|remember this (?:browser|device)|trust this (?:browser|device)|is this your device\\??|remember it for future logins/i.test(text)
    && controls.some(el => /^(?:yes|yes,?\\s*this is my device|stay signed in|continue|accept|keep me signed in|trust|trust this browser|remember this device)$/i.test(ctrlText(el)) || el.id === 'idSIButton9' || el.id === 'trust-browser-button');
  const isConsentRoute = /[/](?:oauth2?|authorize|consent|agreements?(?:[/]new)?|permissions?|approve|grant)([/]|$|[?])/i.test(location.pathname + location.search);
  const hasOAuthConsentText = /(?:wants to access|requesting permission|share (?:your )?(?:information|account|identity)|authorize (?:access|application|this app)|allow .* to (?:access|sign in|verify|receive)|grant access|permissions requested|connect your .* account)/i.test(text);
  const hasOAuthAllowBtn = controls.some(el => /^(?:allow|accept|authorize(?:\\s+\\S+)?|continue|grant\\s*access|i\\s*agree|yes,?\\s*allow|agree\\s*(?:&|and)\\s*continue)$/i.test(ctrlText(el)));
  const hasOAuthConsentPrompt = noAuthInput && !hasStaySignedInPrompt && !consentBlockedReason
    && (hasOAuthConsentText || (isConsentRoute && hasOAuthAllowBtn))
    && hasOAuthAllowBtn;
  const shownEmails = [...new Set((text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g) || []).map(s => s.toLowerCase()))];
  const hasAccountConfirmPrompt = noAuthInput && !hasStaySignedInPrompt && !hasOAuthConsentPrompt && !consentBlockedReason
    && (/verify it[’']?s you|confirm it[’']?s you|sign in again to continue/i.test(text) || /[/]confirmidentifier/i.test(location.pathname))
    && shownEmails.length === 1
    && controls.filter(el => /^(?:next|continue)$/i.test(ctrlText(el))).length === 1;
  const hasAccountChooserPrompt = noAuthInput && !hasStaySignedInPrompt && !hasOAuthConsentPrompt && !consentBlockedReason
    && (/choose an account|pick an account|select an account|continue as\\b/i.test(text) || /[/]accountchooser/i.test(location.pathname))
    && controls.some(el => /@|continue\\s+as\\b/i.test(ctrlText(el))) || hasAccountConfirmPrompt;
  const hasRoutineInterstitialPrompt = noAuthInput && !hasStaySignedInPrompt && !hasOAuthConsentPrompt && !hasAccountChooserPrompt && !consentBlockedReason
    && /(?:protect your account|add (?:a )?recovery|confirm your recovery|sign in faster with passkeys|set up (?:a )?passkey|update your security info|verify your recovery)/i.test(text)
    && controls.some(el => /^(?:not now|skip|skip for now|ask me later|maybe later|remind me later|no thanks|done|confirm|continue)$/i.test(ctrlText(el)));
  const consentCategory = hasStaySignedInPrompt ? 'stay_signed_in'
    : (hasOAuthConsentPrompt ? 'oauth_consent'
      : (hasAccountChooserPrompt ? 'account_chooser'
        : (hasRoutineInterstitialPrompt ? 'routine_interstitial' : null)));
  const optionNodes = [...controls, ...[...document.querySelectorAll('[role="radio"], [role="option"], [role="listitem"], label, li')].filter(ctrlVis).slice(0, 40)];
  const recSet = new Set();
  if (hasPasskeyOption) recSet.add('passkey');
  if (hasPasswordOption) recSet.add('password');
  if (hasTotpOption) recSet.add('totp');
  for (const el of optionNodes) {
    const t = ctrlText(el);
    if (!t || t.length > 240) continue;
    if (/face,?\\s*fingerprint,?\\s*pin|passkey|security\\s*key|yubikey|webauthn/i.test(t) && !/learn\\s*more|sign\\s*up|create\\s*account/i.test(t)) recSet.add('passkey');
    if (/(?:use|enter|sign\\s*in\\s*with)\\s*(?:my|your|a)?\\s*password|^password$/i.test(t) && !/forgot|reset|change/i.test(t)) recSet.add('password');
    if (/use a verification code|authenticator app code|code from (?:my|your) authenticator|one.?time code|\\btotp\\b/i.test(t) && !/push|approve a request/i.test(t)) recSet.add('totp');
    if (/\\btext\\b.*(?:code|\\*+|\\d{2})|\\bsms\\b|text message|send a code to.*phone|call\\s*\\+?\\*+|verify.*phone/i.test(t)) recSet.add('sms');
    if (/\\bemail\\b.*(?:code|@|\\*+)|send (?:a )?code to.*@|e-?mail\\s+[^\\s]+@|verify (?:by|via|with) email/i.test(t)) recSet.add('email');
    if (/approve (?:a |the )?request|sign.?in request|push notification|microsoft authenticator|duo push/i.test(t)) recSet.add('push');
  }
  const recoveryOptions = ['passkey', 'password', 'totp', 'sms', 'email', 'push'].filter(k => recSet.has(k));
  const hasPasskeyAction = !!document.querySelector('#passkey-again, [data-retry]') || hasPasskeyOption || controls.some(el => {
    const t = ctrlText(el);
    return /passkey|security\\s*key|yubikey|webauthn|use\\s*key/i.test(t)
      && !/learn\\s*more|read\\s*more|blog|pricing|sign\\s*up|create\\s*account|open\\s*account/i.test(t);
  });
  const passkeyMention = /passkey|security key|yubikey|webauthn|use your (fingerprint|face)|windows hello|touch id/i.test(text);
  const passkey = activeKeyChallenge || (!pw.length && !user && passkeyMention && (isAuthRoute || hasPasskeyAction || !hasSignInEntry));
  const pageTitle = (document.title || '').replace(/\\s+/g, ' ').trim().slice(0, ${120 + CHALLENGE_TEXT_LOOKAHEAD});
  const promptNode = [...document.querySelectorAll('[role="dialog"], main, form, h1, h2, [role="heading"]')].find(ctrlVis);
  const promptExcerpt = ((promptNode ? (promptNode.innerText || '') : text) || '').replace(/\\s+/g, ' ').trim().slice(0, ${160 + CHALLENGE_TEXT_LOOKAHEAD});
  let pushNumber = null;
  if (push) {
    const numEl = document.querySelector('[data-VerifyChallenge-challengeNumber], [data-challenge-number], samp');
    const cand = numEl ? (numEl.innerText || numEl.textContent || '').trim() : '';
    if (/^\\d{1,3}$/.test(cand)) pushNumber = cand;
    else {
      const m = /(?:tap|select|match(?:ing)?(?: number)?|number)[:\\s]+(\\d{1,3})\\b/i.exec(text);
      if (m) pushNumber = m[1];
    }
  }
  const pushApp = push && /open the gmail app/i.test(text) ? 'gmail' : push && /open the google app/i.test(text) ? 'google' : null;
  let markerFound = null;
  let markerMismatch = false;
  if (marker) {
    try { markerFound = !!document.querySelector(marker); } catch { markerFound = null; }
    if (markerFound === false && markerCheckJson) {
      try {
        const mc = JSON.parse(markerCheckJson);
        if (mc && mc.baseSelector && mc.attr && mc.expected) {
          const norm = s => String(s).normalize('NFKC').trim().toLowerCase();
          const exp = norm(mc.expected);
          const others = new Set(Array.isArray(mc.otherValues) ? mc.otherValues.map(norm) : []);
          const emailRe = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$/;
          for (const el of document.querySelectorAll(mc.baseSelector)) {
            const actual = norm(el.getAttribute(mc.attr) || '');
            if (!actual || actual === exp) continue;
            if (others.has(actual) || (mc.expectEmail && emailRe.test(actual))) {
              markerMismatch = true;
              break;
            }
          }
        }
      } catch { /* ignore malformed check */ }
    }
  }
  return { url: location.href, path: location.pathname, ready: document.readyState, hasPassword: pw.length > 0, hasUser: !!user,
    otp: !!otp, captcha, push, pushNumber, pushApp, passkey, activeKeyChallenge: !!activeKeyChallenge, isAuthRoute, hasSignInEntry, hasSignOut,
    hasAltMethodToggle, hasPasswordOption, hasTotpOption, hasPasskeyOption, hasStaySignedInPrompt, consentCategory, consentBlockedReason, recoveryOptions,
    pageTitle, promptExcerpt, markerFound, markerMismatch, mark: window.__teaaVaultMark || '' };
}`;

export const CLICK_PASSKEY_SCRIPT = `() => {
  const vis = el => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const direct = document.querySelector('#passkey-again, [data-retry]');
  if (vis(direct)) {
    window.__teaaVaultMark = 'pre-submit';
    direct.click();
    return 'clicked';
  }
  const candidates = [...document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a[role="button"]')].filter(vis);
  const labelOf = el => [el.innerText || el.textContent || '', el.value || '', el.getAttribute('aria-label') || '', el.title || '', el.id || ''].join(' ').trim();
  let btn = candidates.find(el => {
    const t = labelOf(el);
    return /face,?\\s*fingerprint,?\\s*pin,?\\s*(?:or\\s*)?security\\s*key|passkey|security\\s*key|hardware\\s*key|yubikey|webauthn|windows\\s*hello|ask again|use key/i.test(t)
      && !/different account|another account|cancel|back|skip|without|remove|delete|create account|sign up/i.test(t);
  });
  if (!btn && (/passkey|security key/i.test(document.body?.innerText || '') || location.pathname.includes('/challenge/pk') || location.pathname.includes('/challenge/sk'))) {
    btn = candidates.find(el => {
      const t = labelOf(el).trim();
      return /^(?:continue|try again|next|verify|use security key)$/i.test(t);
    });
  }
  if (!btn) return 'no-button';
  window.__teaaVaultMark = 'pre-submit';
  btn.click();
  return 'clicked';
}`;

export const CLICK_SIGN_IN_ENTRY_SCRIPT = `() => {
  const vis = el => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const controls = [...document.querySelectorAll('a[href], button, [role="button"], input[type="button"]')].filter(vis);
  const match = controls.find(el => {
    const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    return /^(log\\s*in|sign\\s*in|member\\s*log\\s*in|client\\s*log\\s*in|account\\s*log\\s*in|portal\\s*log\\s*in)$/i.test(t);
  }) || controls.find(el => {
    const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    const href = el.getAttribute('href') || '';
    return /[/](log[-_]?in|sign[-_]?in|auth[/]login|sso[/]login)([/]|$|[?]|#)/i.test(href) && !/sign\\s*up|register|create|out/i.test(t);
  });
  if (!match) return 'no-entry';
  window.__teaaVaultMark = 'pre-submit';
  const href = match.tagName === 'A' ? match.href : '';
  if (href && /^https?:/i.test(href) && match.target === '_blank') {
    location.assign(href);
    return 'navigated';
  }
  match.click();
  return 'clicked';
}`;

export const CLICK_ALT_AUTH_SCRIPT = `(mode = 'password') => {
  const vis = el => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const labelOf = el => [el.innerText || el.textContent || '', el.value || '', el.getAttribute('aria-label') || '', el.title || '', el.id || ''].join(' ').replace(/\\s+/g, ' ').trim();
  const controls = [...document.querySelectorAll('a[href], button, [role="button"], [role="link"], [role="option"], [role="radio"], [role="listitem"], [data-challengetype], input[type="button"], input[type="submit"]')].filter(vis);
  const findDirect = () => {
    if (mode === 'passkey') {
      return controls.find(el => {
        const t = labelOf(el);
        return /face,?\\s*fingerprint,?\\s*pin,?\\s*(?:or\\s*)?security\\s*key|sign\\s*in\\s*with\\s*(?:a\\s*)?passkey|use\\s*(?:a\\s*)?passkey|use\\s*(?:your\\s*)?(?:security\\s*key|hardware\\s*key|yubikey|windows\\s*hello)|passkey\\s*or\\s*security\\s*key|security\\s*key/i.test(t)
          && !/learn\\s*more|read\\s*more|blog|pricing|sign\\s*up|create\\s*account|without|cancel|back/i.test(t);
      });
    }
    if (mode === 'password') {
      return controls.find(el => {
        const t = labelOf(el);
        return /(?:use|enter|sign\\s*in\\s*with)\\s*(?:my|your|a)?\\s*password|^password$/i.test(t)
          && !/forgot|reset|change|create|new\\s*password|show\\s*password|hide\\s*password/i.test(t);
      });
    }
    if (mode === 'totp') {
      return controls.find(el => {
        const t = labelOf(el);
        return /use a verification code|enter (?:a )?(?:verification|security|one.?time) code|authenticator app code|code from (?:my|your) authenticator|google authenticator|totp|one.?time code/i.test(t)
          && !/push|approve a request|sign.?in request|resend|didn'?t get/i.test(t);
      });
    }
    return null;
  };
  const findToggle = () => controls.find(el => {
    const t = labelOf(el);
    return /other ways to sign in|try another way|sign in another way|more ways to (?:sign in|verify)|use a different (?:method|option|verification)|i can'?t use my .* right now|show more verification|switch sign.?in method/i.test(t)
      && !/sign\\s*up|create\\s*account|cancel|back/i.test(t);
  });
  if (mode !== 'other_ways') {
    const direct = findDirect();
    if (direct) {
      window.__teaaVaultMark = 'pre-submit';
      direct.click();
      if (direct.closest) {
        const tile = direct.closest('[data-challengetype], [role="link"], [role="listitem"], [role="button"], button, a');
        if (tile && tile !== direct) tile.click();
      }
      return 'clicked';
    }
  }
  const toggle = findToggle();
  if (toggle) {
    window.__teaaVaultMark = 'pre-submit';
    toggle.click();
    return 'clicked-toggle';
  }
  return 'no-option';
}`;

export const CLICK_STAY_SIGNED_IN_SCRIPT = `() => {
  const vis = el => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const labelOf = el => [el.innerText || el.textContent || '', el.value || '', el.getAttribute('aria-label') || ''].join(' ').replace(/\\s+/g, ' ').trim();
  const controls = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')].filter(vis);
  const direct = controls.find(el => /^(?:yes|yes,?\\s*this is my device|stay signed in|continue|accept|keep me signed in)$/i.test(labelOf(el)))
    || controls.find(el => (el.id === 'idSIButton9' || el.id === 'trust-browser-button' || el.getAttribute('data-testid') === 'primaryButton') && !/^(?:no|cancel|back)$/i.test(labelOf(el)));
  if (!direct) return 'no-button';
  window.__teaaVaultMark = 'pre-submit';
  direct.click();
  return 'clicked';
}`;

export const CLICK_CONSENT_SCRIPT = `(category = 'stay_signed_in', expectedAccount = '') => {
  const vis = el => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const labelOf = el => [el.innerText || el.textContent || '', el.value || '', el.getAttribute('aria-label') || '', el.title || ''].join(' ').replace(/\\s+/g, ' ').trim();
  const text = (document.body ? document.body.innerText : '').slice(0, 20000);
  if (/docusign|adobe\\s*sign|hellosign|dropbox\\s*sign|electronic\\s*signature|e-?sign(?:ature)?|type your full name to sign|draw your signature|legally binding|binding arbitration|power of attorney|under penalty of perjury|declaration and power|patent application/i.test(text)) {
    return 'blocked:legal_signature';
  }
  if (/credit\\s*card|debit\\s*card|card\\s*number|\\bcvv\\b|\\bcvc\\b|billing\\s*address|order\\s*total|total\\s*due|place (?:your )?order|pay\\s*now|complete\\s*purchase|authorize\\s*payment|confirm\\s*purchase|buy\\s*now|subscription\\s*fee|\\$\\s*\\d+(?:\\.\\d{2})?\\s*(?:\\/mo|per\\s*month|total|due)/i.test(text)) {
    return 'blocked:payment_or_spend';
  }
  if (/delete (?:your )?account|permanently\\s*delete|close\\s*(?:your )?account|revoke\\s*all|terminate\\s*(?:your )?account|cannot\\s*be\\s*undone|transfer\\s*ownership|wire\\s*transfer|withdraw\\s*funds/i.test(text)) {
    return 'blocked:destructive_action';
  }
  const controls = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"], a[href], [role="listitem"], [data-identifier]')].filter(vis);
  let target = null;
  if (category === 'stay_signed_in') {
    target = controls.find(el => /^(?:yes|yes,?\\s*this is my device|stay signed in|continue|accept|keep me signed in|trust|trust this browser|remember this device)$/i.test(labelOf(el)))
      || controls.find(el => (el.id === 'idSIButton9' || el.id === 'trust-browser-button' || el.getAttribute('data-testid') === 'primaryButton') && !/^(?:no|cancel|back)$/i.test(labelOf(el)));
  } else if (category === 'oauth_consent') {
    target = controls.find(el => /^(?:allow|accept|authorize(?:\\s+\\S+)?|grant\\s*access|yes,?\\s*allow|agree\\s*(?:&|and)\\s*continue|continue)$/i.test(labelOf(el))
      && !/deny|cancel|decline|reject|back|revoke|delete/i.test(labelOf(el)));
  } else if (category === 'account_chooser') {
    const want = String(expectedAccount || '').trim().toLowerCase();
    if (!want) return 'no-account';
    target = controls.find(el => {
      const idAttr = String(el.getAttribute('data-identifier') || el.getAttribute('data-email') || '').trim().toLowerCase();
      if (idAttr && idAttr === want) return true;
      return labelOf(el).toLowerCase().includes(want) && !/use another account|add account|remove|sign out/i.test(labelOf(el));
    });
    if (!target) {
      // Identity re-confirmation ("Verify it's you" + Next): press Next only when the page shows exactly the expected account.
      const shown = [...new Set((text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g) || []).map(s => s.toLowerCase()))];
      const nexts = controls.filter(el => /^(?:next|continue)$/i.test(labelOf(el)));
      const confirmScreen = /verify it[’']?s you|confirm it[’']?s you|sign in again to continue/i.test(text) || /[/]confirmidentifier/i.test(location.pathname);
      if (confirmScreen && shown.length === 1 && shown[0] !== want) return 'account-mismatch';
      if (confirmScreen && shown.length === 1 && shown[0] === want && nexts.length === 1) target = nexts[0];
    }
  } else if (category === 'routine_interstitial') {
    target = controls.find(el => /^(?:not now|skip|skip for now|ask me later|maybe later|remind me later|no thanks|done|confirm|continue)$/i.test(labelOf(el))
      && !/delete|remove|cancel\\s*account|pay|purchase/i.test(labelOf(el)));
  }
  if (!target) return 'no-button';
  window.__teaaVaultMark = 'pre-submit';
  target.click();
  return 'clicked';
}`;

export async function pageFacts(h, marker = '', markerCheck = null) {
  const checkArg = markerCheck ? JSON.stringify(markerCheck) : '';
  for (let i = 0; i < 20; i++) {
    try { return await evaluate(h, FACTS_SCRIPT, [marker || '', checkArg]); }
    catch { await new Promise(r => setTimeout(r, 250)); } // mid-navigation
  }
  return null;
}

// signed_in | other_account | login_form | identify_form | otp | captcha | push | passkey | unknown
export function classify(f, { marker } = {}) {
  if (!f) return { state: 'unknown', basis: 'page could not be read' };
  if (f.captcha) return { state: 'captcha' };
  if (f.otp) return { state: 'otp' };
  if (f.push) return { state: 'push' };
  if (f.passkey) return { state: 'passkey' };
  if (f.hasPassword) return { state: 'login_form' };
  if (f.hasStaySignedInPrompt) return { state: 'stay_signed_in', basis: 'post-auth stay-signed-in confirmation prompt' };
  if (f.consentCategory && f.consentCategory !== 'stay_signed_in') return { state: 'consent', category: f.consentCategory, basis: `post-auth ${f.consentCategory} confirmation screen` };
  if (marker && f.markerFound) return { state: 'signed_in', basis: 'marker' };
  /*MARKER-ACCOUNT-GUARD*/
  if (marker && f.markerMismatch) return { state: 'other_account', basis: 'marker_mismatch' };
  if (f.hasUser) return { state: 'identify_form' };
  if (/^about:|^moz-extension:/.test(f.url)) return { state: 'unknown', basis: 'no page loaded' };
  if (marker) return { state: 'unknown', basis: 'signed-in marker absent and no sign-in form' };
  if ((f.hasPasskeyOption || f.hasPasswordOption || f.hasTotpOption || f.hasAltMethodToggle) && !f.hasSignOut) return { state: 'unknown', basis: 'auth method selection screen' };
  if (/(log|sign)[-_]?(in|on)|\/auth|\/sso|\/oauth|\/challenge|\/verify|\/mfa|\/2fa|\/session|\/accountchooser|\/account\/about/i.test(f.path)) return { state: 'unknown', basis: 'sign-in address without a recognised form' };
  if (f.hasSignInEntry && !f.hasSignOut && !f.isAuthRoute) return { state: 'landing_page', basis: 'public page with sign-in entry link' };
  return { state: 'signed_in', basis: 'heuristic: no sign-in form at the check address' };
}

export const FILL_SCRIPT = `async (kind, value, submit) => {
  const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const label = i => [i.name, i.id, i.autocomplete, i.type, i.getAttribute('aria-label') || '', i.placeholder || ''].join(' ');
  const isSearch = i => i.type === 'search'
    || i.getAttribute('role') === 'searchbox'
    || i.inputMode === 'search'
    || i.enterKeyHint === 'search'
    || !!(i.closest && i.closest('[role="search"], search'))
    || (/\\bsearch\\b/i.test(label(i)) && !/^(username|email)$/i.test(i.autocomplete || ''));
  const otp = inputs.find(i => i.autocomplete === 'one-time-code' || /otp|totp|2fa|mfa|one.?time|verification.?code|auth.?code|security.?code/i.test(label(i)));
  const pw = inputs.find(i => i.type === 'password');
  const textish = inputs.filter(i => ['text', 'email', 'tel'].includes(i.type) && i !== otp && !isSearch(i));
  const user = textish.find(i => /user|email|login|account|identifier/i.test(label(i))) || (pw ? textish[0] : null);
  const el = kind === 'password' ? pw : kind === 'otp' ? otp : user;
  if (!el || el.readOnly || el.disabled) return 'no-field';
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  if (submit === 'yes') {
    window.__teaaVaultMark = 'pre-submit';
    const form = el.form;
    let button = form && form.querySelector('button[type=submit], input[type=submit], button:not([type])');
    if (button && button.disabled) {
      await new Promise(r => setTimeout(r, 60));
      button = form && form.querySelector('button[type=submit]:not([disabled]), input[type=submit]:not([disabled]), button:not([type]):not([disabled])');
    }
    if (form && form.requestSubmit && (!button || !button.disabled)) form.requestSubmit(button || undefined);
    else if (button && !button.disabled) button.click();
    else if (form) form.submit();
    else {
      const scope = (el.closest && el.closest('[role="form"], main, section, article, div')) || document;
      const btnVis = b => { if (!b || b.disabled) return false; const r = b.getBoundingClientRect(); const s = getComputedStyle(b); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const txtOf = b => [b.innerText || b.textContent || '', b.value || '', b.getAttribute('aria-label') || '', b.id || ''].join(' ').trim();
      const candidates = [...scope.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')].filter(btnVis);
      const fallbackBtn = candidates.find(b => /\\b(next|continue|sign\\s*in|log\\s*in|submit|verify|confirm|go)\\b/i.test(txtOf(b)) && !/\\b(cancel|back|forgot|reset|register|create|sign\\s*up|passkey|security\\s*key)\\b/i.test(txtOf(b)));
      if (fallbackBtn) fallbackBtn.click();
      else {
        for (const evType of ['keydown', 'keypress', 'keyup']) {
          el.dispatchEvent(new KeyboardEvent(evType, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
      }
    }
  }
  return 'ok';
}`;

export async function fillField(h, kind, value, submit = false) {
  return evaluate(h, FILL_SCRIPT, [kind, value, submit ? 'yes' : 'no']);
}

// After a submit: wait until a new document has loaded or the page changed.
export async function settle(h, before, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  await new Promise(r => setTimeout(r, 120));
  while (Date.now() < end) {
    const f = await pageFacts(h).catch(() => null);
    if (f && f.mark !== 'pre-submit' && f.ready === 'complete') return f;
    if (f && before && Date.now() > end - timeoutMs + 900 && (f.hasPassword !== before.hasPassword || f.otp !== before.otp || f.push !== before.push || f.passkey !== before.passkey || f.hasPasswordOption !== before.hasPasswordOption || f.hasPasskeyOption !== before.hasPasskeyOption || f.hasAltMethodToggle !== before.hasAltMethodToggle || f.hasStaySignedInPrompt !== before.hasStaySignedInPrompt || f.consentCategory !== before.consentCategory || f.url !== before.url)) return f;
    await new Promise(r => setTimeout(r, 150));
  }
  return pageFacts(h);
}

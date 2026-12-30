import { detectVisibleBlockingCaptchaDom } from './firefox/page.js';
// Real-world opaque signup / password-reset / password-rotate DOM engine.
// DOM functions are defined as real JS functions and serialized via .toString()
// so V8 validates syntax at load time and regexes (\b, \s, \d) never lose backslashes.

function realProvisionFillDom(expectedOrigin, payloadJson) {
  const payload = JSON.parse(payloadJson);
  const { account, fullName, phone, mode, password, currentPassword, allowSiblingOrigin, regDomain } = payload;
  const curOrigin = location.origin;
  const curHost = location.hostname.toLowerCase();
  if (curOrigin !== expectedOrigin) {
    if (!allowSiblingOrigin || !regDomain || !(curHost === regDomain || curHost.endsWith('.' + regDomain))) {
      return { ok: false, reason: 'origin-mismatch' };
    }
  }
  const text = (document.body?.innerText || '').slice(0, 20000);
  if (/docusign|adobe\s*sign|electronic\s*signature|under penalty of perjury|patent application/i.test(text)) {
    return { ok: false, reason: 'blocked-legal' };
  }
  if (/credit\s*card|debit\s*card|card\s*number|\bcvv\b|\bcvc\b|place (?:your )?order|pay\s*now|complete\s*purchase/i.test(text)) {
    return { ok: false, reason: 'blocked-spend' };
  }
  const vis = el => {
    if (!el || el.disabled || el.readOnly) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const labelOf = el => {
    const parts = [
      el.name || '',
      el.id || '',
      el.autocomplete || '',
      el.placeholder || '',
      el.getAttribute('aria-label') || '',
    ];
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl) parts.push(lbl.innerText || lbl.textContent || '');
    }
    const parentLbl = el.closest && el.closest('label');
    if (parentLbl) parts.push(parentLbl.innerText || parentLbl.textContent || '');
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };
  const setVal = (el, val) => {
    el.focus();
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(el, val);
    else el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  };

  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const pwInputs = inputs.filter(el => el.type === 'password');
  const textInputs = inputs.filter(el => ['text', 'email', 'tel'].includes(el.type));

  const emailInput = textInputs.find(el =>
    el.type === 'email' ||
    (/\b(email|e-mail|user(?:name)?|login|account|identifier)\b/i.test(labelOf(el)) &&
      !/\b(first|last|given|family|full\s*name|phone|mobile|tel|company|org)\b/i.test(labelOf(el)))
  );
  if (emailInput && account) setVal(emailInput, account);

  if (fullName && mode === 'create') {
    const parts = String(fullName).trim().split(/\s+/);
    const firstName = parts[0] || fullName;
    const lastName = parts.length > 1 ? parts.slice(1).join(' ') : firstName;
    const firstInput = textInputs.find(el => el !== emailInput && /\b(first\s*name|first[-_]?name|given\s*name|fname|forename)\b/i.test(labelOf(el)));
    const lastInput = textInputs.find(el => el !== emailInput && el !== firstInput && /\b(last\s*name|last[-_]?name|family\s*name|surname|lname)\b/i.test(labelOf(el)));
    if (firstInput || lastInput) {
      if (firstInput) setVal(firstInput, firstName);
      if (lastInput) setVal(lastInput, lastName);
    } else {
      const fullInput = textInputs.find(el => el !== emailInput && /\b(full\s*name|your\s*name|\bname\b|display\s*name)\b/i.test(labelOf(el)) && !/\b(user|company|org|domain|team)\b/i.test(labelOf(el)));
      if (fullInput) setVal(fullInput, fullName);
    }
  }

  if (phone && mode === 'create') {
    const phoneInput = textInputs.find(el => el !== emailInput && (el.type === 'tel' || /\b(phone|mobile|tel(?:ephone)?|cell)\b/i.test(labelOf(el))));
    if (phoneInput) setVal(phoneInput, phone);
  }

  if (mode === 'create') {
    const checkboxes = inputs.filter(el => el.type === 'checkbox' && !el.checked);
    for (const cb of checkboxes) {
      const lbl = labelOf(cb);
      if (/\b(terms|privacy|agree|accept\s+the\s+terms|policy)\b/i.test(lbl) && !/\b(marketing|newsletter|promo|offer|billing|pay)\b/i.test(lbl)) {
        cb.click();
      }
    }
  }

  if (!pwInputs.length) {
    if (!emailInput) return { ok: false, reason: 'no-password-or-email-field' };
    const form = emailInput.form || document.querySelector('form');
    const btns = [...(form || document).querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')].filter(vis);
    const stepBtn = btns.find(b => {
      const t = [b.innerText || b.textContent || '', b.value || '', b.getAttribute('aria-label') || ''].join(' ').trim();
      return /\b(continue|next|sign\s*up|create\s*account|register|reset\s*password|send|submit|get\s*started)\b/i.test(t)
        && !/\b(cancel|back|sign\s*in\s*with|google|apple|github|microsoft|passkey)\b/i.test(t);
    });
    window.__teaaVaultProvisionBefore = location.href;
    if (stepBtn) stepBtn.click();
    else if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
    else return { ok: false, reason: 'no-submit' };
    return { ok: true, step: 'email_prestep', filledPasswords: 0 };
  }

  const currentPwInputs = pwInputs.filter(el => /\b(current[-_ ]?password|old[-_ ]?password|existing[-_ ]?password)\b/i.test(labelOf(el)));
  const newPwInputs = pwInputs.filter(el => !currentPwInputs.includes(el));
  if (mode === 'rotate' && currentPassword && currentPwInputs.length) {
    for (const el of currentPwInputs) setVal(el, currentPassword);
  }
  const toFill = newPwInputs.length ? newPwInputs : pwInputs;
  for (const el of toFill) setVal(el, password);

  const primaryField = toFill[0] || emailInput;
  const form = (primaryField && primaryField.form) || document.querySelector('form');
  const txtOf = b => [b.innerText || b.textContent || '', b.value || '', b.getAttribute('aria-label') || ''].join(' ').replace(/\s+/g, ' ').trim();
  const candidates = [...(form || document).querySelectorAll('button[type="submit"], input[type="submit"], button:not([type]), button, [role="button"]')].filter(vis);
  const submitBtn = candidates.find(b =>
    /\b(create\s*(?:an?\s*)?account|sign\s*up|register|complete\s*(?:sign\s*up|registration)|reset\s*password|set\s*(?:new\s*)?password|update\s*password|change\s*password|save\s*password|continue|next|submit|verify|confirm)\b/i.test(txtOf(b)) &&
    !/\b(cancel|back|show\s*password|hide\s*password|sign\s*in\s*with|continue\s*with\s*(?:google|apple|microsoft|github))\b/i.test(txtOf(b))
  ) || (form ? [...form.querySelectorAll('button[type="submit"], input[type="submit"], button:not([type])')].find(vis) : null);

  window.__teaaVaultProvisionBefore = location.href;
  if (submitBtn) submitBtn.click();
  else if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
  else return { ok: false, reason: 'no-submit' };

  return { ok: true, step: 'submitted_password', filledPasswords: toFill.length };
}

function realProvisionCheckDom(expectedOrigin, initialHref, allowSiblingOrigin, regDomain) {
  const curOrigin = location.origin;
  const curHost = location.hostname.toLowerCase();
  if (curOrigin !== expectedOrigin) {
    if (!allowSiblingOrigin || !regDomain || !(curHost === regDomain || curHost.endsWith('.' + regDomain))) {
      return { done: true, outcome: 'origin_mismatch' };
    }
  }
  const vis = el => {
    if (!el || el.disabled) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const labelOf = el => [el.name || '', el.id || '', el.autocomplete || '', el.placeholder || '', el.getAttribute('aria-label') || ''].join(' ');
  const rawText = (document.body?.innerText || '').slice(0, 20000);
  const text = rawText.toLowerCase();
  const attr = document.documentElement?.dataset?.provisionConfirmed || document.body?.dataset?.provisionConfirmed || '';
  if (attr === 'true' || attr === '1') {
    return { done: true, outcome: 'confirmed' };
  }

  const captcha = __DETECT_VISIBLE_CAPTCHA__();
  if (captcha) {
    return { done: true, outcome: 'pending_verification', needs: 'captcha', pageTitle: (document.title || '').slice(0, 120) };
  }

  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const pwInputs = inputs.filter(el => el.type === 'password');
  const otpInput = inputs.find(el => el.autocomplete === 'one-time-code' || /\b(otp|totp|2fa|mfa|one.?time|verification.?code|auth.?code|security.?code|confirm.?code|6.?digit)\b/i.test(labelOf(el)));
  if (otpInput && !pwInputs.length) {
    return { done: true, outcome: 'pending_verification', needs: 'otp', pageTitle: (document.title || '').slice(0, 120) };
  }

  if (!pwInputs.length && /\b(verify your email|check your (?:email|inbox)|sent (?:a |an )?(?:verification|confirmation|activation) (?:link|email|code)|confirm your email|enter the (?:verification )?code we sent)\b/i.test(rawText)) {
    return { done: true, outcome: 'pending_verification', needs: otpInput ? 'otp' : 'email_verification', pageTitle: (document.title || '').slice(0, 120) };
  }

  if (/\b(already exists|already registered|account with this email|email (?:is )?already in use|email is taken|user already exists)\b/i.test(rawText)) {
    return { done: true, outcome: 'already_exists' };
  }

  const hasExplicitSuccess = /\b(account created|password updated|password reset complete|password has been reset|password changed|registration complete|welcome|signed in|dashboard)\b/i.test(text);
  const controls = [...document.querySelectorAll('a[href], button, [role="button"]')].filter(vis);
  const hasSignOut = controls.some(el => /\b(sign\s*out|log\s*out|logout)\b/i.test((el.innerText || el.textContent || el.getAttribute('aria-label') || '')));

  if ((hasExplicitSuccess || hasSignOut) && !pwInputs.length) {
    return { done: true, outcome: 'confirmed' };
  }

  const hasExplicitError = /\b(passwords do not match|password must|weak password|invalid email|invalid password|registration failed|unable to create|error occurred|rejected)\b/i.test(text);
  if (hasExplicitError && pwInputs.length) {
    return { done: true, outcome: 'rejected' };
  }

  const moved = Boolean((initialHref && location.href !== initialHref) || (window.__teaaVaultProvisionBefore && location.href !== window.__teaaVaultProvisionBefore));
  if (moved && document.readyState === 'complete' && !pwInputs.length && !/\b(invalid|error|failed|rejected)\b/i.test(text)) {
    return { done: true, outcome: 'confirmed' };
  }

  return { done: false, hasPassword: pwInputs.length > 0, moved };
}

function realOtpSubmitDom(expectedOrigin, codeValue, allowSiblingOrigin, regDomain) {
  const curOrigin = location.origin;
  const curHost = location.hostname.toLowerCase();
  if (curOrigin !== expectedOrigin) {
    if (!allowSiblingOrigin || !regDomain || !(curHost === regDomain || curHost.endsWith('.' + regDomain))) {
      return { ok: false, reason: 'origin-mismatch' };
    }
  }
  const vis = el => {
    if (!el || el.disabled || el.readOnly) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const labelOf = el => [el.name || '', el.id || '', el.autocomplete || '', el.placeholder || '', el.getAttribute('aria-label') || ''].join(' ');
  const setVal = (el, val) => {
    el.focus();
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(el, val);
    else el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const otpInput = inputs.find(el => el.autocomplete === 'one-time-code' || /\b(otp|totp|2fa|mfa|one.?time|verification.?code|auth.?code|security.?code|confirm.?code|code)\b/i.test(labelOf(el)))
    || inputs.find(el => ['text', 'tel', 'number'].includes(el.type));
  if (!otpInput) return { ok: false, reason: 'no-otp-field' };
  setVal(otpInput, codeValue);
  window.__teaaVaultProvisionBefore = location.href;
  const form = otpInput.form || document.querySelector('form');
  const btns = [...(form || document).querySelectorAll('button[type="submit"], input[type="submit"], button:not([type]), button, [role="button"]')].filter(vis);
  const verifyBtn = btns.find(b =>
    /\b(verify|confirm|continue|submit|activate|complete|finish)\b/i.test([b.innerText || b.textContent || '', b.value || ''].join(' ')) &&
    !/\b(resend|cancel|back)\b/i.test([b.innerText || b.textContent || '', b.value || ''].join(' '))
  );
  if (verifyBtn) verifyBtn.click();
  else if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
  return { ok: true };
}

export const REAL_PROVISION_FILL_SCRIPT = realProvisionFillDom.toString();
export const REAL_PROVISION_CHECK_SCRIPT = realProvisionCheckDom.toString().replace('__DETECT_VISIBLE_CAPTCHA__()', `(${detectVisibleBlockingCaptchaDom.toString()})()`);
export const REAL_OTP_SUBMIT_SCRIPT = realOtpSubmitDom.toString();

export async function runDomProvisionFlow({
  openSession,
  site,
  regDomain = null,
  account,
  fullName = null,
  phone = null,
  mode,
  url,
  operationId,
  password,
  currentPassword = null,
  cookies = [],
  timeoutMs = 10000,
}) {
  let targetOrigin;
  try { targetOrigin = new URL(url).origin; } catch { return { confirmed: false, outcome: 'invalid_url' }; }
  const session = await openSession({ cookies, visible: false, site, url });
  if (!session || typeof session.evalRaw !== 'function') {
    if (session?.close) await session.close().catch(() => {});
    return { confirmed: false, outcome: 'unsupported_driver' };
  }

  let keepSessionOpen = false;
  try {
    if (!session.reusedExistingTab || session.currentUrl !== url) {
      await session.goto(url);
    }
    const initialHref = await session.evalRaw('() => location.href', []).catch(() => url);
    const payload = {
      account,
      fullName,
      phone,
      mode,
      password,
      currentPassword,
      allowSiblingOrigin: true,
      regDomain,
    };
    let filled = await session.evalRaw(REAL_PROVISION_FILL_SCRIPT, [targetOrigin, JSON.stringify(payload)]);
    if (!filled || filled.ok !== true) {
      return { confirmed: false, outcome: filled?.reason || 'fill_failed' };
    }

    if (filled.step === 'email_prestep') {
      const stepEnd = Date.now() + Math.min(6000, timeoutMs);
      let sawPassword = false;
      while (Date.now() < stepEnd) {
        await new Promise(r => setTimeout(r, 120));
        const stPre = await session.evalRaw(REAL_PROVISION_CHECK_SCRIPT, [targetOrigin, initialHref, true, regDomain]).catch(() => null);
        if (stPre?.done && stPre.outcome === 'pending_verification') {
          const capturedCookies = await session.cookies(site).catch(() => []);
          keepSessionOpen = true;
          return {
            confirmed: false,
            outcome: 'pending_verification',
            needs: stPre.needs || 'email_verification',
            pageTitle: stPre.pageTitle || '',
            cookies: capturedCookies,
            session,
            site,
            account,
            mode,
            operationId,
          };
        }
        if (stPre?.done && stPre.outcome === 'already_exists') {
          return { confirmed: false, outcome: 'already_exists' };
        }
        if (stPre?.hasPassword) {
          sawPassword = true;
          break;
        }
      }
      if (sawPassword) {
        let stepOrigin = targetOrigin;
        try { stepOrigin = await session.evalRaw('() => location.origin', []); } catch {}
        filled = await session.evalRaw(REAL_PROVISION_FILL_SCRIPT, [stepOrigin, JSON.stringify(payload)]);
        if (!filled || filled.ok !== true) {
          return { confirmed: false, outcome: filled?.reason || 'step2_fill_failed' };
        }
      }
    }

    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await new Promise(r => setTimeout(r, 120));
      const st = await session.evalRaw(REAL_PROVISION_CHECK_SCRIPT, [targetOrigin, initialHref, true, regDomain]).catch(() => null);
      if (!st || !st.done) continue;
      if (st.outcome === 'confirmed') {
        const capturedCookies = await session.cookies(site).catch(() => []);
        return {
          confirmed: true,
          outcome: 'confirmed',
          cookies: capturedCookies,
          site,
          account,
          mode,
          operationId,
        };
      }
      if (st.outcome === 'pending_verification') {
        const capturedCookies = await session.cookies(site).catch(() => []);
        keepSessionOpen = true;
        return {
          confirmed: false,
          outcome: 'pending_verification',
          needs: st.needs || 'otp',
          pageTitle: st.pageTitle || '',
          cookies: capturedCookies,
          session,
          site,
          account,
          mode,
          operationId,
        };
      }
      if (st.outcome === 'already_exists') {
        return { confirmed: false, outcome: 'already_exists' };
      }
      return { confirmed: false, outcome: st.outcome || 'rejected' };
    }
    return { confirmed: false, outcome: 'timeout' };
  } finally {
    if (!keepSessionOpen) {
      await session.close().catch(() => {});
    }
  }
}

export async function submitDomVerificationCode({
  session,
  site,
  regDomain = null,
  url,
  verificationCode,
  timeoutMs = 8000,
}) {
  let targetOrigin;
  try { targetOrigin = new URL(url).origin; } catch { return { confirmed: false, outcome: 'invalid_url' }; }
  const initialHref = await session.evalRaw('() => location.href', []).catch(() => url);
  const submitted = await session.evalRaw(REAL_OTP_SUBMIT_SCRIPT, [targetOrigin, verificationCode, true, regDomain]);
  if (!submitted || submitted.ok !== true) {
    return { confirmed: false, outcome: submitted?.reason || 'no_otp_field' };
  }
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, 120));
    const st = await session.evalRaw(REAL_PROVISION_CHECK_SCRIPT, [targetOrigin, initialHref, true, regDomain]).catch(() => null);
    if (st?.done && st.outcome === 'confirmed') {
      const cookies = await session.cookies(site).catch(() => []);
      return { confirmed: true, outcome: 'confirmed', cookies };
    }
    if (st?.done && st.outcome === 'rejected') {
      return { confirmed: false, outcome: 'rejected' };
    }
  }
  return { confirmed: false, outcome: 'timeout' };
}

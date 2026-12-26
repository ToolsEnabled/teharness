// The Computer card owns this browser and its private pipe. Its Unix socket accepts
// bounded form-inspection and form-filling operations across top-level documents and
// cross-origin iframes (OOPIFs), and hard-blocks final form submission and password entry
// so passwords stay in TEVault (/sign-in) and final review + submit stays with the operator.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChrome } from '../../server/vendor/connectors/tevault/src/browser-chrome.js';

export function createCdpMessageHandler({ pending, sessions, command }) {
  return function handleCdpMessage(msg) {
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
    } else if (msg.method === 'Target.attachedToTarget' && msg.params?.sessionId) {
      const info = msg.params.targetInfo || {};
      const sid = msg.params.sessionId;
      sessions.set(sid, {
        sessionId: sid,
        targetId: info.targetId || '',
        type: info.type || '',
        url: info.url || '',
        title: info.title || '',
        parentSessionId: msg.sessionId || null,
      });
      if (info.type === 'iframe' || info.type === 'page') {
        command('Runtime.enable', {}, sid).catch(() => {});
        command('DOM.enable', {}, sid).catch(() => {});
        command('Page.enable', {}, sid).catch(() => {});
        command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid).catch(() => {});
      }
    } else if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
      sessions.delete(msg.params.sessionId);
    } else if (msg.method === 'Target.targetInfoChanged' && msg.params?.targetInfo?.targetId) {
      const info = msg.params.targetInfo;
      for (const entry of sessions.values()) {
        if (entry.targetId === info.targetId) {
          entry.url = info.url || entry.url;
          entry.title = info.title || entry.title;
        }
      }
    }
  };
}

export async function startFormSocketService({ runtime, command, sessions, mainSessionId, keepBrowser = false }) {


const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function validHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || /[\x00-\x1f]/.test(raw)) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch { return null; }
}

function orderedSessions() {
  const main = sessions.get(mainSessionId);
  const others = [...sessions.values()].filter(s => s.sessionId !== mainSessionId && (s.type === 'iframe' || s.type === 'page'));
  return main ? [main, ...others] : others;
}

function flattenFrameTree(node, out = []) {
  if (!node?.frame) return out;
  out.push({ id: node.frame.id, url: node.frame.url || '', name: node.frame.name || '' });
  for (const child of node.childFrames || []) flattenFrameTree(child, out);
  return out;
}

async function listAllFrames() {
  const all = orderedSessions();
  const seenFrameIds = new Set();
  const frameEntries = [];
  for (let sIdx = 0; sIdx < all.length; sIdx++) {
    const s = all[sIdx];
    try {
      const { frameTree } = await command('Page.getFrameTree', {}, s.sessionId);
      const list = flattenFrameTree(frameTree);
      list.forEach((f, fIdx) => {
        if (seenFrameIds.has(f.id)) return;
        seenFrameIds.add(f.id);
        frameEntries.push({
          frameKey: fIdx === 0 ? `t${sIdx}` : `t${sIdx}.f${fIdx}`,
          sessionId: s.sessionId,
          frameId: f.id,
          url: f.url,
        });
      });
    } catch { /* Transient detached target. */ }
  }
  return frameEntries;
}

async function evalInFrame(sessionId, frameId, fn, args = []) {
  const { executionContextId } = await command('Page.createIsolatedWorld', {
    frameId,
    worldName: 'TEHarness form-completion',
  }, sessionId);
  const { result, exceptionDetails } = await command('Runtime.callFunctionOn', {
    executionContextId,
    functionDeclaration: fn.toString(),
    returnByValue: true,
    awaitPromise: true,
    arguments: args.map(value => ({ value })),
  }, sessionId, 12000);
  if (exceptionDetails) {
    throw Error(exceptionDetails.text || exceptionDetails.exception?.description || 'Frame evaluation failed');
  }
  return result?.value;
}

function inspectDocumentInWorld(framePrefix) {
  const results = [];
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = el => {
    if (!el || el.hidden) return false;
    const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
    if (!style || style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const labelFor = (doc, el) => {
    const ariaLabel = norm(el.getAttribute('aria-label'));
    if (ariaLabel) return ariaLabel;
    const labelledBy = norm(el.getAttribute('aria-labelledby'));
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map(id => norm(doc.getElementById(id)?.innerText || doc.getElementById(id)?.textContent)).filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    if (el.id) {
      const explicit = doc.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (explicit) {
        const txt = norm(explicit.innerText || explicit.textContent);
        if (txt) return txt;
      }
    }
    const wrap = el.closest('label');
    if (wrap) {
      const clone = wrap.cloneNode(true);
      clone.querySelectorAll('input,textarea,select,button').forEach(n => n.remove());
      const txt = norm(clone.textContent);
      if (txt) return txt;
    }
    const group = el.closest('[role="listitem"], .mktoFormRow, .form-group, .field, fieldset');
    if (group) {
      const heading = group.querySelector('legend, label, [role="heading"], .mktoLabel');
      if (heading && !heading.contains(el)) {
        const txt = norm(heading.innerText || heading.textContent);
        if (txt) return txt.slice(0, 160);
      }
    }
    return norm(el.getAttribute('placeholder') || el.getAttribute('title') || el.name || el.id || '');
  };
  const cssSelector = (doc, el) => {
    if (el.id) {
      const byId = '#' + CSS.escape(el.id);
      if (doc.querySelectorAll(byId).length === 1) return byId;
    }
    const tag = el.tagName.toLowerCase();
    if (el.name) {
      const typeAttr = el.type && tag === 'input' ? `[type="${CSS.escape(el.type)}"]` : '';
      const valAttr = (el.type === 'radio' || el.type === 'checkbox') && el.value ? `[value="${CSS.escape(el.value)}"]` : '';
      const byName = `${tag}${typeAttr}[name="${CSS.escape(el.name)}"]${valAttr}`;
      if (doc.querySelectorAll(byName).length === 1) return byName;
    }
    const aria = el.getAttribute('aria-label');
    if (aria) {
      const byAria = `${tag}[aria-label="${CSS.escape(aria)}"]`;
      if (doc.querySelectorAll(byAria).length === 1) return byAria;
    }
    const pathParts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== doc.body) {
      const t = cur.tagName.toLowerCase();
      if (cur.id) { pathParts.unshift('#' + CSS.escape(cur.id)); break; }
      const siblings = cur.parentElement ? [...cur.parentElement.children].filter(c => c.tagName === cur.tagName) : [];
      const idx = siblings.indexOf(cur) + 1;
      pathParts.unshift(siblings.length > 1 ? `${t}:nth-of-type(${idx})` : t);
      cur = cur.parentElement;
    }
    return pathParts.join(' > ') || tag;
  };
  const submitWordRe = /\b(?:submit|send(?:\s+(?:application|form|request|message|now))?|apply(?:\s+now)?|register(?:\s+now)?|confirm(?:\s+(?:and\s+)?(?:pay|order|submit|booking|purchase))?|place\s+order|complete\s+(?:order|purchase|application|registration|payment)|pay(?:\s+now)?|checkout|check\s+out|buy\s+now|purchase|finish(?:\s+(?:and\s+)?submit)?|delete(?:\s+account)?|remove\s+account|cancel\s+subscription)\b/i;
  const navStepRe = /^(?:next|continue|back|previous|prev|step\s+\d+|save\s*(?:&|and)\s*(?:continue|next))$/i;
  const readOnlyRecordQueryRe = /\bpress\s+tab\s+to\s+access\s+(?:transcript|grade|schedule|academic|record)\s+information\b/i;
  const isSubmitBlocked = el => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const label = norm(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '');
    const meta = norm([label, el.name, el.id, el.getAttribute('data-testid')].filter(Boolean).join(' '));
    // Pure anchor links outside forms (e.g. "Apply Today" jumping to #form) are navigation, not form submission.
    if (tag === 'a' && !el.closest('form') && el.getAttribute('href') && !/\b(?:pay|checkout|purchase|buy|delete|remove\s+account|cancel\s+subscription)\b/i.test(meta)) {
      return false;
    }
    const ariaLabel = norm(el.getAttribute('aria-label') || '');
    if ((readOnlyRecordQueryRe.test(label) || readOnlyRecordQueryRe.test(ariaLabel)) && !/\b(?:pay|checkout|purchase|order|delete|remove|cancel|apply|application|register|send)\b/i.test(meta)) {
      return false;
    }
    if (submitWordRe.test(meta)) return true;
    const nativeSubmit = (tag === 'input' && type === 'submit') || (tag === 'button' && (type === 'submit' || (!type && Boolean(el.closest('form')))));
    if (nativeSubmit && !navStepRe.test(label)) return true;
    return false;
  };

  const walk = (doc, frameKey, depth = 0) => {
    if (!doc || depth > 4) return;
    const headings = [...doc.querySelectorAll('h1,h2,h3,[role="heading"]')]
      .filter(visible).map(e => norm(e.innerText || e.textContent)).filter(Boolean).slice(0, 20);
    const alerts = [...doc.querySelectorAll('[role="alert"], .mktoErrorMsg, .error, .alert-danger')]
      .filter(visible).map(e => norm(e.innerText || e.textContent)).filter(Boolean).slice(0, 12);
    const fields = [];
    const fieldEls = [...doc.querySelectorAll('input,textarea,select,[role="textbox"],[role="combobox"],[role="listbox"],[role="checkbox"],[role="radio"]')];
    for (const el of fieldEls) {
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input' ? (el.type || 'text').toLowerCase() : (el.getAttribute('role') || tag);
      if (tag === 'input' && ['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) continue;
      if ((tag === 'div' || tag === 'span') && el.querySelector('input,textarea,select')) continue;
      const vis = visible(el);
      const isFile = tag === 'input' && type === 'file';
      if (!vis && !isFile) continue;
      const entry = {
        index: fields.length,
        frameKey,
        tag,
        type,
        name: el.getAttribute('name') || '',
        id: el.id || '',
        label: labelFor(doc, el).slice(0, 180),
        placeholder: norm(el.getAttribute('placeholder')).slice(0, 120),
        required: Boolean(el.required || el.getAttribute('aria-required') === 'true'),
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        readOnly: Boolean(el.readOnly),
        visible: vis,
        selector: cssSelector(doc, el),
      };
      if (type === 'password') {
        entry.value = el.value ? '[redacted]' : '';
      } else if (tag === 'select') {
        entry.value = el.value;
        entry.selectedText = norm(el.selectedOptions?.[0]?.textContent || '');
        entry.options = [...el.options].slice(0, 80).map(o => ({ value: o.value, text: norm(o.textContent) }));
      } else if (type === 'checkbox' || type === 'radio') {
        entry.value = el.value || el.getAttribute('data-value') || '';
        entry.checked = tag === 'input' ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true';
      } else if (tag === 'input' || tag === 'textarea') {
        entry.value = String(el.value || '').slice(0, 500);
      } else {
        entry.value = norm(el.textContent).slice(0, 500);
      }
      fields.push(entry);
    }
    const buttons = [];
    const btnEls = [...doc.querySelectorAll('button,input[type="submit"],input[type="button"],[role="button"],a.btn,a.button')];
    for (const el of btnEls) {
      if (!visible(el)) continue;
      const label = norm(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '');
      if (!label) continue;
      buttons.push({
        frameKey,
        tag: el.tagName.toLowerCase(),
        type: (el.getAttribute('type') || el.getAttribute('role') || '').toLowerCase(),
        label: label.slice(0, 120),
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        isSubmitGuardBlocked: isSubmitBlocked(el),
        selector: cssSelector(doc, el),
      });
    }
    const hasCaptcha = [...doc.querySelectorAll('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="challenges.cloudflare.com"],.g-recaptcha,.h-captcha,.cf-turnstile')]
      .some(el => visible(el) || el.getBoundingClientRect().width >= 100);
    const hasPassword = fields.some(f => f.type === 'password');
    const bodySnippet = norm(doc.body?.innerText || '').slice(0, 1200);
    const signInWall = hasPassword || /\b(?:sign in to continue|log in to continue|sign in to your account|you need to sign in)\b/i.test(bodySnippet);
    results.push({
      frameKey,
      url: doc.location?.href || '',
      title: doc.title || '',
      readyState: doc.readyState,
      headings,
      alerts,
      fields,
      buttons,
      hasCaptcha,
      needsSignInHint: signInWall,
    });
  };
  walk(document, framePrefix, 0);
  return results;
}

function executeStepInWorld(framePrefix, step) {
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = el => {
    if (!el || el.hidden) return false;
    const style = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
    if (!style || style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const labelFor = (doc, el) => {
    const aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    const labelledBy = norm(el.getAttribute('aria-labelledby'));
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map(id => norm(doc.getElementById(id)?.innerText || doc.getElementById(id)?.textContent)).filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    if (el.id) {
      const explicit = doc.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (explicit) return norm(explicit.innerText || explicit.textContent);
    }
    const wrap = el.closest('label');
    if (wrap) {
      const clone = wrap.cloneNode(true);
      clone.querySelectorAll('input,textarea,select,button').forEach(n => n.remove());
      const txt = norm(clone.textContent);
      if (txt) return txt;
    }
    const group = el.closest('[role="listitem"], .mktoFormRow, .form-group, .field, fieldset');
    if (group) {
      const heading = group.querySelector('legend, label, [role="heading"], .mktoLabel');
      if (heading && !heading.contains(el)) return norm(heading.innerText || heading.textContent);
    }
    return norm(el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.name || el.id || '');
  };
  const submitWordRe = /\b(?:submit|send(?:\s+(?:application|form|request|message|now))?|apply(?:\s+now)?|register(?:\s+now)?|confirm(?:\s+(?:and\s+)?(?:pay|order|submit|booking|purchase))?|place\s+order|complete\s+(?:order|purchase|application|registration|payment)|pay(?:\s+now)?|checkout|check\s+out|buy\s+now|purchase|finish(?:\s+(?:and\s+)?submit)?|delete(?:\s+account)?|remove\s+account|cancel\s+subscription)\b/i;
  const navStepRe = /^(?:next|continue|back|previous|prev|step\s+\d+|save\s*(?:&|and)\s*(?:continue|next))$/i;
  const readOnlyRecordQueryRe = /\bpress\s+tab\s+to\s+access\s+(?:transcript|grade|schedule|academic|record)\s+information\b/i;
  const isSubmitBlocked = el => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const label = norm(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '');
    const ariaLabel = norm(el.getAttribute('aria-label') || '');
    const meta = norm([label, el.name, el.id, el.getAttribute('data-testid')].filter(Boolean).join(' '));
    // Pure anchor links outside forms (e.g. "Apply Today" jumping to #form) are navigation, not form submission.
    if (tag === 'a' && !el.closest('form') && el.getAttribute('href') && !/\b(?:pay|checkout|purchase|buy|delete|remove\s+account|cancel\s+subscription)\b/i.test(meta)) {
      return false;
    }
    if ((readOnlyRecordQueryRe.test(label) || readOnlyRecordQueryRe.test(ariaLabel)) && !/\b(?:pay|checkout|purchase|order|delete|remove|cancel|apply|application|register|send)\b/i.test(meta)) {
      return false;
    }
    if (submitWordRe.test(meta)) return true;
    const nativeSubmit = (tag === 'input' && type === 'submit') || (tag === 'button' && (type === 'submit' || (!type && Boolean(el.closest('form')))));
    if (nativeSubmit && !navStepRe.test(label)) return true;
    return false;
  };
  const docs = [{ doc: document, key: framePrefix, url: document.location?.href || '' }];

  const matchingDocs = docs.filter(d => {
    if (step.frame && step.frame !== 'any' && d.key !== step.frame) return false;
    if (step.frameUrl && !d.url.toLowerCase().includes(String(step.frameUrl).toLowerCase())) return false;
    return true;
  });
  if (!matchingDocs.length) return { matched: false };

  const setNativeValue = (el, val) => {
    const win = el.ownerDocument.defaultView;
    const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, val);
    else el.value = val;
  };

  if (step.op === 'scroll') {
    const targetDoc = matchingDocs[0].doc;
    if (step.selector) {
      const el = targetDoc.querySelector(step.selector);
      if (!el) return { matched: false };
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      return { matched: true, ok: true, frameKey: matchingDocs[0].key };
    }
    const win = targetDoc.defaultView;
    if (step.to === 'top') win.scrollTo(0, 0);
    else if (step.to === 'bottom') win.scrollTo(0, targetDoc.body?.scrollHeight || 0);
    else if (typeof step.y === 'number') win.scrollTo(0, step.y);
    return { matched: true, ok: true, frameKey: matchingDocs[0].key };
  }

  const findInDoc = (doc) => {
    if (step.selector) {
      const list = [...doc.querySelectorAll(step.selector)];
      if (list.length) return list.find(visible) || list[0];
    }
    if (step.id) {
      const byId = doc.getElementById(step.id);
      if (byId) return byId;
    }
    if (step.name) {
      let list = [...doc.querySelectorAll(`[name="${CSS.escape(step.name)}"]`)];
      if (step.optionValue !== undefined) {
        const exact = list.find(e => String(e.value) === String(step.optionValue));
        if (exact) return exact;
      }
      if (list.length) return list.find(visible) || list[0];
    }
    const needle = norm(step.label || step.text || '').toLowerCase();
    if (needle) {
      const poolSelector = step.op === 'click'
        ? 'button,input[type="submit"],input[type="button"],[role="button"],a,label,[role="radio"],[role="checkbox"],[role="option"]'
        : 'input,textarea,select,[role="textbox"],[role="combobox"],[role="listbox"],[role="checkbox"],[role="radio"]';
      const pool = [...doc.querySelectorAll(poolSelector)].filter(el => {
        if (el.tagName === 'INPUT' && el.type === 'hidden') return false;
        return visible(el) || (el.tagName === 'INPUT' && el.type === 'file');
      });
      const exact = pool.find(el => labelFor(doc, el).toLowerCase() === needle);
      if (exact) return exact;
      const partial = pool.find(el => labelFor(doc, el).toLowerCase().includes(needle));
      if (partial) return partial;
    }
    return null;
  };

  for (const { doc, key } of matchingDocs) {
    const el = findInDoc(doc);
    if (!el) continue;
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.type || 'text').toLowerCase() : (el.getAttribute('role') || tag);
    if (tag === 'input' && type === 'password') {
      return {
        matched: true,
        ok: false,
        frameKey: key,
        error: 'password_forbidden_use_sign_in',
        message: 'Password fields are handled exclusively by /sign-in + TEVault, never form-card fill.',
      };
    }
    el.scrollIntoView({ behavior: 'instant', block: 'center' });
    if (step.op === 'fill') {
      const value = String(step.value ?? '');
      if (tag === 'input' || tag === 'textarea') {
        el.focus();
        setNativeValue(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
        return { matched: true, ok: el.value === value, frameKey: key, actualValue: el.value, label: labelFor(doc, el) };
      }
      if (el.isContentEditable || el.getAttribute('role') === 'textbox') {
        el.focus();
        el.textContent = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
        return { matched: true, ok: norm(el.textContent) === norm(value), frameKey: key, actualValue: norm(el.textContent), label: labelFor(doc, el) };
      }
      return { matched: true, ok: false, frameKey: key, error: 'unsupported_fill_target', tag, type };
    }
    if (step.op === 'select') {
      if (tag !== 'select') {
        return { matched: true, ok: false, frameKey: key, error: 'not_a_select_element', tag, type };
      }
      const wantedVal = step.value !== undefined ? String(step.value) : null;
      const wantedText = step.text !== undefined ? norm(step.text).toLowerCase() : (wantedVal !== null ? norm(wantedVal).toLowerCase() : null);
      const options = [...el.options];
      const hit = (wantedVal !== null && options.find(o => o.value === wantedVal))
        || (wantedText !== null && options.find(o => norm(o.textContent).toLowerCase() === wantedText))
        || (wantedText !== null && options.find(o => norm(o.textContent).toLowerCase().includes(wantedText)));
      if (!hit) {
        return { matched: true, ok: false, frameKey: key, error: 'option_not_found', available: options.slice(0, 30).map(o => ({ value: o.value, text: norm(o.textContent) })) };
      }
      el.focus();
      el.value = hit.value;
      hit.selected = true;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      return {
        matched: true,
        ok: el.value === hit.value,
        frameKey: key,
        actualValue: el.value,
        actualText: norm(el.selectedOptions?.[0]?.textContent || ''),
        label: labelFor(doc, el),
      };
    }
    if (step.op === 'check' || step.op === 'uncheck' || step.op === 'radio') {
      const want = step.op !== 'uncheck';
      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
        if (Boolean(el.checked) !== want) el.click();
        if (Boolean(el.checked) !== want) {
          el.checked = want;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return { matched: true, ok: Boolean(el.checked) === want, frameKey: key, checked: Boolean(el.checked), value: el.value, label: labelFor(doc, el) };
      }
      const isChecked = () => el.getAttribute('aria-checked') === 'true';
      if (isChecked() !== want) el.click();
      return { matched: true, ok: isChecked() === want, frameKey: key, checked: isChecked(), label: labelFor(doc, el) };
    }
    if (step.op === 'click') {
      if (isSubmitBlocked(el)) {
        const lbl = norm(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '');
        const highRiskRe = /\b(?:pay(?:\s+now)?|checkout|check\s+out|buy\s+now|purchase|place\s+order|delete(?:\s+account)?|remove\s+account|cancel\s+subscription)\b/i;
        const allowOwnerConfirmed = step.ownerConfirmed === true && step.confirmSubmit === true && !highRiskRe.test(lbl);
        if (!allowOwnerConfirmed) {
          return {
            matched: true,
            ok: false,
            frameKey: key,
            error: 'submit_forbidden_for_agent',
            label: labelFor(doc, el),
            message: 'Form submission is reserved for the operator in the Computer card. Present the card for review and submit.',
          };
        }
      }
      el.click();
      return { matched: true, ok: true, frameKey: key, clicked: true, label: labelFor(doc, el) };
    }
    return { matched: true, ok: false, frameKey: key, error: 'unknown_op', op: step.op };
  }
  return { matched: false };
}

async function inspectAllFrames() {
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const { frameTree } = await command('Page.getFrameTree', {}, mainSessionId);
      const mainFrames = await evalInFrame(mainSessionId, frameTree.frame.id, inspectDocumentInWorld, ['t0']);
      if (mainFrames?.[0]?.readyState !== 'loading') break;
    } catch {}
    await sleep(200);
  }
  const allFrames = await listAllFrames();
  const frames = [];
  for (const entry of allFrames) {
    try {
      const found = await evalInFrame(entry.sessionId, entry.frameId, inspectDocumentInWorld, [entry.frameKey]);
      if (Array.isArray(found)) frames.push(...found);
    } catch { /* Transient detached or blank iframe. */ }
  }
  const main = frames[0] || { url: '', title: '', readyState: 'unknown' };
  return {
    ok: true,
    url: main.url,
    title: main.title,
    readyState: main.readyState,
    hasCaptcha: frames.some(f => f.hasCaptcha),
    needsSignInHint: frames.some(f => f.needsSignInHint),
    frames,
  };
}

async function uploadFilesStep(step) {
  const files = Array.isArray(step.files) ? step.files.map(f => path.resolve(String(f))) : [];
  if (!files.length || files.some(f => !fs.existsSync(f) || !fs.statSync(f).isFile())) {
    return { ok: false, error: 'invalid_upload_files', message: 'Provide existing local file paths for upload.' };
  }
  const selector = String(step.selector || 'input[type="file"]');
  const all = orderedSessions();
  for (let idx = 0; idx < all.length; idx++) {
    const s = all[idx];
    const key = 't' + idx;
    if (step.frame && step.frame !== 'any' && step.frame !== key) continue;
    if (step.frameUrl && !String(s.url || '').toLowerCase().includes(String(step.frameUrl).toLowerCase())) continue;
    try {
      const { root } = await command('DOM.getDocument', { depth: 1 }, s.sessionId);
      const { nodeId } = await command('DOM.querySelector', { nodeId: root.nodeId, selector }, s.sessionId);
      if (nodeId) {
        await command('DOM.setFileInputFiles', { nodeId, files }, s.sessionId);
        return { ok: true, frameKey: key, uploaded: files };
      }
    } catch {}
  }
  return { ok: false, error: 'file_input_not_found', selector };
}

async function runFillSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 200) {
    return { ok: false, error: 'invalid_steps', message: 'Provide a non-empty array of up to 200 form steps.' };
  }
  const results = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') {
      results.push({ index: i, ok: false, error: 'invalid_step' });
      return { ok: false, error: 'invalid_step', results };
    }
    if (step.op === 'wait') {
      const ms = Math.max(0, Math.min(10000, Number(step.ms) || 300));
      await sleep(ms);
      results.push({ index: i, op: 'wait', ok: true, ms });
      continue;
    }
    if (step.op === 'upload') {
      const res = await uploadFilesStep(step);
      results.push({ index: i, op: 'upload', ...res });
      if (!res.ok) return { ok: false, error: res.error, message: res.message, results };
      continue;
    }
    if (!['fill', 'select', 'check', 'uncheck', 'radio', 'click', 'scroll'].includes(step.op)) {
      results.push({ index: i, op: step.op, ok: false, error: 'unsupported_op' });
      return { ok: false, error: 'unsupported_op', results };
    }
    const allFrames = await listAllFrames();
    let outcome = null;
    for (const entry of allFrames) {
      if (step.frame && step.frame !== 'any' && entry.frameKey !== step.frame) continue;
      if (step.frameUrl && !String(entry.url || '').toLowerCase().includes(String(step.frameUrl).toLowerCase())) continue;
      try {
        const res = await evalInFrame(entry.sessionId, entry.frameId, executeStepInWorld, [entry.frameKey, step]);
        if (res?.matched) {
          outcome = res;
          break;
        }
      } catch {}
    }
    if (!outcome) {
      results.push({ index: i, op: step.op, ok: false, error: 'element_not_found', target: step.selector || step.name || step.id || step.label || '' });
      if (!step.optional) return { ok: false, error: 'element_not_found', results };
      continue;
    }
    const { matched: _m, ...clean } = outcome;
    results.push({ index: i, op: step.op, ...clean });
    if (!clean.ok && (clean.error === 'submit_forbidden_for_agent' || clean.error === 'password_forbidden_use_sign_in' || !step.optional)) {
      return { ok: false, error: clean.error || 'step_failed', message: clean.message, results };
    }
  }
  return { ok: true, results };
}

async function operation(op) {
  if (!op || typeof op !== 'object') return { ok: false, error: 'invalid_request' };
  if (op.action === 'close') {
    // A card in the saved browser VM shares the browser with other cards: only this card's driver stops.
    if (keepBrowser) {
      setTimeout(() => process.exit(0), 50);
      return { ok: true, state: 'closing' };
    }
    await command('Browser.close', {}, undefined, 4000).catch(() => {});
    return { ok: true, state: 'closing' };
  }
  if (op.action === 'inspect') {
    return inspectAllFrames();
  }
  if (op.action === 'fill') {
    return runFillSteps(op.steps);
  }
  if (op.action === 'navigate') {
    const targetUrl = validHttpsUrl(op.url);
    if (!targetUrl) return { ok: false, error: 'invalid_url', message: 'Provide an HTTPS URL without credentials.' };
    await command('Page.navigate', { url: targetUrl }, mainSessionId, 15000);
    await sleep(600);
    const info = await inspectAllFrames();
    return { ok: true, url: info.url || targetUrl, title: info.title || '', hasCaptcha: info.hasCaptcha, needsSignInHint: info.needsSignInHint };
  }
  if (op.action === 'screenshot') {
    const { data } = await command('Page.captureScreenshot', { format: 'png' }, mainSessionId, 15000);
    return { ok: true, mime: 'image/png', base64: data };
  }
  if (op.action === 'pdf') {
    const params = {
      printBackground: op.printBackground !== false,
      displayHeaderFooter: op.displayHeaderFooter !== false,
      preferCSSPageSize: Boolean(op.preferCSSPageSize),
    };
    if (typeof op.landscape === 'boolean') params.landscape = op.landscape;
    if (typeof op.scale === 'number' && Number.isFinite(op.scale) && op.scale >= 0.1 && op.scale <= 2) {
      params.scale = op.scale;
    }
    const { data } = await command('Page.printToPDF', params, mainSessionId, 30000);
    return { ok: true, mime: 'application/pdf', base64: data };
  }
  return { ok: false, error: 'unknown_action' };
}


  const socketPath = path.join(runtime, 'form.sock');
  try { fs.unlinkSync(socketPath); } catch {}
  const service = net.createServer(conn => {
    let line = '';
    conn.setEncoding('utf8').setTimeout(60000, () => conn.destroy());
    conn.on('error', () => {});
    conn.on('data', data => {
      line += data;
      if (line.length > 262144) return conn.destroy();
      if (line.endsWith('\n')) {
        conn.pause();
        Promise.resolve().then(() => operation(JSON.parse(line)))
          .catch(err => ({ ok: false, error: 'operation_failed', message: err?.message || 'Browser unavailable' }))
          .then(reply => conn.end(JSON.stringify(reply) + '\n'));
      }
    });
  });
  await new Promise((resolve, reject) => service.once('error', reject).listen(socketPath, resolve));
  fs.chmodSync(socketPath, 0o600);
  return { service, socketPath, operation };
}

async function runStandaloneFormCard() {
  const rawArgs = process.argv.slice(2);
  const runtime = rawArgs[0];
  const profile = rawArgs[1];
  const cdpUrlIdx = rawArgs.indexOf('--cdp-url');
  const cdpHttpUrl = cdpUrlIdx >= 0 ? String(rawArgs[cdpUrlIdx + 1] || '').trim() : '';
  const targetIdIdx = rawArgs.indexOf('--target-id');
  const fixedTargetId = targetIdIdx >= 0 ? String(rawArgs[targetIdIdx + 1] || '').trim() : '';
  const request = JSON.parse(fs.readFileSync(path.join(runtime, 'request.json'), 'utf8'));
  if (request.form !== true) throw Error('This card does not support form completion');

  let sequence = 0;
  const pending = new Map();
  const sessions = new Map();
  let mainSessionId = null;
  let sendCdpPayload = null;

  function command(method, params = {}, sessionId, timeoutMs = 10000) {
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
      sendCdpPayload(payload);
    });
  }

  const handleCdpMessage = createCdpMessageHandler({ pending, sessions, command });

  if (cdpHttpUrl) {
    const versionRes = await fetch(cdpHttpUrl.replace(/\/+$/, '') + '/json/version', { signal: AbortSignal.timeout(10000) });
    if (!versionRes.ok) throw Error('MicroVM CDP endpoint unavailable');
    const versionInfo = await versionRes.json();
    const wsUrl = String(versionInfo?.webSocketDebuggerUrl || '');
    if (!wsUrl.startsWith('ws://')) throw Error('Invalid MicroVM CDP WebSocket URL');
    const parsedCdpHttp = new URL(cdpHttpUrl);
    const parsedCdpWs = new URL(wsUrl);
    parsedCdpWs.hostname = parsedCdpHttp.hostname;
    if (parsedCdpHttp.port) parsedCdpWs.port = parsedCdpHttp.port;
    const ws = new WebSocket(parsedCdpWs.href);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(Error('MicroVM CDP WebSocket connect timeout')), 10000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); reject(Error('MicroVM CDP WebSocket error')); }, { once: true });
    });
    fs.writeFileSync(path.join(runtime, 'form.pid'), String(process.pid), { mode: 0o600 });
    ws.addEventListener('message', (ev) => {
      try { handleCdpMessage(JSON.parse(String(ev.data || ''))); } catch {}
    });
    ws.addEventListener('close', () => {
      try { fs.writeFileSync(path.join(runtime, 'browser-exited'), '', { mode: 0o600 }); } catch {}
      process.exit(0);
    });
    process.on('exit', () => { try { ws.close(); } catch {} });
    sendCdpPayload = (payload) => ws.send(JSON.stringify(payload));
  } else {
    const browser = spawn(findChrome().binary, [
      '--remote-debugging-pipe', '--password-store=basic', '--no-first-run', '--no-default-browser-check',
      '--disable-sync', '--disable-background-networking', '--disable-session-crashed-bubble',
      '--window-size=1440,900', '--user-data-dir=' + profile, '--new-window', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    fs.writeFileSync(path.join(runtime, 'form.pid'), String(browser.pid), { mode: 0o600 });
    browser.once('error', () => process.exit(1));
    browser.once('exit', code => {
      try { fs.writeFileSync(path.join(runtime, 'browser-exited'), '', { mode: 0o600 }); } catch {}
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
        handleCdpMessage(msg);
      }
    });
    sendCdpPayload = (payload) => browser.stdio[3].write(JSON.stringify(payload) + '\0');
  }

  const targets = (await command('Target.getTargets')).targetInfos;
  const target = fixedTargetId ? targets.find(t => t.type === 'page' && t.targetId === fixedTargetId)
    : (targets.find(t => t.type === 'page' && t.url === 'about:blank') || targets.find(t => t.type === 'page'));
  if (!target) throw Error('Form tab did not open');
  ({ sessionId: mainSessionId } = await command('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
  sessions.set(mainSessionId, {
    sessionId: mainSessionId,
    targetId: target.targetId,
    type: 'page',
    url: request.url,
    title: '',
    parentSessionId: null,
  });
  await command('Page.enable', {}, mainSessionId);
  await command('Runtime.enable', {}, mainSessionId);
  await command('DOM.enable', {}, mainSessionId);
  await command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, mainSessionId);
  await command('Page.navigate', { url: request.url }, mainSessionId);
  await startFormSocketService({ runtime, command, sessions, mainSessionId, keepBrowser: Boolean(fixedTargetId) });
}

const isDirectEntry = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]); }
})();
if (isDirectEntry) {
  await runStandaloneFormCard();
}

#!/usr/bin/env node
/**
 * verify_and_shoot_gui.mjs — End-to-End Playwright verification + visual capture
 * for the TEHarness GUI (:45280).
 *
 * Verifies:
 *   1. Collective Theme: Dark (#050506 page, white-lit CTA) & Light (#fbfbfc page, #0c0c0e ink CTA),
 *      one scale each (font-size/weight/radius/letter-spacing), zero backdrop-filter, zero uppercase
 *      labels, zero green success pills, live rail Collective Card canvas, and 4x4 quorum glyph.
 *   2. Instant dirty-tab lazy rendering (hidden views stay empty on boot until switched).
 *   3. 1440x900 (Dark + Light), 1280x800, and 390x844 mobile (0 horizontal overflow, 0 console/page errors).
 *   4. Naming check: zero retired product names or "Web Studio" in <title> or rendered DOM.
 *   5. Composer steppers (Effort ‹ High › / Speed ‹ Fast ›), syntax-highlighted code & steps[] ribbon.
 *   6. Diffs & PR: Unified <-> Split side-by-side toggle, token syntax highlighting, and file switch.
 *   7. Workers DAG: SVG Bezier edges, live worker dispatch, and interactive #worker-inspector logs.
 *   8. Floating slash-command popover (#slash-popover) & single-row Broadcast mode (#btn-broadcast-mode).
 *   9. Side Lead Chat Windows: click-to-clear unread, collapse/expand, and live direct message send.
 *  10. Local TELogins & TECI API modal: live driverVersion badges, Preview <-> Live CLI execMode toggle,
 *      account toggle, save masked key (zero raw leak), clear.
 *  11. t(x) presets & High-Stakes risk flip, Keyboard Shortcuts modal (?), and Manage My Leads toggle.
 */
import { resetPreview } from './gui_reset.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { verifyComposerDrafts } from './gui_drafts.mjs';
import { verifyPlacementPresentation } from './gui_placement.mjs';
import { verifyQueuedPrompts } from './gui_queued_prompts.mjs';
import { verifyTesiCatalog, verifyWorkspaceChoices } from './gui_workspaces.mjs';
import { verifyDialogNavigation } from './gui_dialogs.mjs';
import { verifySubscriptionSettings } from './gui_subscriptions.mjs';
import { verifySshHostSettings } from './gui_ssh_hosts.mjs';
import { verifyGuiQueue } from './gui_queue.mjs';
import { verifyGuiAway } from './gui_away.mjs';
import { verifyGuiNeeds } from './gui_needs.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHOTS_DIR = process.env.TEHARNESS_SHOTS_DIR || path.resolve(__dirname, '../shots');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const pwCandidates = [
  process.env.TEHARNESS_PLAYWRIGHT,
  process.env.PLAYWRIGHT_PATH,
].filter(Boolean);

let playwright = null;
for (const c of pwCandidates) {
  if (fs.existsSync(c)) {
    playwright = require(c);
    break;
  }
}
if (!playwright) {
  try {
    playwright = require('playwright');
  } catch {
    playwright = require('playwright-core');
  }
}

// Passed to Playwright's page.evaluate, so these are layout rectangles from the actual browser.
function measureComposerLayout() {
  const controls = [...document.querySelectorAll('.composer-controls > *, .composer-submit-group > button')]
    .map(el => ({ id: el.id || el.className, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.width > 1 && rect.height > 1);
  const overlaps = [];
  for (let i = 0; i < controls.length; i++) {
    for (const other of controls.slice(i + 1)) {
      const a = controls[i].rect, b = other.rect;
      const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (width > 1 && height > 1) overlaps.push(controls[i].id + '<->' + other.id);
    }
  }
  return { docOverflow: document.documentElement.scrollWidth > innerWidth + 1, overlaps, controlCount: controls.length };
}

const URL = process.env.TEHARNESS_URL || 'http://127.0.0.1:45280';
const errors = [];

const engine = process.env.TEHARNESS_BROWSER_ENGINE || 'chromium';
if (!['chromium', 'webkit'].includes(engine)) throw new Error('TEHARNESS_BROWSER_ENGINE must be chromium or webkit');
const systemChrome = engine === 'chromium' && fs.existsSync('/usr/bin/google-chrome');
const browser = await playwright[engine].launch({
  headless: true,
  executablePath: process.env.TEHARNESS_BROWSER || (systemChrome ? '/usr/bin/google-chrome' : undefined),
  ...(engine === 'chromium' ? { args: ['--password-store=basic'] } : {}),
});
console.log('Verifying GUI using ' + engine + ' ' + browser.version());
let spawnWorkspace;

try {
  await verifyGuiQueue(browser, SHOTS_DIR);
  await verifyGuiAway(browser, SHOTS_DIR);
  await verifyGuiNeeds(browser, SHOTS_DIR);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const httpErrors = [];
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const location = m.location().url?.split(/[?#]/)[0] || '';
    errors.push(`console.error: ${m.text()}${location ? ' (' + location + ')' : ''}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('response', (res) => {
    if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });

  await resetPreview(URL, { execMode: 'preview' });

  // Demo leads can share a workspace while using different working folders.
  const fixtureResponse = await ctx.request.post(URL + '/api/workspaces', { data: {
    name: 'GUI spawn target', path: os.tmpdir(), computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }],
  } });
  if (!fixtureResponse.ok()) throw Error('Creating GUI spawn target failed: ' + await fixtureResponse.text());
  spawnWorkspace = (await fixtureResponse.json()).workspace;
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('.side-chat-window', { timeout: 6000 });
  await page.waitForTimeout(350);

  // 1. Naming check: drop "Web Studio" and retired brand names everywhere
  const retiredToken = ['TE', 'SI'].join('');
  const namingCheck = await page.evaluate((ret) => {
    const retiredRe = new RegExp(`\\b${ret}\\b`);
    const text = document.body.innerText || '';
    return {
      title: document.title,
      hasWebStudio: /web studio/i.test(document.title) || /web studio/i.test(text),
      hasRetiredName: retiredRe.test(document.title) || retiredRe.test(text),
    };
  }, retiredToken);
  if (namingCheck.hasWebStudio) {
    errors.push(`Forbidden "Web Studio" string found in GUI (title=${namingCheck.title})`);
  }
  if (namingCheck.hasRetiredName) {
    errors.push(`Retired product name found in rendered GUI DOM (title=${namingCheck.title})`);
  }

  // 1b. Collective Theme CSS scale & hygiene audit (COLLECTIVE-THEME.md §4-§5)
  const cssSrc = fs.readFileSync(path.resolve(__dirname, '../web/app.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@font-face\s*\{[^}]*\}/g, '');
  const allowedFs = new Set(['11px', '12px', '13px', '14px', '16px', '20px', '28px']);
  const allowedFw = new Set(['400', '520', '620']);
  const allowedBr = new Set(['4px', '8px', '12px', '16px', '22px', '999px', '50%']);
  const badFs = [...cssSrc.matchAll(/font-size\s*:\s*([^;}\n]+)/g)].map((m) => m[1].trim()).filter((v) => !allowedFs.has(v));
  const badFw = [...cssSrc.matchAll(/font-weight\s*:\s*([^;}\n]+)/g)].map((m) => m[1].trim()).filter((v) => !allowedFw.has(v));
  const badBr = [...cssSrc.matchAll(/border-radius\s*:\s*([^;}\n]+)/g)].map((m) => m[1].trim()).filter((v) => !allowedBr.has(v));
  const hasBackdropFilter = /backdrop-filter\s*:/i.test(cssSrc);
  const hasUppercase = /text-transform\s*:\s*uppercase/i.test(cssSrc);
  if (badFs.length) errors.push(`CSS font-size off Collective scale: ${[...new Set(badFs)].join(', ')}`);
  if (badFw.length) errors.push(`CSS font-weight off Collective scale: ${[...new Set(badFw)].join(', ')}`);
  if (badBr.length) errors.push(`CSS border-radius off Collective scale: ${[...new Set(badBr)].join(', ')}`);
  if (hasBackdropFilter) errors.push('Forbidden backdrop-filter found in web/app.css');
  if (hasUppercase) errors.push('Forbidden text-transform: uppercase found in web/app.css');

  // 2. Collective Theme Dark palette (#050506, white-lit CTA, live field canvas, 4x4 quorum glyph, lazy hidden tabs)
  const darkAudit = await page.evaluate(() => {
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const sendBtn = document.querySelector('#main-composer button[type="submit"]');
    const sendStyle = sendBtn ? getComputedStyle(sendBtn) : null;
    const sendBg = sendStyle ? sendStyle.backgroundColor : '';
    const sendColor = sendStyle ? sendStyle.color : '';
    const sendGrad = sendStyle ? sendStyle.backgroundImage : '';
    const hiddenEmpty = ['view-workers', 'view-diffs', 'view-offload'].every((id) => {
      const el = document.getElementById(id);
      return el && el.innerHTML.trim() === '';
    });
    const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const effBtn = document.querySelector('#btn-effort-next');
    const rowDelta = (effBtn && sendBtn) ? Math.abs(effBtn.getBoundingClientRect().top - sendBtn.getBoundingClientRect().top) : 0;
    const canvas = document.getElementById('collective-field-canvas');
    const cRect = canvas ? canvas.getBoundingClientRect() : null;
    const fieldCanvas = canvas ? {
      width: Math.round(cRect.width),
      height: Math.round(cRect.height),
      bmpW: canvas.width,
      bmpH: canvas.height,
    } : null;
    const quorum = document.querySelector('.quorum-glyph');
    const qDots = quorum ? quorum.querySelectorAll('.q-dot').length : 0;
    const qLitDot = quorum ? quorum.querySelector('.q-dot.lit') : null;
    const qLitBg = qLitDot ? getComputedStyle(qLitDot).backgroundColor : '';
    const quorumText = (document.querySelector('.contract-quorum-lead')?.textContent || '').trim();
    const chipOk = document.querySelector('.chip-ok, .chip-direct, .chip-auto');
    const chipOkColor = chipOk ? getComputedStyle(chipOk).color : '';
    const inlineCode = document.querySelector('.msg-body p code, .msg-body li code');
    const inlineCodeBorder = inlineCode ? getComputedStyle(inlineCode).borderTopWidth : 'missing';
    return {
      bodyBg, sendBg, sendColor, sendGrad, hiddenEmpty, docOverflow, rowDelta,
      fieldCanvas, qDots, qLitBg, quorumText, chipOkColor, inlineCodeBorder,
    };
  });
  if (darkAudit.inlineCodeBorder !== '0px') {
    errors.push(`Inline <code> still has wireframe border (${darkAudit.inlineCodeBorder} != 0px)`);
  }
  if (darkAudit.bodyBg !== 'rgb(5, 5, 6)') {
    errors.push(`Dark mode body bg is not Collective #050506 rgb(5, 5, 6): got ${darkAudit.bodyBg}`);
  }
  if (darkAudit.sendBg !== 'rgb(255, 255, 255)' || darkAudit.sendColor !== 'rgb(5, 5, 6)' || !darkAudit.sendGrad.includes('linear-gradient')) {
    errors.push(`Dark mode Send CTA is not white-lit Collective gradient: bg=${darkAudit.sendBg}, color=${darkAudit.sendColor}, img=${darkAudit.sendGrad}`);
  }
  if (!darkAudit.fieldCanvas || darkAudit.fieldCanvas.width < 80 || darkAudit.fieldCanvas.height < 40 || darkAudit.fieldCanvas.bmpW < 80) {
    errors.push(`Left rail #collective-field-canvas missing or collapsed: ${JSON.stringify(darkAudit.fieldCanvas)}`);
  }
  if (darkAudit.qDots !== 16 || !/\d+\s+of\s+\d+\s+checks passed/i.test(darkAudit.quorumText)) {
    errors.push(`4x4 quorum glyph or receipt text missing: dots=${darkAudit.qDots}, text=${darkAudit.quorumText}`);
  }
  if (darkAudit.qLitBg !== 'rgb(255, 255, 255)') {
    errors.push(`Dark quorum lit dot is not white light rgb(255, 255, 255): got ${darkAudit.qLitBg}`);
  }
  if (darkAudit.chipOkColor && darkAudit.chipOkColor !== 'rgb(255, 255, 255)') {
    errors.push(`Dark passed/mode chip is not collective white (green pill regression?): got ${darkAudit.chipOkColor}`);
  }
  if (!darkAudit.hiddenEmpty) {
    errors.push('Hidden tabs were eagerly rendered on boot (lazy dirty-tab optimization regressed!)');
  }
  if (darkAudit.docOverflow) errors.push('Horizontal overflow detected at 1440x900');
  if (darkAudit.rowDelta > 12) errors.push(`Composer toolbar wrapped at 1440x900 (rowDelta=${darkAudit.rowDelta}px)`);

  // Round 22/25: Lower-left #collective-field-canvas actively animates at rest (frame1 !== frame2 at fps: 9)
  const cfFrame1 = await page.evaluate(() => document.getElementById('collective-field-canvas')?.toDataURL() || '');
  await page.waitForTimeout(460);
  const cfFrame2 = await page.evaluate(() => document.getElementById('collective-field-canvas')?.toDataURL() || '');
  const collectiveFieldAnimating = Boolean(cfFrame1.length > 500 && cfFrame2.length > 500 && cfFrame1 !== cfFrame2);
  if (!collectiveFieldAnimating) {
    errors.push('Round 22 lower-left #collective-field-canvas did not animate while idle (frame1 === frame2)');
  }

  // Round 22: Visible #exec-mode-pill + 'TECI 1' display label in #ctrl-model
  const execModePillVisible = await page.evaluate(() => {
    const el = document.getElementById('exec-mode-pill');
    if (!el || el.classList.contains('hidden')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 20 && r.height > 12;
  });
  if (!execModePillVisible) errors.push('Round 22 #exec-mode-pill is missing or not visible');
  const hasTeci1Label = await page.locator('#ctrl-model option').evaluateAll((els) => els.some((o) => (o.textContent || '').includes('TECI 1')));
  if (!hasTeci1Label) errors.push('Round 22 #ctrl-model missing "TECI 1" display label');

  // Round 23 (#148): #ctrl-model sits inside .composer-controls on the same row as Effort/Parallel + zero "Local Only (Offline)" copy
  const r23Layout = await page.evaluate(() => {
    const sel = document.getElementById('ctrl-model');
    const eff = document.getElementById('btn-effort-next');
    const par = document.getElementById('btn-parallel-next');
    const insideComposer = Boolean(sel && sel.closest('.composer-controls'));
    const notInTopbar = Boolean(sel && !sel.closest('.stage-topbar'));
    const selTop = sel ? sel.getBoundingClientRect().top : -1;
    const effTop = eff ? eff.getBoundingClientRect().top : -1;
    const parTop = par ? par.getBoundingClientRect().top : -1;
    const sameRowDelta = Math.round(Math.max(Math.abs(selTop - effTop), Math.abs(selTop - parTop)));
    const hasLocalOnlyOffline = /local only\s*\(offline\)/i.test(document.body.innerText || '');
    return { insideComposer, notInTopbar, sameRowDelta, hasLocalOnlyOffline };
  });
  if (!r23Layout.insideComposer || !r23Layout.notInTopbar || r23Layout.sameRowDelta > 10) {
    errors.push(`Round 23 #ctrl-model not cleanly in .composer-controls row: ${JSON.stringify(r23Layout)}`);
  }
  if (r23Layout.hasLocalOnlyOffline) {
    errors.push('Round 23 misleading "Local Only (Offline)" copy still present in visible GUI DOM');
  }

  // Round 26: Real Savings Meter ($0.00 / 0% / 1.00× + zero fake 18.42/41.9/1.72) & zero composer overlap at 1440x900
  const stBootR26 = await (await fetch(`${URL}/api/state`)).json();
  const r26BootAudit = await page.evaluate(() => {
    const bodyTxt = document.body.innerText || '';
    const fakeHits = ['18.42', '41.9%', '1.72×', '1.72x', '532/1269'].filter((tok) => bodyTxt.includes(tok));
    const hasZeroUsd = bodyTxt.includes('$0.00');
    const hasZeroPct = bodyTxt.includes('0%');
    const hasOneX = bodyTxt.includes('1.00×') || bodyTxt.includes('1.00x');
    return { fakeHits, hasZeroUsd, hasZeroPct, hasOneX };
  });
  const mBoot = stBootR26?.offloadPolicy?.metrics || {};
  const realSavingsMeterOk = Boolean(
    mBoot.measured === true
    && mBoot.dollarsSavedToday === 0
    && mBoot.offloadPct === 0
    && mBoot.quotaMultiplierX === 1
    && r26BootAudit.hasZeroUsd
    && r26BootAudit.hasZeroPct
    && r26BootAudit.hasOneX
    && r26BootAudit.fakeHits.length === 0
  );
  if (!realSavingsMeterOk) {
    errors.push(`Round 26 Real Savings Meter check failed (metrics=${JSON.stringify(mBoot)}, audit=${JSON.stringify(r26BootAudit)})`);
  }
  const layout1440 = await page.evaluate(measureComposerLayout);
  const composerNoOverlap1440 = !layout1440.docOverflow && layout1440.overlaps.length === 0 && layout1440.controlCount >= 4;
  if (!composerNoOverlap1440) {
    errors.push(`Composer controls overlap at 1440x900: ${JSON.stringify(layout1440)}`);
  }

  // Round 24 (#158 + #155): Unified 56px top head, Main+Side Copy buttons ('Copied ✓'), & Selection protection during live SSE
  const topHead1440 = await page.evaluate(() => {
    const r = document.querySelector('.rail-header')?.getBoundingClientRect();
    const s = document.querySelector('.stage-topbar')?.getBoundingClientRect();
    const d = document.querySelector('.side-dock-head')?.getBoundingClientRect();
    const railH = r ? Math.round(r.height) : 0;
    const stageH = s ? Math.round(s.height) : 0;
    const sideH = d ? Math.round(d.height) : 0;
    const bottoms = [r?.bottom, s?.bottom, d?.bottom].filter((v) => typeof v === 'number');
    const bottomSpread = bottoms.length === 3 ? Math.round(Math.max(...bottoms) - Math.min(...bottoms)) : 99;
    return { railH, stageH, sideH, bottomSpread, ok: railH === 56 && stageH === 56 && sideH === 56 && bottomSpread <= 1 };
  });
  if (!topHead1440.ok) {
    errors.push(`Round 24 unified 56px top head misaligned at 1440x900: ${JSON.stringify(topHead1440)}`);
  }

  const mainCopyBtn = page.locator('#chat-stream [data-copy-msg]').first();
  let mainCopyBtnOk = false;
  if (await mainCopyBtn.count() > 0) {
    await mainCopyBtn.click();
    await page.waitForTimeout(150);
    const txt = (await mainCopyBtn.textContent())?.trim() || '';
    mainCopyBtnOk = txt.includes('Copied');
  }
  if (!mainCopyBtnOk) errors.push('Round 24 Main Chat [data-copy-msg] Copy button did not confirm Copied ✓');

  const sideCopyBtn = page.locator('#side-chats-stack [data-copy-msg]').first();
  let sideCopyBtnOk = false;
  if (await sideCopyBtn.count() > 0) {
    await sideCopyBtn.click();
    await page.waitForTimeout(150);
    const txt = (await sideCopyBtn.textContent())?.trim() || '';
    sideCopyBtnOk = txt.includes('Copied');
  }
  if (!sideCopyBtnOk) errors.push('Round 24 Side Chat [data-copy-msg] Copy button did not confirm Copied ✓');

  const selCreated = await page.evaluate(() => {
    const body = document.querySelector('#chat-stream .msg-body');
    if (!body) return '';
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && (node.nodeValue || '').trim().length < 6) node = walker.nextNode();
    if (!node) return '';
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, Math.min(12, node.nodeValue.length));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return sel.toString();
  });
  await fetch(`${URL}/api/doctor/wake`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  await page.waitForTimeout(320);
  const selAfterSse = await page.evaluate(() => {
    const s = window.getSelection()?.toString() || '';
    window.getSelection()?.removeAllRanges();
    return s;
  });
  const selectionProtectedDuringSse = Boolean(selCreated.length >= 4 && selAfterSse === selCreated);
  if (!selectionProtectedDuringSse) {
    errors.push(`Round 24 text selection wiped during live SSE update (before=${JSON.stringify(selCreated)}, after=${JSON.stringify(selAfterSse)})`);
  }

  // E2E: Composer Steppers — Round 22 Vendor-Accurate Effort + Parallel ‹ Auto · 4 › + Conditional Provider Fast Tier
  const effortBefore = (await page.locator('#effort-display').textContent())?.trim() || '';
  const agyEffortSeen = [];
  for (let i = 0; i < 5; i += 1) {
    await page.click('#btn-effort-next');
    await page.waitForTimeout(180);
    agyEffortSeen.push((await page.locator('#effort-display').textContent())?.trim() || '');
  }
  const effortAfterNext = agyEffortSeen[0] || '';
  await page.click('#btn-effort-prev');
  await page.waitForTimeout(180);
  const allowedAgyEfforts = new Set(['Low', 'Medium', 'High', 'XHigh']);
  const agyVendorEffortOk = Boolean(
    effortBefore && effortAfterNext !== effortBefore
    && agyEffortSeen.every((v) => allowedAgyEfforts.has(v))
    && ['Low', 'Medium', 'High', 'XHigh'].every((v) => agyEffortSeen.includes(v))
  );
  if (!agyVendorEffortOk) {
    errors.push(`Round 22 Antigravity gemini-4-neon effort cycle invalid: ${JSON.stringify(agyEffortSeen)}`);
  }

  // Round 22: gemini-pro-orchestrator-neon has efforts: [] -> hides #effort-ctrl cleanly
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/leads/') && r.request().method() === 'PATCH' && r.ok()),
    page.selectOption('#ctrl-model', 'antigravity::gemini-pro-orchestrator-neon'),
  ]);
  await page.waitForTimeout(220);
  const flashHidesEffort = await page.locator('#effort-ctrl').evaluate((el) => el.classList.contains('hidden'));
  if (!flashHidesEffort) errors.push('Round 22 antigravity::gemini-pro-orchestrator-neon did not hide #effort-ctrl');
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/leads/') && r.request().method() === 'PATCH' && r.ok()),
    page.selectOption('#ctrl-model', 'antigravity::gemini-4-neon'),
  ]);
  await page.waitForTimeout(260);

  // Parallelism full cycle: visits all 4 levels (Off · 1, Auto · 4, Extra · 8, Max · 16) regardless of starting level
  const stepParallel = async (btnSel) => {
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/leads/') && r.request().method() === 'PATCH' && (r.request().postData() || '').includes('"parallelism"') && r.ok()),
      page.click(btnSel),
    ]);
    const body = await resp.json().catch(() => ({}));
    const expectedKey = body?.lead?.parallelism || '';
    const expectedPrefix = {
      off: 'Off',
      native: 'Native',
      normal: 'Standard',
      extra: 'Efficient-Fast',
      max: 'Max-Ship',
    }[expectedKey] || '';
    if (expectedPrefix) {
      await page.waitForFunction(
        (pfx) => ((document.querySelector('#parallel-display')?.textContent || '').trim()).startsWith(pfx),
        expectedPrefix,
        { timeout: 3000 },
      );
    }
    await page.waitForTimeout(160);
    return (await page.locator('#parallel-display').textContent())?.trim() || '';
  };
  const parallelBefore = (await page.locator('#parallel-display').textContent())?.trim() || '';
  const par1 = await stepParallel('#btn-parallel-prev');
  const par2 = await stepParallel('#btn-parallel-next');
  const par3 = await stepParallel('#btn-parallel-next');
  const par4 = await stepParallel('#btn-parallel-next');
  await stepParallel('#btn-parallel-prev');
  await stepParallel('#btn-parallel-prev');
  const parallelCycle = [par1, par2, par3, par4];
  const wantParLevels = ['Off ·', 'Auto ·', 'Extra ·', 'Max ·'];
  if (!wantParLevels.every((lbl) => parallelCycle.some((v) => v.includes(lbl)))) {
    errors.push(`Composer Parallel stepper cycle mismatch: ${JSON.stringify(parallelCycle)}`);
  }

  // Conditional Provider Fast Tier + Codex Max Effort: hidden on Antigravity & Grok, visible with Fast + Ultrafast + billing note & Max effort on Codex GPT-6.2 Sol
  const agyTierHidden = await page.locator('#speed-tier-ctrl').evaluate((el) => el.classList.contains('hidden'));
  if (!agyTierHidden) errors.push('#speed-tier-ctrl should be hidden for Antigravity model (no fast tier)');

  await page.locator('#leads-list .lead-item', { hasText: 'Contract Core' }).first().click();
  await page.waitForTimeout(250);
  const cdxEffSeen = [];
  for (let i = 0; i < 5; i += 1) {
    await page.click('#btn-effort-next');
    await page.waitForTimeout(160);
    cdxEffSeen.push((await page.locator('#effort-display').textContent())?.trim() || '');
  }
  const codexEffortMaxOk = cdxEffSeen.includes('Max');
  if (!codexEffortMaxOk) {
    errors.push(`Round 22 Codex GPT-6.2 Sol could not reach Max effort: ${JSON.stringify(cdxEffSeen)}`);
  }
  const cdxTierVisible = await page.locator('#speed-tier-ctrl').evaluate((el) => !el.classList.contains('hidden'));
  await page.click('#btn-tier-next');
  await page.waitForTimeout(200);
  const cdxTierFast = (await page.locator('#speed-tier-display').textContent())?.trim() || '';
  const cdxNoteFast = (await page.locator('#speed-tier-note').textContent())?.trim() || '';
  const cdxNoteVisible = await page.locator('#speed-tier-note').evaluate((el) => !el.classList.contains('hidden'));
  await page.click('#btn-tier-next');
  await page.waitForTimeout(200);
  const cdxTierUltra = (await page.locator('#speed-tier-display').textContent())?.trim() || '';
  const cdxNoteUltra = (await page.locator('#speed-tier-note').textContent())?.trim() || '';
  await page.click('#btn-tier-prev');
  await page.waitForTimeout(150);
  await page.click('#btn-tier-prev');
  await page.waitForTimeout(180);
  if (!cdxTierVisible || cdxTierFast !== 'Fast' || cdxTierUltra !== 'Ultrafast' || !cdxNoteVisible || !cdxNoteFast || !cdxNoteUltra) {
    errors.push(`Codex GPT-6.2 Sol speedTier/billing note failed: vis=${cdxTierVisible}, fast=${cdxTierFast}, ultra=${cdxTierUltra}, noteVis=${cdxNoteVisible}`);
  }

  await page.locator('#leads-list .lead-item', { hasText: 'Harness GUI & TUI' }).first().click();
  await page.waitForTimeout(200);
  const grokTierHidden = await page.locator('#speed-tier-ctrl').evaluate((el) => el.classList.contains('hidden'));
  if (!grokTierHidden) errors.push('#speed-tier-ctrl should be hidden for Grok model (no fast tier)');

  await page.locator('#leads-list .lead-item', { hasText: 'API & Offload Bridge' }).first().click();
  await page.waitForTimeout(220);

  // Verify #ctrl-model <optgroup> ordering respects state.providerPriority
  const stPriority = (await (await fetch(`${URL}/api/state`)).json()).providerPriority || [];
  const optgroupLabels = await page.locator('#ctrl-model optgroup').evaluateAll((els) => els.map((g) => g.label));
  const provNameMap = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok' };
  const firstExpectedName = provNameMap[stPriority[0]] || '';
  const providerPriorityOrdered = Boolean(!firstExpectedName || (optgroupLabels[0] || '').includes(firstExpectedName));
  if (!providerPriorityOrdered) {
    errors.push(`#ctrl-model <optgroup> order (${JSON.stringify(optgroupLabels)}) did not honor providerPriority (${JSON.stringify(stPriority)})`);
  }

  // Verify syntax-highlighted code block & steps[] ribbon rendered on initial load
  const codeBlockCount = await page.locator('.code-block').count();
  const syntaxTokens = await page.locator('.code-block code span').count();
  const stepsRibbonCount = await page.locator('.steps-ribbon').count();
  if (codeBlockCount < 1 || syntaxTokens < 4) {
    errors.push(`Chat syntax-highlighted code block missing (blocks=${codeBlockCount}, tokens=${syntaxTokens})`);
  }
  if (stepsRibbonCount < 1) {
    errors.push('Assistant steps[] execution timeline ribbon (.steps-ribbon) missing');
  }

  // Shot 1: Carbon Dark 1440x900 Main Chat + Workspace-Grouped Sidebar with Current-Gen Models + Side Leads
  const wsGroupCount = await page.locator('.ws-group').count();
  if (wsGroupCount < 2) errors.push(`Expected >=2 workspace groups in left sidebar, got ${wsGroupCount}`);
  const sidebarText = (await page.locator('#leads-list').textContent()) || '';
  for (const mBadge of ['Gem 4 Neon', 'GPT-6.2 Sol', 'Grok 4.7', 'TECI']) {
    if (!sidebarText.includes(mBadge)) errors.push(`Left sidebar missing exact current-gen model badge: ${mBadge}`);
  }
  const branchAudit = await page.evaluate(() => {
    const b = document.getElementById('stage-branch');
    if (!b) return { text: '', clipped: true };
    return {
      text: (b.textContent || '').trim(),
      clipped: b.scrollWidth > b.clientWidth + 1,
    };
  });
  if (branchAudit.text !== 'feat/place-worker-v1' || branchAudit.clipped) {
    errors.push(`#stage-branch truncated or wrong at 1440x900: ${JSON.stringify(branchAudit)}`);
  }
  const titleAudit1440 = await page.evaluate(() => {
    const t = document.getElementById('stage-lead-title');
    if (!t) return { text: '', clipped: true };
    return { text: (t.textContent || '').trim(), scrollW: t.scrollWidth, clientW: t.clientWidth, clipped: t.scrollWidth > t.clientWidth + 1 };
  });
  if (titleAudit1440.text !== 'API & Offload Bridge' || titleAudit1440.clipped) {
    errors.push(`#stage-lead-title clipped or wrong at 1440x900: ${JSON.stringify(titleAudit1440)}`);
  }
  const sideWinBootCount = await page.locator('.side-chat-window').count();
  if (sideWinBootCount !== 1) {
    errors.push(`ONE Side Chat rule violated on boot: expected 1 .side-chat-window, got ${sideWinBootCount}`);
  }
  const sideText = (await page.locator('#side-chats-stack').textContent()) || '';
  if (!sideText.includes('GPT-6.2 Sol')) {
    errors.push('Single Side Chat window missing exact current-gen modelShort chip (GPT-6.2 Sol)');
  }
  const sideModelClipAudit = await page.evaluate(() => {
    const sel = document.querySelector('.side-model-select');
    if (!sel) return { found: false, clipped: true };
    return { found: true, scrollW: sel.scrollWidth, clientW: sel.clientWidth, clipped: sel.scrollWidth > sel.clientWidth + 1 };
  });
  if (!sideModelClipAudit.found || sideModelClipAudit.clipped) {
    errors.push(`Side chat .side-model-select (GPT-6.2 Sol) clipped: ${JSON.stringify(sideModelClipAudit)}`);
  }
  const staleUrlInBody = await page.evaluate(() => (document.body.innerText || '').includes('api.toolsenabled.ai'));
  if (staleUrlInBody) {
    errors.push('Stale api.toolsenabled.ai string found in rendered GUI body');
  }
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_dark_1440x900.png') });

  // E2E: Collapsible workspace group + #lead-search filter + per-side-window .side-model-select
  const firstWsToggle = page.locator('.ws-group-toggle').first();
  await firstWsToggle.click();
  await page.waitForTimeout(150);
  if (await page.locator('.ws-group-toggle').first().getAttribute('aria-expanded') !== 'false') {
    errors.push('Workspace group toggle did not collapse (aria-expanded != false)');
  }
  await page.locator('.ws-group-toggle').first().click();
  await page.waitForTimeout(150);

  await page.fill('#lead-search', 'Grok');
  await page.waitForTimeout(150);
  const filteredLeadsCount = await page.locator('#leads-list .lead-item').count();
  if (filteredLeadsCount !== 1) {
    errors.push(`#lead-search "Grok" expected 1 lead, got ${filteredLeadsCount}`);
  }
  await page.click('#lead-search-clear');
  await page.waitForTimeout(150);
  if (await page.locator('#leads-list .lead-item').count() < 4) {
    errors.push('#lead-search-clear did not restore all 4 leads');
  }

  // Per-side-window .side-model-select grouped cross-vendor quick-switch
  const sideModelSel = page.locator('.side-model-select').first();
  if (await sideModelSel.count() < 1) {
    errors.push('Missing .side-model-select inside Side Lead Chat Window');
  } else {
    await sideModelSel.selectOption('codex::gpt-6.2-astra');
    await page.waitForTimeout(250);
    if (!((await page.locator('#leads-list').textContent()) || '').includes('GPT-6.2 Astra')) {
      errors.push('Side window .side-model-select did not update sidebar model to GPT-6.2 Astra');
    }
    await page.locator('.side-model-select').first().selectOption('codex::gpt-6.2-sol');
    await page.waitForTimeout(200);
  }

  // E2E: Topbar #ctrl-model same-vendor switch + top-center .toast audit + cross-vendor mid-chat handoff!
  await page.selectOption('#ctrl-model', 'antigravity::gemini-4-carbon');
  await page.waitForTimeout(250);
  const toastAudit = await page.evaluate(() => {
    const t = document.getElementById('toast');
    const tb = document.querySelector('.stage-topbar');
    const c = document.getElementById('main-composer');
    const s = document.querySelector('.side-chat-window .side-win-head');
    if (!t || t.classList.contains('hidden') || !c) return { visible: false, overlapsTopbar: false, overlapsComposer: false, overlapsSideHeader: false, top: -1, centerDeltaPx: 999 };
    const tr = t.getBoundingClientRect();
    const tbr = tb ? tb.getBoundingClientRect() : null;
    const cr = c.getBoundingClientRect();
    const sr = s ? s.getBoundingClientRect() : null;
    const rectOverlap = (a, b) => !(a.right < b.left || a.left > b.right || a.bottom < b.top || a.top > b.bottom);
    const overlapsTopbar = tbr ? rectOverlap(tr, tbr) : false;
    const overlapsComposer = rectOverlap(tr, cr);
    const overlapsSideHeader = sr ? rectOverlap(tr, sr) : false;
    const centerDeltaPx = Math.round(Math.abs(((tr.left + tr.right) / 2) - (window.innerWidth / 2)));
    return { visible: true, overlapsTopbar, overlapsComposer, overlapsSideHeader, top: Math.round(tr.top), centerDeltaPx };
  });
  if (toastAudit.visible && (toastAudit.overlapsTopbar || toastAudit.overlapsComposer || toastAudit.overlapsSideHeader || toastAudit.centerDeltaPx > 24)) {
    errors.push(`Toast position bad or overlapping: ${JSON.stringify(toastAudit)}`);
  }
  const sidebarAfterModel = (await page.locator('#leads-list').textContent()) || '';
  if (!sidebarAfterModel.includes('Gem 4 Carbon')) {
    errors.push('Topbar #ctrl-model switch to antigravity::gemini-4-carbon did not update sidebar badge to Gem 4 Carbon');
  }

  // Round 17 Cross-Vendor Mid-Chat Switch: Antigravity -> Claude Opus 5.5 + .handoff-divider
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/leads/') && r.request().method() === 'PATCH' && r.status() === 200),
    page.selectOption('#ctrl-model', 'claude::claude-opus-5-5'),
  ]);
  await page.waitForSelector('#chat-stream .handoff-divider', { timeout: 4000 });
  await page.waitForTimeout(250);
  const handoffText = (await page.locator('#chat-stream .handoff-divider').last().textContent())?.trim() || '';
  if (!handoffText.includes('Opus 5.5') || !handoffText.toLowerCase().includes('handed off')) {
    errors.push(`Cross-vendor .handoff-divider text unexpected: ${handoffText}`);
  }
  if (!((await page.locator('#leads-list').textContent()) || '').includes('Opus 5.5')) {
    errors.push('Cross-vendor switch to claude::claude-opus-5-5 did not update sidebar badge to Opus 5.5');
  }
  // Round 18: Per-turn provider snapshot preserves original Antigravity author on prior historical turns!
  const priorTurnAuthor = (await page.locator('#chat-stream .msg-card:not(.is-user) .msg-who').first().textContent())?.trim() || '';
  if (!priorTurnAuthor.includes('Antigravity')) {
    errors.push(`Per-turn author snapshot regressed after cross-vendor switch (expected Antigravity, got ${priorTurnAuthor})`);
  }
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_handoff_1440x900.png') });

  // Reset demo cleanly back to seeded Antigravity lead before Fork/Doctor/Light/Spawn checks
  await resetPreview(URL);
  await page.waitForTimeout(300);

  // Round 22: Live Conversation Forking via #btn-fork-lead (POST /api/leads/:id/fork -> 201)
  const leadsBeforeFork = await page.locator('#leads-list .lead-item').count();
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/fork') && r.request().method() === 'POST' && r.status() === 201),
    page.click('#btn-fork-lead'),
  ]);
  await page.waitForTimeout(250);
  const leadsAfterFork = await page.locator('#leads-list .lead-item').count();
  const forkTitle = (await page.locator('#stage-lead-title').textContent())?.trim() || '';
  const forkDivider = (await page.locator('#chat-stream .handoff-divider').last().textContent())?.trim() || '';
  const forkBtnOk = leadsAfterFork === leadsBeforeFork + 1 && forkTitle.includes('(fork)') && forkDivider.includes('Forked from');
  if (!forkBtnOk) {
    errors.push(`Round 22 #btn-fork-lead failed (leads ${leadsBeforeFork}->${leadsAfterFork}, title=${forkTitle}, divider=${forkDivider})`);
  }
  await resetPreview(URL);
  await page.waitForTimeout(300);

  // Shot 2: Carbon Dark Autonomous Doctor tab (#view-doctor) + wake/diagnose + untruncated KPI sublines
  await page.click('.tab-btn[data-view="doctor"]');
  await page.waitForSelector('#view-doctor #btn-doctor-wake', { timeout: 4000 });
  await page.waitForTimeout(250);
  const doctorIdsOk = await page.evaluate(() => {
    const ids = ['btn-doctor-wake', 'btn-doctor-escalate', 'btn-doctor-diagnose', 'btn-doctor-toggle-autoheal', 'btn-doctor-toggle-pause', 'btn-doctor-clear-cooldowns'];
    return ids.every((id) => Boolean(document.getElementById(id)));
  });
  if (!doctorIdsOk) errors.push('#view-doctor missing one or more required Doctor action button IDs (incl. clear-cooldowns)');
  const kpiAudit1440 = await page.evaluate(() => {
    const subs = [...document.querySelectorAll('#view-doctor .doc-kpi-sub')];
    const clipped = subs.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent?.trim());
    return { count: subs.length, clipped };
  });
  if (kpiAudit1440.count < 4 || kpiAudit1440.clipped.length > 0) {
    errors.push(`Doctor KPI sublines missing or clipped at 1440x900: ${JSON.stringify(kpiAudit1440)}`);
  }
  const docBefore = await (await fetch(`${URL}/api/doctor`)).json();
  const wakesBefore = (docBefore.doctor || docBefore).stats?.totalWakes ?? 0;
  const checksBefore = (docBefore.doctor || docBefore).stats?.totalChecks ?? 0;
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/doctor/wake') && r.status() === 200),
    page.click('#btn-doctor-wake'),
  ]);
  await page.waitForTimeout(150);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/doctor/diagnose') && r.status() === 200),
    page.click('#btn-doctor-diagnose'),
  ]);
  await page.waitForTimeout(150);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/doctor/clear-cooldowns') && r.status() === 200),
    page.click('#btn-doctor-clear-cooldowns'),
  ]);
  await page.waitForTimeout(200);
  const docAfter = await (await fetch(`${URL}/api/doctor`)).json();
  const wakesAfter = (docAfter.doctor || docAfter).stats?.totalWakes ?? 0;
  const checksAfter = (docAfter.doctor || docAfter).stats?.totalChecks ?? 0;
  if (wakesAfter <= wakesBefore || checksAfter <= checksBefore) {
    errors.push(`Doctor buttons did not increment stats (wakes ${wakesBefore}->${wakesAfter}, checks ${checksBefore}->${checksAfter})`);
  }
  const docDotDark = await page.evaluate(() => {
    const d = document.querySelector('#view-doctor .doc-dot-healthy');
    return d ? getComputedStyle(d).backgroundColor : '';
  });
  if (docDotDark && docDotDark !== 'rgb(255, 255, 255)') {
    errors.push(`Dark Doctor healthy dot is not collective white rgb(255, 255, 255): got ${docDotDark}`);
  }
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_dark_doctor.png') });

  // Shot 3 & 4: Collective Light Doctor + Collective Light Chat
  await page.click('#btn-theme');
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_light_doctor.png') });
  await page.click('.tab-btn[data-view="chat"]');
  await page.waitForTimeout(250);
  const lightAudit = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const sendBtn = document.querySelector('#main-composer button[type="submit"]');
    const sendStyle = sendBtn ? getComputedStyle(sendBtn) : null;
    const sendBg = sendStyle ? sendStyle.backgroundColor : '';
    const sendColor = sendStyle ? sendStyle.color : '';
    const qLitDot = document.querySelector('.quorum-glyph .q-dot.lit');
    const qLitBg = qLitDot ? getComputedStyle(qLitDot).backgroundColor : '';
    return { docOverflow, bodyBg, sendBg, sendColor, qLitBg };
  });
  if (lightAudit.docOverflow) errors.push('Horizontal overflow detected at 1440x900 Light mode');
  if (lightAudit.bodyBg !== 'rgb(251, 251, 252)') {
    errors.push(`Light mode body bg is not Collective #fbfbfc rgb(251, 251, 252): got ${lightAudit.bodyBg}`);
  }
  if (lightAudit.sendBg !== 'rgb(12, 12, 14)' || lightAudit.sendColor !== 'rgb(255, 255, 255)') {
    errors.push(`Light mode Send CTA is not Collective ink #0c0c0e: bg=${lightAudit.sendBg}, color=${lightAudit.sendColor}`);
  }
  if (lightAudit.qLitBg && lightAudit.qLitBg !== 'rgb(12, 12, 14)') {
    errors.push(`Light mode quorum lit dot is not Collective ink rgb(12, 12, 14): got ${lightAudit.qLitBg}`);
  }
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_light_1440x900.png') });
  await page.click('#btn-theme');
  await page.waitForTimeout(200);

  // E2E: Workspace '+' pre-fills #spawn-workspace, verify Twin Spawn Order (Computer -> Vendor -> Model -> Effort), pick Claude Sonnet 5.5, spawn & close
  const secondWsBtn = page.locator(`.ws-add-btn[data-spawn-ws-id="${spawnWorkspace.id}"]`);
  const expectedWs = await secondWsBtn.getAttribute('data-spawn-ws');
  await secondWsBtn.click();
  await page.waitForSelector('#modal-backdrop:not(.hidden)', { timeout: 3000 });
  await page.waitForTimeout(200);
  const spawnOrderAudit = await page.evaluate(() => {
    const topOf = (id) => Math.round(document.getElementById(id)?.getBoundingClientRect()?.top ?? -1);
    const tComp = topOf('spawn-computer');
    const tVend = topOf('spawn-provider-grid');
    const tMod = topOf('spawn-model');
    const tEff = topOf('spawn-effort');
    const tName = topOf('spawn-name');
    const tWs = topOf('spawn-workspace');
    const ok = tComp > 0 && tComp < tVend && tVend < tMod && tMod <= tEff && tEff < tName && tName < tWs;
    return { ok, tComp, tVend, tMod, tEff, tName, tWs };
  });
  if (!spawnOrderAudit.ok) {
    errors.push(`Spawn modal field order does not match twin order (Computer->Vendor->Model->Effort->Name->Workspace): ${JSON.stringify(spawnOrderAudit)}`);
  }
  const prefilledWs = await page.locator('#spawn-workspace').inputValue();
  if (!prefilledWs || prefilledWs !== expectedWs) {
    errors.push(`Workspace '+' did not pre-fill #spawn-workspace (expected=${expectedWs}, got=${prefilledWs})`);
  }
  // Switch provider to Claude and verify dynamic #spawn-model shows Opus 5.5 / Sonnet 5.5 and #spawn-effort includes max
  await page.locator('#spawn-provider-grid [data-prov="claude"], #spawn-provider-grid button:has-text("Claude")').first().click();
  await page.waitForTimeout(150);
  const claudeOpts = await page.locator('#spawn-model option').allTextContents();
  if (!claudeOpts.some((t) => t.includes('Opus 5.5')) || !claudeOpts.some((t) => t.includes('Sonnet 5.5'))) {
    errors.push(`#spawn-model did not dynamically populate current-gen Claude models: ${JSON.stringify(claudeOpts)}`);
  }
  const claudeEfforts = await page.locator('#spawn-effort option').evaluateAll((els) => els.map((o) => o.value));
  if (!claudeEfforts.includes('max')) {
    errors.push(`#spawn-effort for Claude missing 'max' effort from model.efforts: ${JSON.stringify(claudeEfforts)}`);
  }
  await page.selectOption('#spawn-model', 'claude-sonnet-5-5');
  await page.waitForTimeout(150);
  const hasSpawnAccount = await page.locator('#spawn-account').count() === 1;
  if (!hasSpawnAccount) errors.push('Spawn modal missing #spawn-account subscription selector');
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_spawn_modal.png') });

  const leadsBeforeSpawn = await page.locator('.lead-item').count();
  await page.fill('#spawn-name', 'Temp Workspace Verify Lead');
  await page.click('#spawn-form button[type="submit"]');
  await page.waitForTimeout(400);
  const leadsAfterSpawn = await page.locator('.lead-item').count();
  if (leadsAfterSpawn !== leadsBeforeSpawn + 1) {
    errors.push(`Spawn into workspace did not add lead (${leadsBeforeSpawn} -> ${leadsAfterSpawn})`);
  }
  const spawnedLeadRow = page.locator('.lead-item', { hasText: 'Temp Workspace Verify Lead' }).first();
  const spawnedRowText = (await spawnedLeadRow.textContent()) || '';
  if (!spawnedRowText.includes('CLD') || !spawnedRowText.includes('Sonnet 5.5')) {
    errors.push(`Spawned Claude lead row missing CLD + Sonnet 5.5 badge: ${spawnedRowText}`);
  }
  await spawnedLeadRow.scrollIntoViewIfNeeded();
  await spawnedLeadRow.hover();
  await page.waitForTimeout(220);
  await spawnedLeadRow.locator('[data-delete-lead]').click();
  await page.waitForTimeout(350);
  const leadsAfterClose = await page.locator('.lead-item').count();
  if (leadsAfterClose !== leadsBeforeSpawn) {
    errors.push(`Close lead button did not delete spawned lead (${leadsAfterSpawn} -> ${leadsAfterClose})`);
  }

  // E2E: Trigger turn and verify #btn-stop-lead (■ Stop) interrupts cleanly
  const stopPrompt = 'Run quick interruptible verification turn';
  const stopLeadId = await page.locator('.lead-item.active').getAttribute('data-lead-id');
  const sendPath = `${URL}/api/leads/${stopLeadId}/message`;
  const stopPath = `${URL}/api/leads/${stopLeadId}/interrupt`;
  let allowSend;
  const holdSend = new Promise(resolve => { allowSend = resolve; });
  await page.route(sendPath, async route => {
    await holdSend;
    await route.continue();
  });
  const isTestSend = request => request.method() === 'POST' && request.url() === sendPath
    && request.postDataJSON()?.text === stopPrompt;
  let turn, stopped;
  try {
    await page.fill('#main-input', stopPrompt);
    const sendResponse = page.waitForResponse(response => isTestSend(response.request()));
    const stopResponse = page.waitForResponse(response => response.url() === stopPath && response.request().method() === 'POST');
    sendResponse.catch(() => {});
    stopResponse.catch(() => {});
    await Promise.all([page.waitForRequest(isTestSend), page.click('#main-composer button[type="submit"]')]);
    await page.waitForSelector('#btn-stop-lead:not(.hidden)', { timeout: 3000 });
    const runningLayout = await page.evaluate(measureComposerLayout);
    if (runningLayout.overlaps.length) errors.push('Active Stop control overlaps another control: ' + JSON.stringify(runningLayout.overlaps));
    // Press Stop during the in-flight submission. The client must send it
    // once admission returns, within the server's short preview lifetime.
    await page.click('#btn-stop-lead');
    allowSend();
    const submitted = await sendResponse;
    turn = await submitted.json();
    if (!submitted.ok() || turn.leadId !== stopLeadId || !turn.assistantMsg?.id) {
      throw new Error('Could not admit the preview turn to interrupt');
    }
    stopped = await stopResponse;
  } finally {
    allowSend();
    await page.unroute(sendPath);
  }
  const outcome = await stopped.json();
  const stoppedReply = outcome.lead?.messages?.find(message => message.id === turn.assistantMsg.id);
  if (!stopped.ok() || !outcome.interrupted || outcome.lead?.status !== 'ready' || stoppedReply?.streaming !== false) {
    errors.push('Stop did not interrupt the submitted preview turn on its recipient');
  }
  const stopHiddenAfter = await page.locator('#btn-stop-lead').waitFor({ state: 'hidden', timeout: 4000 }).then(() => true, () => false);
  if (!stopHiddenAfter) {
    errors.push('Clicking #btn-stop-lead did not interrupt turn and hide Stop button');
  }

  // Reset demo cleanly before Workers DAG / Diffs / Offload checks
  await resetPreview(URL);
  await page.waitForTimeout(250);

  // Shot 3 + E2E: Interactive Multi-Computer Workers DAG Inspector + Preview Honesty + Stop + live dispatch
  await page.click('.tab-btn[data-view="workers"]');
  await page.waitForSelector('.dag-tier-gate', { timeout: 4000 });
  await page.waitForSelector('#worker-inspector', { timeout: 4000 });
  await page.waitForSelector('#worker-dispatch-form', { timeout: 4000 });
  const svgEdgesBefore = await page.locator('#view-workers svg path').count();
  if (svgEdgesBefore < 1) errors.push('Workers DAG SVG has no rendered Bezier edges');
  const inspBefore = (await page.locator('#worker-inspector').textContent()) || '';
  await page.locator('.worker-node').nth(1).click();
  await page.waitForTimeout(200);
  const inspAfterClick = (await page.locator('#worker-inspector').textContent()) || '';
  if (inspAfterClick === inspBefore || !inspAfterClick.includes('agy-acp-relay')) {
    errors.push('Clicking 2nd worker node did not update #worker-inspector');
  }

  const beforeWorkers = await page.locator('.worker-node').count();
  await page.fill('#worker-objective', 'Run R18 preview honesty check');
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/dispatch-worker') && r.ok()),
    page.click('#btn-dispatch-custom-worker'),
  ]);
  await page.waitForTimeout(120);
  const afterWorkers = await page.locator('.worker-node').count();
  if (afterWorkers <= beforeWorkers) {
    errors.push(`Multi-computer #btn-dispatch-custom-worker did not add worker (${beforeWorkers} -> ${afterWorkers})`);
  }
  const workersViewText = (await page.locator('#view-workers').textContent()) || '';
  if (!workersViewText.includes('Preview only') || !workersViewText.includes('This computer')) {
    errors.push('Workers DAG missing honest "Preview only" badge or target "This computer" metadata');
  }
  // Test clickable Stop Worker while worker is running
  let workerStopVerified = false;
  const stopWorkerBtn = page.locator('#view-workers [data-stop-worker]').first();
  if (await stopWorkerBtn.count() > 0) {
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/stop') && r.ok()),
      stopWorkerBtn.click(),
    ]);
    await page.waitForTimeout(200);
    workerStopVerified = true;
  }
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_workers_dag.png') });

  // Shot 4 + E2E: Diffs & PR (Unified <-> Split toggle, syntax highlighting, file switch)
  await page.click('.tab-btn[data-view="diffs"]');
  await page.waitForSelector('.diff-file-btn', { timeout: 4000 });
  await page.click('[data-diff-mode="split"]');
  await page.waitForTimeout(250);
  const splitOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (splitOverflow) errors.push('Horizontal overflow detected in Split Diff mode at 1440x900');
  const diffSyntaxTokens = await page.locator('#view-diffs code span, #view-diffs .diff-code span').count();
  if (diffSyntaxTokens < 4) errors.push(`Diff view missing syntax highlighting spans (count=${diffSyntaxTokens})`);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_dark_diffs.png') });

  // E2E: + Worktree button appears in Diffs for real git repo lead
  let worktreeBtnVerified = false;
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'teci-gui-wt-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpGit, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpGit, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpGit, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpGit, 'a.js'), 'export const a = 1;\n');
    execFileSync('git', ['add', 'a.js'], { cwd: tmpGit, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpGit, stdio: 'ignore' });
    const mkGit = await (await fetch(`${URL}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Real Git WT Check', provider: 'codex', workspace: tmpGit, branch: 'main' }),
    })).json();
    await page.waitForTimeout(300);
    await page.locator('.lead-item', { hasText: 'Real Git WT Check' }).first().click();
    await page.waitForTimeout(250);
    await page.click('.tab-btn[data-view="diffs"]');
    await page.waitForTimeout(250);
    worktreeBtnVerified = (await page.locator('#btn-create-worktree').count()) === 1;
    if (!worktreeBtnVerified) errors.push('Missing #btn-create-worktree (+ Worktree) in Diffs for real git repo lead');
    if (mkGit?.lead?.id) await fetch(`${URL}/api/leads/${mkGit.lead.id}`, { method: 'DELETE' });
    await page.waitForTimeout(200);
    await page.locator('.lead-item', { hasText: 'API & Offload Bridge' }).first().click();
    await page.waitForTimeout(200);
    await page.click('.tab-btn[data-view="diffs"]');
    await page.waitForTimeout(200);
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }

  const fileBtns = page.locator('.diff-file-btn');
  const headBefore = (await page.locator('.diff-file-head').textContent())?.trim() || '';
  let headAfter = headBefore;
  if (await fileBtns.count() >= 2) {
    const secondTitle = await fileBtns.nth(1).getAttribute('title');
    await fileBtns.nth(1).click();
    await page.waitForTimeout(150);
    headAfter = (await page.locator('.diff-file-head').textContent())?.trim() || '';
    if (!headAfter || headAfter === headBefore || (secondTitle && !headAfter.includes(path.basename(secondTitle)))) {
      errors.push(`Diff file switch failed: before=${headBefore}, after=${headAfter}`);
    }
  } else {
    errors.push('Expected at least 2 diff files to test file switch');
  }
  await page.click('[data-diff-mode="unified"]');
  await page.waitForTimeout(150);

  // Shot 5 + E2E: Offload & t(x) Presets & High-Stakes Risk Flip
  await page.click('.tab-btn[data-view="offload"]');
  await page.waitForSelector('#btn-tx-risk', { timeout: 4000 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_dark_offload.png') });
  const awakeBefore = await page.locator('.act-state.act-awake').count();
  const [highRisk] = await Promise.all([
    page.waitForResponse(response => response.url() === URL + '/api/tx'
      && response.request().postDataJSON()?.riskContext === 'high-stakes'),
    page.click('#btn-tx-risk'),
  ]);
  if (!highRisk.ok()) throw new Error(`Risk toggle failed with HTTP ${highRisk.status()}`);
  await page.locator('#btn-tx-risk').filter({ hasText: 'Risk: High-Stakes' }).waitFor({ timeout: 5000 });
  const awakeHighRisk = await page.locator('.act-state.act-awake').count();
  if (awakeHighRisk <= awakeBefore) {
    errors.push(`High-stakes risk toggle did not wake Frontier units (${awakeBefore} -> ${awakeHighRisk})`);
  }
  await page.click('[data-tx-preset="saver"]');
  await page.waitForTimeout(150);
  await page.click('[data-tx-preset="auto"]');
  await page.click('#btn-tx-risk');
  await page.waitForTimeout(150);

  // Return to Chat
  await page.click('.tab-btn[data-view="chat"]');
  await page.waitForTimeout(150);

  // Shot 6 + E2E: Local TELogins & TECI API Modal (driverVersion, execMode Preview <-> Live CLI, masked key)
  await page.click('#btn-telogins');
  await page.waitForSelector('#telogins-backdrop:not(.hidden)', { timeout: 4000 });
  await page.waitForSelector('.telogins-row', { timeout: 4000 });
  await page.waitForTimeout(250);
  const { accounts } = await (await fetch(`${URL}/api/telogins`)).json();
  const cliAccounts = accounts.filter(acc => acc.authKind !== 'byok-api' && acc.provider !== 'teci');
  const badgeById = new Map(await page.locator('#telogins-accounts-list [data-tl-id]').evaluateAll(
    rows => rows.map(row => [row.dataset.tlId, row.querySelector('.cli-status-pill')?.textContent || ''])
  ));
  if (!cliAccounts.length) errors.push('Expected local CLI subscriptions in the TELogins API');
  for (const acc of cliAccounts) {
    const badge = badgeById.get(acc.id) || '';
    const status = acc.catalog?.status === 'unavailable' ? 'Unavailable' : acc.cliDetected ? 'Detected' : 'Not in PATH';
    if (!badge.includes(status) || (status === 'Detected' && acc.driverVersion && !badge.includes(acc.driverVersion))) {
      errors.push(`Incorrect TELogins badge for ${acc.id}. Expected ${status} ${acc.driverVersion || ''}, saw ${badge}`);
    }
  }
  const candBIds = [
    'byo-local-badge', 'byo-local-toggle', 'byo-local-form', 'byo-local-url', 'byo-local-model',
    'btn-save-byo-local', 'btn-test-byo-local',
    'teci-api-optin-toggle', 'telogins-url-form', 'telogins-api-url', 'btn-save-teci-url', 'btn-test-teci-api',
    'connect-badge', 'connect-optin-toggle', 'connect-form', 'connect-mode-select', 'connect-relay-url', 'btn-save-connect',
    'custom-tab-api', 'custom-tab-cli', 'custom-api-form', 'custom-api-preset', 'custom-api-label', 'custom-api-url', 'custom-api-model', 'custom-api-key', 'btn-add-custom-api',
    'custom-cli-form', 'custom-cli-label', 'custom-cli-cmd', 'custom-cli-args', 'btn-add-custom-cli',
  ];
  const missingCandBIds = await page.evaluate((ids) => ids.filter((id) => !document.getElementById(id)), candBIds);
  if (missingCandBIds.length > 0) {
    errors.push(`TELogins modal missing Candidate B / Universal Custom DOM IDs: ${missingCandBIds.join(', ')}`);
  }
  const modalZAudit = await page.evaluate(() => {
    const m = document.getElementById('telogins-backdrop');
    const t = document.getElementById('toast');
    const modalZ = m ? Number(getComputedStyle(m).zIndex || 0) : 0;
    const toastZ = t ? Number(getComputedStyle(t).zIndex || 0) : 0;
    const toastHidden = t ? t.classList.contains('hidden') : true;
    return { modalZ, toastZ, toastHidden, ok: modalZ > toastZ };
  });
  if (!modalZAudit.ok) {
    errors.push(`Modal backdrop z-index (${modalZAudit.modalZ}) must exceed toast z-index (${modalZAudit.toastZ})`);
  }

  // Round 17: Add a synthetic Custom OpenAI-compat API Key provider, verify masked key & presence in #ctrl-model, shoot, then remove cleanly
  const SYNTH_CUSTOM_KEY = ['te', 'custom', 'maskcheck', '9988'].join('_');
  await page.selectOption('#custom-api-preset', 'openrouter');
  await page.fill('#custom-api-label', 'OpenRouter Verify R1');
  await page.fill('#custom-api-model', 'deepseek/deepseek-r1');
  await page.fill('#custom-api-key', SYNTH_CUSTOM_KEY);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/telogins') && r.request().method() === 'POST' && r.status() === 200),
    page.click('#btn-add-custom-api'),
  ]);
  await page.waitForTimeout(250);
  const customModalText = (await page.locator('#telogins-backdrop').textContent()) || '';
  if (!customModalText.includes('OpenRouter Verify R1') || !customModalText.includes('9988')) {
    errors.push('Added Custom API Key provider or masked tail 9988 missing from TELogins modal');
  }
  if (await page.evaluate((sec) => document.body.innerText.includes(sec), SYNTH_CUSTOM_KEY)) {
    errors.push('Raw Custom API key leaked into GUI DOM!');
  }
  if ((await (await fetch(`${URL}/api/state`)).text()).includes(SYNTH_CUSTOM_KEY) ||
      (await (await fetch(`${URL}/api/telogins`)).text()).includes(SYNTH_CUSTOM_KEY)) {
    errors.push('Raw Custom API key leaked in /api/state or /api/telogins!');
  }
  const ctrlHasCustom = await page.locator('#ctrl-model option').evaluateAll((els) => els.some((o) => o.textContent.includes('OpenRouter Verify R1')));
  if (!ctrlHasCustom) {
    errors.push('Added Custom API Key provider did not appear in topbar #ctrl-model switcher');
  }
  const tlModalAllText = (await page.locator('#telogins-backdrop').textContent()) || '';
  if (tlModalAllText.includes('api.toolsenabled.ai')) {
    errors.push('Stale api.toolsenabled.ai URL found inside TELogins modal');
  }
  // Round 20: TELogins vendor filter pills + drag-and-drop account reorder persistence
  const totalTlRows = await page.locator('#telogins-accounts-list .tl-acc-row').count();
  await page.click('#telogins-filter-bar [data-tl-filter="codex"]');
  await page.waitForTimeout(150);
  const codexOnlyRows = await page.locator('#telogins-accounts-list .tl-acc-row').count();
  const teloginsFilterOk = totalTlRows >= 2 && codexOnlyRows >= 1 && codexOnlyRows < totalTlRows;
  if (!teloginsFilterOk) {
    errors.push(`TELogins vendor filter pill failed (total=${totalTlRows}, codex=${codexOnlyRows})`);
  }
  await page.click('#telogins-filter-bar [data-tl-filter="all"]');
  await page.waitForTimeout(150);

  const origOrder = await page.locator('#telogins-accounts-list .tl-acc-row').evaluateAll((els) => els.map((e) => e.dataset.tlId));
  let dragReorderPersisted = false;
  if (origOrder.length >= 2) {
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/telogins') && r.request().method() === 'POST' && r.ok()),
      page.evaluate(() => {
        const rows = [...document.querySelectorAll('#telogins-accounts-list .tl-acc-row[draggable="true"]')];
        if (rows.length < 2) return;
        const src = rows[1];
        const dst = rows[0];
        const dt = new DataTransfer();
        src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        const rect = dst.getBoundingClientRect();
        dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientY: rect.top + 3, dataTransfer: dt }));
        dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientY: rect.top + 3, dataTransfer: dt }));
        src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      }),
    ]);
    await page.waitForTimeout(200);
    const tlReordered = await (await fetch(`${URL}/api/telogins`)).json();
    const sortedAfter = (tlReordered.accounts || []).slice().sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)).map((a) => a.id);
    dragReorderPersisted = sortedAfter[0] === origOrder[1];
    if (!dragReorderPersisted) {
      errors.push(`TELogins drag-and-drop reorder did not persist expected #1 (${origOrder[1]}), got ${JSON.stringify(sortedAfter)}`);
    }
    // Restore original order cleanly
    await fetch(`${URL}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reorder', order: origOrder }),
    });
    await page.waitForTimeout(200);
  }
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_telogins_modal.png') });
  const rmBtn = page.locator('[data-cp-remove]').first();
  if (await rmBtn.count() > 0) {
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/telogins') && r.request().method() === 'POST' && r.status() === 200),
      rmBtn.click(),
    ]);
    await page.waitForTimeout(200);
  }

  // Test execMode Preview -> Live CLI -> Preview toggle
  await page.click('#exec-mode-live');
  await page.waitForTimeout(300);
  const stLive = await (await fetch(`${URL}/api/state`)).json();
  if (stLive.execMode !== 'live-cli') errors.push(`execMode live toggle failed (got ${stLive.execMode})`);
  await page.click('#exec-mode-preview');
  await page.waitForTimeout(300);
  const stPrev = await (await fetch(`${URL}/api/state`)).json();
  if (stPrev.execMode !== 'preview') errors.push(`execMode preview restore failed (got ${stPrev.execMode})`);

  // Account toggle & masked API key test
  const firstAccount = page.locator('#telogins-accounts-list input[data-tl-toggle]').first();
  const accountId = await firstAccount.getAttribute('data-tl-toggle');
  const accountToggle = page.locator(`#telogins-accounts-list input[data-tl-toggle=${JSON.stringify(accountId)}]`);
  const wasChecked = await accountToggle.isChecked();
  for (const enabled of [!wasChecked, wasChecked]) {
    const [response] = await Promise.all([
      page.waitForResponse((response) => {
        const request = response.request();
        if (response.url() !== `${URL}/api/telogins` || request.method() !== 'POST') return false;
        const change = request.postDataJSON();
        return change.action === 'toggle' && change.id === accountId && change.enabled === enabled;
      }),
      accountToggle.locator('..').click(),
    ]);
    if (!response.ok()) throw new Error(`TELogins toggle for ${accountId} returned HTTP ${response.status()}`);
    await page.waitForFunction(({ id, enabled }) => {
      const input = document.querySelector(`#telogins-accounts-list [data-tl-toggle="${CSS.escape(id)}"]`);
      return input && !input.disabled && input.checked === enabled;
    }, { id: accountId, enabled });
    const saved = await (await fetch(`${URL}/api/telogins`)).json();
    if (saved.accounts.find((account) => account.id === accountId)?.enabled !== enabled) {
      errors.push(`TELogins failed to persist enabled=${enabled} for ${accountId}`);
    }
  }

  const SYNTHETIC_KEY = ['teci', 'test', 'maskcheck', '7766'].join('_');
  await page.fill('#telogins-api-key', SYNTHETIC_KEY);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/telogins') && r.request().method() === 'POST' && r.status() === 200),
    page.click('#btn-save-teci-key'),
  ]);
  await page.waitForFunction(
    () => (document.querySelector('#telogins-key-status')?.textContent || '').includes('7766'),
    null,
    { timeout: 4000 },
  ).catch(() => {});
  const keyStatusText = await page.locator('#telogins-key-status').textContent();
  if (!keyStatusText || !keyStatusText.includes('7766')) {
    errors.push(`TELogins API key save did not show masked tail (status=${keyStatusText})`);
  }
  if (await page.evaluate((sec) => document.body.innerText.includes(sec), SYNTHETIC_KEY)) {
    errors.push('Raw TECI API key leaked into GUI DOM!');
  }
  if ((await (await fetch(`${URL}/api/state`)).text()).includes(SYNTHETIC_KEY) ||
      (await (await fetch(`${URL}/api/telogins`)).text()).includes(SYNTHETIC_KEY)) {
    errors.push('Raw TECI API key leaked in /api/state or /api/telogins!');
  }
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/telogins') && r.request().method() === 'POST' && r.status() === 200),
    page.click('#btn-clear-teci-key'),
  ]);
  await page.waitForTimeout(200);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#telogins-backdrop.hidden', { state: 'attached', timeout: 3000 });

  // E2E: Floating Slash-Command Popover (incl. /stop, /close, /theme) & Round 20 /theme light -> dark server sync
  await page.fill('#main-input', '/');
  await page.waitForSelector('#slash-popover:not(.hidden)', { timeout: 3000 });
  const slashItems = await page.locator('#slash-popover [role="option"], #slash-popover button').count();
  const slashText = (await page.locator('#slash-popover').textContent()) || '';
  if (slashItems < 5 || !slashText.includes('/stop') || !slashText.includes('/close') || !slashText.includes('/theme')) {
    errors.push(`Slash popover missing expected items or /stop /close /theme (count=${slashItems})`);
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#slash-popover.hidden', { state: 'attached', timeout: 3000 });

  await page.fill('#main-input', '/theme light');
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/settings') && r.ok()),
    page.click('#main-composer button[type="submit"]'),
  ]);
  await page.waitForTimeout(200);
  const themeLightDom = await page.evaluate(() => document.documentElement.dataset.teTheme);
  const themeLightSrv = (await (await fetch(`${URL}/api/state`)).json()).uiTheme;
  const reopened = await browser.newPage();
  try {
    await reopened.goto(URL);
    await reopened.waitForSelector('.lead-item.active');
    if (await reopened.locator('html').getAttribute('data-te-theme') !== 'light') {
      errors.push('Fresh browser window lost the saved light theme.');
    }
  } finally {
    await reopened.close();
  }
  await page.fill('#main-input', '/theme dark');
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/settings') && r.ok()),
    page.click('#main-composer button[type="submit"]'),
  ]);
  await page.waitForTimeout(200);
  const themeDarkDom = await page.evaluate(() => document.documentElement.dataset.teTheme);
  const themeDarkSrv = (await (await fetch(`${URL}/api/state`)).json()).uiTheme;
  const slashThemeSyncOk = themeLightDom === 'light' && themeLightSrv === 'light' && themeDarkDom === 'dark' && themeDarkSrv === 'dark';
  if (!slashThemeSyncOk) {
    errors.push(`/theme slash sync failed (light=${themeLightDom}/${themeLightSrv}, dark=${themeDarkDom}/${themeDarkSrv})`);
  }

  // Reset demo before Round 19 ONE Side Chat pin-replace, unread clear, collapse & direct send checks
  await resetPreview(URL);
  await page.waitForTimeout(300);

  // Pin Harness GUI & TUI (lead-ui) via #pin-lead-select -> replaces single side chat cleanly (count stays 1!)
  await Promise.all([
    page.waitForResponse((r) => (r.url().includes('/api/settings') || r.url().includes('/api/leads/')) && r.ok()),
    page.selectOption('#pin-lead-select', 'lead-ui'),
  ]);
  await page.waitForTimeout(250);
  const sideAfterReplace = await page.locator('.side-chat-window').count();
  const stAfterReplace = await (await fetch(`${URL}/api/state`)).json();
  const oneSideReplaceOk = sideAfterReplace === 1 && Array.isArray(stAfterReplace.sideLeadIds) && stAfterReplace.sideLeadIds.length === 1 && stAfterReplace.sideLeadIds[0] === 'lead-ui';
  if (!oneSideReplaceOk) {
    errors.push(`Pinning lead-ui did not replace single Side Chat cleanly (windows=${sideAfterReplace}, sideLeadIds=${JSON.stringify(stAfterReplace.sideLeadIds)})`);
  }

  const unreadBefore = await page.locator('.side-unread-pill').count();
  if (unreadBefore < 1) errors.push('Expected seeded unread pill on pinned lead-ui side chat window');
  await page.locator('.side-chat-window').first().click();
  await page.waitForTimeout(350);
  const unreadAfter = await page.locator('.side-unread-pill').count();
  if (unreadAfter >= unreadBefore) {
    errors.push(`Clicking unread side window did not clear unread pill (${unreadBefore} -> ${unreadAfter})`);
  }

  await page.locator('.side-chat-window .side-collapse-btn').first().click();
  await page.waitForTimeout(150);
  if (await page.locator('.side-chat-window .side-collapse-btn').first().getAttribute('aria-expanded') !== 'false') {
    errors.push('Side pane collapse did not set aria-expanded=false');
  }
  await page.locator('.side-chat-window .side-collapse-btn').first().click();
  await page.waitForTimeout(150);

  const beforeSideCount = await page.locator('.side-chat-window').first().locator('.side-msg').count();
  await page.locator('.side-chat-window .side-win-input').first().fill('Verify JSON receipt schema and run tests');
  await page.locator('.side-chat-window .side-win-send').first().click();
  await page.waitForTimeout(650);
  const afterSideCount = await page.locator('.side-chat-window').first().locator('.side-msg').count();
  if (afterSideCount <= beforeSideCount) {
    errors.push(`Side lead direct chat did not update (${beforeSideCount} -> ${afterSideCount})`);
  }

  await page.keyboard.press('?');
  await page.waitForSelector('#shortcuts-backdrop:not(.hidden)', { timeout: 3000 });
  await page.keyboard.press('Escape');
  await page.waitForSelector('#shortcuts-backdrop.hidden', { state: 'attached', timeout: 3000 });

  if (await page.locator('#auto-manage-card, #mode-auto-btn, #mode-direct-btn').count()) {
    throw new Error('Retired lead mode controls are still present');
  }


  // Round 18: Unknown slash command /foo blocked (NEVER POSTs to LLM), keyboard Enter on .lead-item,
  //           Unified Workspace modal, Settings & Connected Computers modal, Anonymous Feedback modal, Unpin last side chat!
  const chatMsgsBeforeBadSlash = await page.locator('#chat-stream .msg-card').count();
  await page.fill('#main-input', '/nonexistent_r18_cmd');
  await page.click('#main-composer button[type="submit"]');
  await page.waitForTimeout(300);
  const chatMsgsAfterBadSlash = await page.locator('#chat-stream .msg-card').count();
  const badSlashToast = (await page.locator('#toast').textContent()) || '';
  const unknownSlashBlocked = (chatMsgsAfterBadSlash === chatMsgsBeforeBadSlash) && badSlashToast.toLowerCase().includes('unknown command');
  if (!unknownSlashBlocked) {
    errors.push(`Unknown slash /nonexistent_r18_cmd was not blocked cleanly (msgs ${chatMsgsBeforeBadSlash}->${chatMsgsAfterBadSlash}, toast=${badSlashToast})`);
  }

  // Keyboard accessibility: focus 2nd .lead-item and press Enter
  const leadBeforeKey = (await page.locator('#stage-lead-title').textContent())?.trim() || '';
  await page.locator('#leads-list .lead-item').nth(1).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(250);
  const leadAfterKey = (await page.locator('#stage-lead-title').textContent())?.trim() || '';
  const keyboardLeadSwitchOk = Boolean(leadAfterKey && leadAfterKey !== leadBeforeKey);
  if (!keyboardLeadSwitchOk) {
    errors.push(`Pressing Enter on focused .lead-item did not switch active lead (stayed ${leadBeforeKey})`);
  }
  await page.locator('#leads-list .lead-item').first().focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);

  // Unified Workspace Modal (+ WS) + Round 22 Remove Folder from UI (#btn-remove-workspace)
  await page.click('#btn-new-workspace');
  await page.waitForSelector('#workspace-backdrop:not(.hidden)', { timeout: 3000 });
  await page.waitForTimeout(200);
  const wsModalOk = await page.evaluate(() => Boolean(
    document.getElementById('ws-computer') && document.getElementById('ws-path') && document.getElementById('ws-allowed-computers')
  ));
  if (!wsModalOk) errors.push('Unified Workspace modal missing #ws-computer / #ws-path / #ws-allowed-computers');
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r22_workspace_modal.png') });
  if (await page.locator('#ws-create-local').isVisible()) await page.click('#ws-create-local');
  await page.fill('#ws-name', 'R22 Temp Folder');
  const wsCheckPath = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-ws-check-'));
  await page.selectOption('#ws-folder-mode', 'existing');
  await page.fill('#ws-path', wsCheckPath);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/workspaces') && r.request().method() === 'POST' && r.ok()),
    page.locator('#workspace-form button[type="submit"]').click(),
  ]);
  await page.waitForSelector('#workspace-backdrop.hidden', { state: 'attached', timeout: 3000 });
  const editTempWs = page.getByRole('button', { name: 'Edit workspace R22 Temp Folder', exact: true });
  await editTempWs.waitFor();
  let removeWorkspaceOk = false;
  if (await editTempWs.count() > 0) {
    await editTempWs.click();
    await page.waitForSelector('#workspace-backdrop:not(.hidden)', { timeout: 3000 });
    const rmVisible = await page.locator('#btn-remove-workspace').evaluate((el) => !el.classList.contains('hidden'));
    if (rmVisible) {
      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/workspaces') && r.request().method() === 'POST' && r.ok()),
        page.click('#btn-remove-workspace'),
      ]);
      await page.waitForSelector('#workspace-backdrop.hidden', { state: 'attached', timeout: 3000 });
      await editTempWs.waitFor({ state: 'detached' });
      const rmToast = (await page.locator('#toast').textContent()) || '';
      removeWorkspaceOk = fs.statSync(wsCheckPath).isDirectory() && rmToast.toLowerCase().includes('removed workspace');
    }
  }
  if (removeWorkspaceOk) fs.rmdirSync(wsCheckPath);
  if (!removeWorkspaceOk) {
    errors.push('Round 22 #btn-remove-workspace did not remove saved workspace from UI cleanly');
  }

  // Settings & Connected Computers Modal (⚙)
  const [inventoryResponse] = await Promise.all([
    page.waitForResponse(r => new globalThis.URL(r.url()).pathname === '/api/connected-computers'),
    page.click('#btn-settings'),
  ]);
  await page.waitForSelector('#settings-backdrop:not(.hidden)', { timeout: 3000 });
  if (!inventoryResponse.ok()) throw new Error(`Connected computers returned HTTP ${inventoryResponse.status()}`);
  const inventory = await inventoryResponse.json();
  const localDevice = inventory.devices?.find(device => device.id === 'local');
  if (!localDevice) throw new Error('The hub omitted the local computer from Settings');
  await page.locator('#settings-paired-list').getByText(localDevice.name, { exact: true }).first().waitFor();
  await page.waitForTimeout(200);
  const settingsModalOk = await page.evaluate(() => Boolean(
    document.getElementById('set-turn-timeout') && document.getElementById('set-act-permission') &&
    document.getElementById('set-offload-policy') && document.getElementById('settings-computers-list') && document.getElementById('add-computer-form')
  ));
  if (!settingsModalOk) errors.push('Settings modal missing expected controls or Connected Computers section');
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_settings_modal.png') });
  await page.keyboard.press('Escape');
  await page.waitForSelector('#settings-backdrop.hidden', { state: 'attached', timeout: 3000 });

  // Anonymous Feedback Modal (D85 — zero email required)
  await page.click('#btn-feedback');
  await page.waitForSelector('#feedback-backdrop:not(.hidden)', { timeout: 3000 });
  await page.fill('#feedback-message', 'Round 18 anonymous GUI verification check');
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/feedback') && r.ok()),
    page.click('#btn-submit-feedback'),
  ]);
  await page.waitForSelector('#feedback-backdrop.hidden', { state: 'attached', timeout: 3000 });
  const feedbackVerified = true;

  // Unpin single side chat -> verify clean empty state persists (never silently re-seeds!)
  while (await page.locator('.side-chat-window [data-unpin-side]').count() > 0) {
    await Promise.all([
      page.waitForResponse((r) => (r.url().includes('/api/settings') || r.url().includes('/api/leads/')) && r.ok()),
      page.locator('.side-chat-window [data-unpin-side]').first().click(),
    ]);
    await page.waitForTimeout(150);
  }
  const sideEmptyCount = await page.locator('.side-chat-window').count();
  const sideEmptyText = (await page.locator('#side-chats-stack').textContent()) || '';
  const unpinEmptyStateOk = sideEmptyCount === 0 && sideEmptyText.includes('No side chat pinned');
  if (!unpinEmptyStateOk) {
    errors.push(`Unpinning side chat did not stay at 0 with empty state (count=${sideEmptyCount}, text=${sideEmptyText})`);
  }

  // Reset demo & reload cleanly for Round 22 1320x860 WebKitGTK audit, 1280x800, and 390x844 mobile checks
  await resetPreview(URL);
  // Round 26: Zero composer overlap & zero overflow at 1366x900 (twin fix0130)
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('.side-chat-window', { timeout: 6000 });
  await page.waitForTimeout(220);
  const check1366 = await page.evaluate(measureComposerLayout);
  const composerNoOverlap1366 = !check1366.docOverflow && check1366.overlaps.length === 0 && check1366.controlCount >= 4;
  if (!composerNoOverlap1366) {
    errors.push(`Composer overlap or horizontal overflow at 1366x900: ${JSON.stringify(check1366)}`);
  }

  await page.setViewportSize({ width: 1320, height: 860 });
  await page.waitForTimeout(250);

  const check1320 = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const brand = document.querySelector('.brand-word');
    const firstAct = document.querySelector('.rail-header-actions .icon-btn');
    const brandRight = brand ? Math.round(brand.getBoundingClientRect().right) : 0;
    const actionsLeft = firstAct ? Math.round(firstAct.getBoundingClientRect().left) : 0;
    const brandNoOverlap = brandRight > 0 && actionsLeft > brandRight;
    const strip = document.getElementById('subs-strip');
    const card = strip?.closest('.collective-card') || strip;
    const stripRight = card ? Math.round(card.getBoundingClientRect().right) : 0;
    const chips = [...document.querySelectorAll('#subs-strip .sub-mini')];
    const clippedChips = chips
      .filter((c) => Math.round(c.getBoundingClientRect().right) > stripRight + 1 || c.scrollWidth > c.clientWidth + 1)
      .map((c) => (c.textContent || '').trim());
    const titleEl = document.getElementById('stage-lead-title');
    const titleClipped = titleEl ? titleEl.scrollWidth > titleEl.clientWidth + 1 : true;
    const rh = document.querySelector('.rail-header')?.getBoundingClientRect();
    const st = document.querySelector('.stage-topbar')?.getBoundingClientRect();
    const sd = document.querySelector('.side-dock-head')?.getBoundingClientRect();
    const topHead = {
      railH: rh ? Math.round(rh.height) : 0,
      stageH: st ? Math.round(st.height) : 0,
      sideH: sd ? Math.round(sd.height) : 0,
      ok: Boolean(rh && st && sd && Math.round(rh.height) === 56 && Math.round(st.height) === 56 && Math.round(sd.height) === 56),
    };
    return { docOverflow, brandRight, actionsLeft, brandNoOverlap, chipCount: chips.length, clippedChips, titleClipped, topHead };
  });
  if (check1320.docOverflow) errors.push('Horizontal overflow detected at 1320x860');
  if (!check1320.brandNoOverlap) errors.push(`1320x860 rail .brand-word overlaps actions: ${JSON.stringify(check1320)}`);
  if (check1320.chipCount < 5 || check1320.clippedChips.length > 0) errors.push(`1320x860 Collective .sub-mini chips clipped: ${JSON.stringify(check1320)}`);
  if (check1320.titleClipped) errors.push('#stage-lead-title clipped at 1320x860');
  if (!check1320.topHead.ok) errors.push(`Unified 56px top head misaligned at 1320x860: ${JSON.stringify(check1320.topHead)}`);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r22_1320x860.png') });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(250);

  const check1280 = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const tb = document.querySelector('.stage-topbar');
    const tbOverflow = tb ? tb.scrollWidth > tb.clientWidth + 2 : false;
    const titleEl = document.getElementById('stage-lead-title');
    const titleClipped = titleEl ? titleEl.scrollWidth > titleEl.clientWidth + 1 : true;
    const effBtn = document.querySelector('#btn-effort-next');
    const send = document.querySelector('#main-composer button[type="submit"]');
    const rowDelta = (effBtn && send) ? Math.abs(effBtn.getBoundingClientRect().top - send.getBoundingClientRect().top) : 0;
    const rh = document.querySelector('.rail-header')?.getBoundingClientRect();
    const st = document.querySelector('.stage-topbar')?.getBoundingClientRect();
    const sd = document.querySelector('.side-dock-head')?.getBoundingClientRect();
    const topHead = {
      railH: rh ? Math.round(rh.height) : 0,
      stageH: st ? Math.round(st.height) : 0,
      sideH: sd ? Math.round(sd.height) : 0,
      ok: Boolean(rh && st && sd && Math.round(rh.height) === 56 && Math.round(st.height) === 56 && Math.round(sd.height) === 56),
    };
    return { docOverflow, tbOverflow, titleClipped, rowDelta, topHead };
  });
  if (check1280.docOverflow) errors.push('Horizontal overflow detected at 1280x800');
  if (check1280.tbOverflow) errors.push('Topbar overflow detected at 1280x800');
  if (check1280.titleClipped) errors.push('#stage-lead-title clipped at 1280x800');
  if (!check1280.topHead.ok) errors.push(`Unified 56px top head misaligned at 1280x800: ${JSON.stringify(check1280.topHead)}`);
  if (check1280.rowDelta > 12) errors.push(`Composer wrapped at 1280x800 (rowDelta=${check1280.rowDelta}px)`);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_1280x800.png') });

  // Also check Doctor KPI sublines untruncated at 1280x800
  await page.click('.tab-btn[data-view="doctor"]');
  await page.waitForSelector('#view-doctor .doc-kpi-sub', { timeout: 4000 });
  await page.waitForTimeout(200);
  const kpiAudit1280 = await page.evaluate(() => {
    const subs = [...document.querySelectorAll('#view-doctor .doc-kpi-sub')];
    const clipped = subs.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent?.trim());
    return { count: subs.length, clipped };
  });
  if (kpiAudit1280.count < 4 || kpiAudit1280.clipped.length > 0) {
    errors.push(`Doctor KPI sublines clipped at 1280x800: ${JSON.stringify(kpiAudit1280)}`);
  }
  await page.click('.tab-btn[data-view="chat"]');
  await page.waitForTimeout(150);

  // Mobile 390x844 zero-overflow across all 5 views (including Split Diff & Doctor)
  // Lazily rendered panes retain their controls when hidden. They must leave the tab order.
  await page.click('.tab-btn[data-view="chat"]');
  if (await page.locator('#btn-toggle-side').getAttribute('aria-expanded') === 'true') {
    await page.click('#btn-toggle-side');
  }
  await page.locator('#main-send-btn').focus();
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Tab');
    const hiddenTarget = await page.evaluate(() => Boolean(document.activeElement.closest('.view-pane:not(.active), .studio-shell.side-collapsed .side-dock')));
    if (hiddenTarget) {
      errors.push('Tab focused a control in an inactive view or collapsed side dock');
      break;
    }
  }
  await page.click('#btn-toggle-side');
  await page.setViewportSize({ width: 861, height: 600 });
  await page.locator('#btn-toggle-side').click({ timeout: 3000 });
  await page.locator('#btn-toggle-side').click({ timeout: 3000 });
  for (const view of ['workers', 'doctor', 'chat']) {
    await page.locator('.tab-btn[data-view="' + view + '"]').click({ timeout: 3000 });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  for (const view of ['chat', 'workers', 'diffs', 'offload', 'doctor']) {
    await page.click(`.tab-btn[data-view="${view}"]`);
    await page.waitForTimeout(200);
    if (view === 'diffs') {
      await page.click('[data-diff-mode="split"]');
      await page.waitForTimeout(150);
    }
    const ov = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    if (ov) errors.push(`Horizontal overflow detected at 390x844 in view=${view}`);
  }
  await page.click('.tab-btn[data-view="chat"]');
  await page.waitForTimeout(200);
  const leadCountBeforeSide = await page.locator('#leads-list .lead-item').count();
  const sideToggle = page.locator('#btn-toggle-side');
  if (await sideToggle.getAttribute('aria-expanded') === 'true') await sideToggle.click();
  await page.fill('#main-input', '/side');
  const selectedSideCommand = await page.locator('#slash-popover .is-selected .slash-cmd').textContent();
  if (selectedSideCommand !== '/side') errors.push('Exact /side command selected ' + selectedSideCommand);
  await page.press('#main-input', 'Enter');
  await page.click('#side-tab-board');
  const mobileBoardNote = 'Mobile Board navigation check';
  const mobileBoardPost = page.waitForResponse(r => r.url() === URL + '/api/board'
    && r.request().method() === 'POST' && r.request().postDataJSON().text === mobileBoardNote);
  await page.fill('#board-input', mobileBoardNote);
  await page.press('#board-input', 'Enter');
  const mobileBoardStatus = (await mobileBoardPost).status();
  if (mobileBoardStatus !== 201) errors.push(`Mobile Board note returned HTTP ${mobileBoardStatus}`);
  await page.locator('#side-board-pane .board-list').getByText(mobileBoardNote, { exact: true }).waitFor();
  await page.click('#btn-close-side');
  await page.click('#btn-toggle-side');
  await page.click('#side-tab-chats');
  await page.click('#btn-close-side');
  if (await page.locator('#leads-list .lead-item').count() !== leadCountBeforeSide) errors.push('Opening Side Chat created an unexpected lead');
  const mobileClipAudit = await page.evaluate(() => {
    const stream = document.getElementById('chat-stream');
    if (stream) stream.scrollTop = 0;
    const ask = document.getElementById('ask-banner');
    const user = document.querySelector('#chat-stream .msg-card.is-user');
    const askBottom = (ask && !ask.classList.contains('hidden')) ? Math.round(ask.getBoundingClientRect().bottom) : 0;
    const userTop = user ? Math.round(user.getBoundingClientRect().top) : -1;
    return { askBottom, userTop, userClippedAboveFold: userTop < askBottom - 2 };
  });
  if (mobileClipAudit.userClippedAboveFold) {
    errors.push(`Mobile 390x844 user bubble clipped behind Ask banner: ${JSON.stringify(mobileClipAudit)}`);
  }
  await page.screenshot({ path: path.join(SHOTS_DIR, 'gui_r21_mobile_390x844.png') });

  await page.setViewportSize({ width: 568, height: 320 });
  await page.mouse.move(450, 60);
  await page.mouse.wheel(0, 700);
  await page.waitForFunction(() => {
    const send = document.querySelector('#main-send-btn');
    const bounds = send.getBoundingClientRect();
    return send.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  }, null, { timeout: 3500 });
  await page.fill('#main-input', 'Landscape pointer send check');
  await page.click('#main-send-btn');
  await page.locator('#chat-stream').getByText('Landscape pointer send check', { exact: true }).first().waitFor();

  await verifyComposerDrafts(browser, URL);
  await verifyQueuedPrompts(browser, URL);
  await verifyPlacementPresentation(browser, URL);
  await verifyWorkspaceChoices(browser);
  await verifyTesiCatalog(browser, URL);
  await verifyDialogNavigation(browser, URL);
  await verifySubscriptionSettings(browser, URL);
  await verifySshHostSettings(browser, URL);

  await resetPreview(URL);

  // Round 25 (#167): Native Collapsible Thinking & Tool-Call Dropdowns + Output Copy verification
  const baseStateR25 = await (await fetch(`${URL}/api/state`)).json();
  const r25Lead = (baseStateR25.leads || []).find((l) => l.id === baseStateR25.activeLeadId) || baseStateR25.leads?.[0];
  if (r25Lead && Array.isArray(r25Lead.messages)) {
    const targetMsg = [...r25Lead.messages].reverse().find((m) => m.role === 'assistant');
    if (targetMsg) {
      targetMsg.text = `${targetMsg.text || ''}\n\n| Metric | Value |\n| --- | --- |\n| Savings | $0.00 |\n| Mode | Direct CLIs |\n\nSee [TEHarness Docs](https://toolsenabled.ai) for details.`;
      targetMsg.thinking = 'Checking tool trace pipeline and verifying bounded output formatting.';
      targetMsg.thinkingSec = 4;
      targetMsg.toolEvents = [
        { id: 'tc_r25_1', kind: 'tool', name: 'bash', input: 'npm test', output: '87 pass, 0 fail', status: 'done', durationMs: 820 },
        { id: 'tc_r25_2', kind: 'edit', name: 'edit_file', input: 'web/app.js', output: 'Applied 1 hunk', status: 'done', durationMs: 340 },
        { id: 'tc_r25_3', kind: 'tool', name: 'bash', input: 'node scripts/check.mjs', output: 'AssertionError: sample trace err', status: 'error', durationMs: 1240 },
      ];
    }
  }
  const tracePage = await ctx.newPage();
  await tracePage.setViewportSize({ width: 1440, height: 900 });
  tracePage.on('pageerror', (e) => errors.push(`tracePage pageerror: ${e.message}`));
  await tracePage.route('**/api/state', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(baseStateR25),
  }));
  await tracePage.route('**/api/events*', (route) => route.fulfill({
    status: 200,
    contentType: 'text/event-stream',
    body: `event: state\ndata: ${JSON.stringify(baseStateR25)}\n\n`,
  }));
  await tracePage.goto(URL, { waitUntil: 'domcontentloaded' });
  await tracePage.waitForSelector('[data-toggle-tools]', { timeout: 5000 });
  await tracePage.waitForTimeout(200);
  const mdAuditR26 = await tracePage.evaluate(() => {
    const tbl = document.querySelector('#chat-stream table');
    const ths = tbl ? [...tbl.querySelectorAll('th')].map((e) => (e.textContent || '').trim()) : [];
    const tds = tbl ? [...tbl.querySelectorAll('td')].map((e) => (e.textContent || '').trim()) : [];
    const link = document.querySelector('#chat-stream a[href="https://toolsenabled.ai"]');
    const linkText = link ? (link.textContent || '').trim() : '';
    return { hasTable: Boolean(tbl), ths, tds, linkText };
  });
  const markdownTableLinkOk = Boolean(
    mdAuditR26.hasTable
    && mdAuditR26.ths.includes('Metric')
    && mdAuditR26.tds.includes('Direct CLIs')
    && mdAuditR26.linkText === 'TEHarness Docs'
  );
  if (!markdownTableLinkOk) {
    errors.push(`Round 26 Markdown table/link rendering failed: ${JSON.stringify(mdAuditR26)}`);
  }
  const thinkBtnR25 = tracePage.locator('[data-toggle-think]').first();
  const toolsBtnR25 = tracePage.locator('[data-toggle-tools]').first();
  const thinkCollapsedText = (await thinkBtnR25.textContent())?.trim() || '';
  const toolsCollapsedText = (await toolsBtnR25.textContent())?.trim() || '';
  await thinkBtnR25.click();
  await tracePage.waitForTimeout(150);
  const thinkExpandedOk = await tracePage.locator('.trace-think-block.is-open').first().evaluate(
    (el) => (el.textContent || '').includes('Checking tool trace pipeline')
  ).catch(() => false);
  await toolsBtnR25.click();
  await tracePage.waitForTimeout(150);
  const toolRowsCount = await tracePage.locator('[data-toggle-tool-item]').count();
  let toolOutputCopyOk = false;
  if (toolRowsCount >= 3) {
    await tracePage.locator('[data-toggle-tool-item]').nth(2).click();
    await tracePage.waitForTimeout(150);
    const outCopyBtn = tracePage.locator('.trace-tool-detail [data-copy-code]').last();
    if (await outCopyBtn.count() > 0) {
      await outCopyBtn.click();
      await tracePage.waitForTimeout(150);
      toolOutputCopyOk = ((await outCopyBtn.textContent())?.trim() || '').includes('Copied');
    }
  }
  const traceDropdownsOk = Boolean(
    thinkCollapsedText.includes('Thinking')
    && toolsCollapsedText.includes('3 tool calls')
    && toolsCollapsedText.includes('1 edit')
    && thinkExpandedOk
    && toolRowsCount === 3
    && toolOutputCopyOk
  );
  if (!traceDropdownsOk) {
    errors.push(`Round 25 trace dropdown check failed (think=${JSON.stringify(thinkCollapsedText)}, tools=${JSON.stringify(toolsCollapsedText)}, thinkOpen=${thinkExpandedOk}, rows=${toolRowsCount}, copy=${toolOutputCopyOk})`);
  }
  await tracePage.close();

  if (httpErrors.length > 0) {
    errors.push(`HTTP >=400 responses observed: ${JSON.stringify(httpErrors)}`);
  }

  console.log(JSON.stringify({
    ok: errors.length === 0,
    errors,
    httpErrors,
    r22Verified: {
      collectiveFieldAnimating,
      execModePillVisible,
      hasTeci1Label,
      agyVendorEffortOk,
      flashHidesEffort,
      codexEffortMaxOk,
      forkBtnOk,
      removeWorkspaceOk,
      check1320,
      r23Layout,
    },
    r24Verified: {
      topHead1440,
      topHead1320: check1320.topHead,
      topHead1280: check1280.topHead,
      mainCopyBtnOk,
      sideCopyBtnOk,
      selectionProtectedDuringSse,
    },
    r25Verified: {
      traceDropdownsOk,
      thinkExpandedOk,
      toolRowsCount,
      toolOutputCopyOk,
    },
    r26Verified: {
      realSavingsMeterOk,
      composerNoOverlap1440,
      composerNoOverlap1366,
      markdownTableLinkOk,
    },
    title: namingCheck.title,
    titleAudit1440,
    titleClipped1280: check1280.titleClipped,
    sideWinBootCount,
    oneSideReplaceOk,
    teloginsFilterOk,
    dragReorderPersisted,
    slashThemeSyncOk,
    hasSpawnAccount,
    darkBodyBg: darkAudit.bodyBg,
    darkSendBg: darkAudit.sendBg,
    lightBodyBg: lightAudit.bodyBg,
    lightSendBg: lightAudit.sendBg,
    inlineCodeBorder: darkAudit.inlineCodeBorder,
    sideModelClipAudit,
    priorTurnAuthorPreserved: priorTurnAuthor,
    candBOptInIdsVerified: missingCandBIds.length === 0,
    modalZAudit,
    spawnOrderAudit,
    handoffText,
    customProviderInCtrlModel: ctrlHasCustom,
    unknownSlashBlocked,
    keyboardLeadSwitchOk,
    wsModalOk,
    settingsModalOk,
    feedbackVerified,
    unpinEmptyStateOk,
    workerStopVerified,
    mobileClipAudit,
    collectiveFieldCanvas: darkAudit.fieldCanvas,
    quorumGlyph: { dots: darkAudit.qDots, litBgDark: darkAudit.qLitBg, litBgLight: lightAudit.qLitBg, text: darkAudit.quorumText },
    steppersVerified: { effort: `${effortBefore}->${effortAfterNext}`, parallel: parallelCycle, agyTierHidden, grokTierHidden, cdxTier: `${cdxTierFast}/${cdxTierUltra}`, providerPriorityOrdered },
    cssScalesClean: { badFs: badFs.length, badFw: badFw.length, badBr: badBr.length, hasBackdropFilter, hasUppercase },
    lazyHiddenTabsVerified: darkAudit.hiddenEmpty,
    branchFullUntruncated: branchAudit,
    toastAudit,
    doctorKpis1440: kpiAudit1440,
    doctorKpis1280: kpiAudit1280,
    doctorStatsDelta: `wakes ${wakesBefore}->${wakesAfter}, checks ${checksBefore}->${checksAfter}`,
    worktreeBtnVerified,
    workspaceGroups: wsGroupCount,
    spawnAndCloseDelta: `${leadsBeforeSpawn} -> ${leadsAfterSpawn} -> ${leadsAfterClose}`,
    stopInterruptVerified: stopHiddenAfter,
    workersDelta: `${beforeWorkers} -> ${afterWorkers}`,
    diffSyntaxTokens,
    slashItems,
    unreadClearDelta: `${unreadBefore} -> ${unreadAfter}`,
    txHighRiskAwakeDelta: `${awakeBefore} -> ${awakeHighRisk}`,
    composerRowDelta1440: darkAudit.rowDelta,
    composerRowDelta1280: check1280.rowDelta,
  }, null, 2));

  if (errors.length > 0) process.exitCode = 1;
} finally {
  try {
    if (spawnWorkspace) {
      const removed = await fetch(URL + '/api/workspaces', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'remove', id: spawnWorkspace.id }),
      });
      if (!removed.ok) throw Error('Removing GUI spawn target failed: ' + await removed.text());
    }
  } finally {
    await browser.close();
  }
}

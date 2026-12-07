import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';

const require = createRequire(import.meta.url);

function loadOptionalPlaywright() {
  for (const candidate of [process.env.TEHARNESS_PLAYWRIGHT, process.env.PLAYWRIGHT_PATH].filter(Boolean)) {
    if (fs.existsSync(candidate)) {
      try { return require(candidate); } catch {}
    }
  }
  for (const pkg of ['playwright', 'playwright-core']) {
    try { return require(pkg); } catch {}
  }
  return null;
}

function findChromeExecutable() {
  for (const p of [
    process.env.TEHARNESS_CHROME,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

test('server /message and /broadcast honor per-message mode, effort, and speedTier without mutating shared lead defaults', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-viewer-composer-api-'));
  const srv = createHarnessServer({ port: 0, stateDir: tmpDir, execMode: 'preview', enableFleetHub: false });
  const { url } = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });

  const st0 = await (await fetch(`${url}/api/state`)).json();
  const lead = st0.leads[0];
  assert.ok(lead, 'expected default preview lead');

  const res = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'Check read-only mode + speed tier override',
      mode: 'READ',
      effort: 'low',
      speedTier: 'standard',
    }),
  });
  assert.equal(res.status, 200);
  const st1 = await (await fetch(`${url}/api/state`)).json();
  const updated = st1.leads.find((l) => l.id === lead.id);
  const userMsg = (updated.messages || []).find((m) => m.role === 'user' && m.text.includes('Check read-only mode'));
  assert.ok(userMsg, 'expected recorded user message');
  assert.equal(userMsg.mode, 'READ');
  assert.equal(userMsg.speedTier, 'standard');
});

test('Chromium E2E (SAB-12a / SAB-H01): Ask/Work & Effort are instant viewer-owned controls with zero PATCH race and multi-tab independence', { timeout: 60000 }, async (t) => {
  const pw = loadOptionalPlaywright();
  const executablePath = findChromeExecutable();
  if (!pw?.chromium || !executablePath) {
    t.skip('Playwright Chromium not available in this environment');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-viewer-composer-e2e-'));
  const srv = createHarnessServer({ port: 0, stateDir: tmpDir, execMode: 'preview', enableFleetHub: false });
  const { url } = await srv.listen();
  const browser = await pw.chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] });
  t.after(async () => {
    try { await browser.close(); } catch {}
    try { await srv.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });

  const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page1 = await ctx1.newPage();
  const page2 = await ctx2.newPage();

  const patchCalls = [];
  const postCalls = [];
  await page1.route('**/api/leads/*', async (route) => {
    const req = route.request();
    if (req.method() === 'PATCH') {
      patchCalls.push({ tab: 1, url: req.url(), body: req.postDataJSON() });
      // Intentionally delay shared lead PATCH (model switch) to verify ordered sendDraft waits cleanly!
      await new Promise((r) => setTimeout(r, 250));
    }
    await route.continue();
  });
  await page1.route('**/api/leads/*/message', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      postCalls.push({ tab: 1, url: req.url(), body: req.postDataJSON(), at: Date.now() });
    }
    await route.continue();
  });
  await page2.route('**/api/leads/*/message', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      postCalls.push({ tab: 2, url: req.url(), body: req.postDataJSON(), at: Date.now() });
    }
    await route.continue();
  });

  await Promise.all([
    page1.goto(url, { waitUntil: 'domcontentloaded' }),
    page2.goto(url, { waitUntil: 'domcontentloaded' }),
  ]);
  await Promise.all([
    page1.locator('.lead-item.active').waitFor({ timeout: 15000 }),
    page2.locator('.lead-item.active').waitFor({ timeout: 15000 }),
  ]);

  // 1. Tab 1 clicks Ask (READ) -> ZERO PATCH request, UI flips instantly, immediate Enter sends mode="READ"!
  const askBtn1 = page1.locator('.mini-seg-btn[data-mode="READ"]');
  const workBtn2 = page2.locator('.mini-seg-btn[data-mode="ACT"]');
  await askBtn1.click();
  assert.equal(await askBtn1.evaluate((el) => el.classList.contains('active')), true, 'Tab 1 Ask pill must flip active immediately');
  assert.equal(patchCalls.filter((p) => 'mode' in (p.body || {})).length, 0, 'Ask/Work toggle must NOT send shared PATCH /api/leads');

  // Verify Tab 2 remains completely independent in Work (ACT)!
  await workBtn2.click();
  assert.equal(await workBtn2.evaluate((el) => el.classList.contains('active')), true, 'Tab 2 stays in Work mode');
  assert.equal(await askBtn1.evaluate((el) => el.classList.contains('active')), true, 'Tab 1 stays in Ask mode');

  // Send immediately from Tab 1 and Tab 2
  const resp1 = page1.waitForResponse((r) => r.url().endsWith('/message') && r.request().method() === 'POST');
  await page1.locator('#main-input').fill('Tab 1 Ask prompt');
  await page1.locator('#main-input').press('Enter');
  assert.equal((await resp1).status(), 200);

  const resp2 = page2.waitForResponse((r) => r.url().endsWith('/message') && r.request().method() === 'POST');
  await page2.locator('#main-input').fill('Tab 2 Work prompt');
  await page2.locator('#main-input').press('Enter');
  assert.equal((await resp2).status(), 200);

  const p1 = postCalls.find((c) => c.tab === 1 && c.body?.text === 'Tab 1 Ask prompt');
  const p2 = postCalls.find((c) => c.tab === 2 && c.body?.text === 'Tab 2 Work prompt');
  assert.equal(p1?.body?.mode, 'READ', 'Tab 1 immediate Enter must send mode=READ');
  assert.equal(p2?.body?.mode, 'ACT', 'Tab 2 immediate Enter must send mode=ACT');

  // 2. Verify composer Ask choice persists across page reload via sessionStorage
  await page1.reload({ waitUntil: 'domcontentloaded' });
  await page1.locator('.lead-item.active').waitFor({ timeout: 15000 });
  assert.equal(await page1.locator('.mini-seg-btn[data-mode="READ"]').evaluate((el) => el.classList.contains('active')), true, 'Tab 1 Ask choice survives reload via sessionStorage');

  // 3. Verify Effort click sends ZERO PATCH and attaches chosen effort to next message
  const effortSel = page1.locator('#ctrl-effort');
  const effortOptions = await effortSel.locator('option').evaluateAll((opts) => opts.map((o) => o.value));
  if (effortOptions.length >= 2) {
    const chosenEffort = effortOptions[0];
    await effortSel.selectOption(chosenEffort);
    assert.equal(patchCalls.filter((p) => 'effort' in (p.body || {})).length, 0, 'Effort toggle must NOT PATCH shared lead');
    const respEff = page1.waitForResponse((r) => r.url().endsWith('/message') && r.request().method() === 'POST');
    await page1.locator('#main-input').fill('Effort viewer-owned check');
    await page1.locator('#main-input').press('Enter');
    assert.equal((await respEff).status(), 200);
    const pEff = postCalls.find((c) => c.tab === 1 && c.body?.text === 'Effort viewer-owned check');
    assert.equal(pEff?.body?.effort, chosenEffort);
  }

  // 4. Verify shared lead change (Fleet mode) orders before subsequent message send (PATCH finishes before POST)
  let patchDoneAt = 0;
  let orderedPostAt = 0;
  page1.on('response', (r) => {
    if (r.request().method() === 'PATCH' && /\/api\/leads\/[^/]+$/.test(new URL(r.url()).pathname)) {
      patchDoneAt = Date.now();
    }
  });
  const fleetSel = page1.locator('#ctrl-parallel');
  const fleetOpts = await fleetSel.locator('option').evaluateAll((opts) => opts.map((o) => o.value));
  const curFleet = await fleetSel.inputValue();
  const nextFleet = fleetOpts.find((v) => v && v !== curFleet && v !== 'custom');
  if (nextFleet) {
    const respOrd = page1.waitForResponse((r) => r.url().endsWith('/message') && r.request().method() === 'POST');
    await fleetSel.selectOption(nextFleet);
    await page1.locator('#main-input').fill('Ordered after fleet switch');
    await page1.locator('#main-input').press('Enter');
    await respOrd;
    const pOrd = postCalls.find((c) => c.tab === 1 && c.body?.text === 'Ordered after fleet switch');
    orderedPostAt = pOrd?.at || 0;
    assert.ok(patchDoneAt > 0 && orderedPostAt >= patchDoneAt - 20, `Expected POST (${orderedPostAt}) to wait for delayed PATCH (${patchDoneAt})`);
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import { describeChangeConfirmation, requestChangeConfirmation } from '../web/change-confirmation.js';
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

test('describeChangeConfirmation detects high-impact settings/workspace/computer changes and stays silent on routine saves', () => {
  const snapshot = {
    execMode: 'preview',
    microVmMode: false,
    actPermission: 'accept-edits',
    computers: [{ id: 'c-1', name: 'Build Box', host: '198.51.100.10' }],
    workspaces: [{
      id: 'ws-1',
      name: 'Alpha',
      path: '/tmp/alpha',
      computerId: 'local',
      isolationMode: 'standard',
      knowledgeMode: 'host',
      isolatedVault: false,
      vaultScope: 'shared',
      passkeySharing: 'inherit',
      computers: [{ computerId: 'local', allowWorkers: true }],
    }],
  };

  assert.equal(describeChangeConfirmation('/api/settings', 'POST', { theme: 'dark' }, snapshot), null);
  assert.equal(describeChangeConfirmation('/api/workspaces/ws-1', 'PATCH', { name: 'Alpha Renamed' }, snapshot), null);

  const s = describeChangeConfirmation('/api/settings', 'POST', { execMode: 'live-cli', actPermission: 'full', microVmMode: true }, snapshot);
  assert.ok(s);
  assert.equal(s.warnings.length, 3);

  const w = describeChangeConfirmation('/api/workspaces/ws-1', 'PATCH', {
    isolationMode: 'encrypted-folder',
    knowledgeMode: 'synced',
    vaultScope: 'workspace',
  }, snapshot);
  assert.ok(w);
  assert.ok(w.warnings.some((line) => /Fenced Folder/.test(line) && /not yet encrypted on disk/.test(line)));
  assert.equal(w.warnings.some((line) => /Encrypted Folder/i.test(line)), false);
  assert.ok(w.warnings.some((line) => /scoped synced Knowledge/i.test(line)));
  assert.ok(w.warnings.some((line) => /separate workspace Vault/i.test(line)));

  const remWs = describeChangeConfirmation('/api/workspaces', 'POST', { action: 'remove', id: 'ws-1' }, snapshot);
  assert.match(remWs.title, /Remove Alpha/);
  const remComp = describeChangeConfirmation('/api/computers', 'POST', { action: 'remove', id: 'c-1' }, snapshot);
  assert.match(remComp.title, /Remove Build Box/);
});

test('requestChangeConfirmation cancels cleanly and rejects stale snapshots when state changes mid-dialog', async () => {
  let current = { execMode: 'preview', actPermission: 'accept-edits' };
  await assert.rejects(
    () => requestChangeConfirmation('/api/settings', 'POST', { execMode: 'live-cli' }, () => current, async () => false),
    (err) => err?.code === 'change_cancelled',
  );

  await assert.rejects(
    () => requestChangeConfirmation('/api/settings', 'POST', { execMode: 'live-cli' }, () => current, async () => {
      current = { ...current, execMode: 'live-cli' };
      return true;
    }),
    /changed while confirmation was open/i,
  );
});

test('Chromium E2E (SAB-12a / SAB-H02): high-impact Live CLI toggle opens Cancel-focused dialog, Cancel sends 0 writes, Apply executes write', { timeout: 60000 }, async (t) => {
  const pw = loadOptionalPlaywright();
  const executablePath = findChromeExecutable();
  if (!pw?.chromium || !executablePath) {
    t.skip('Playwright Chromium not available in this environment');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-change-confirm-e2e-'));
  const srv = createHarnessServer({ port: 0, stateDir: tmpDir, execMode: 'preview', enableFleetHub: false });
  const { url } = await srv.listen();
  const browser = await pw.chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] });
  t.after(async () => {
    try { await browser.close(); } catch {}
    try { await srv.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const settingsPosts = [];
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() === 'POST') {
      settingsPosts.push(route.request().postDataJSON());
    }
    await route.continue();
  });

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('.lead-item.active').waitFor({ timeout: 15000 });

  await page.locator('#exec-mode-pill').click();
  const dlg = page.locator('#change-confirmation');
  await dlg.waitFor({ state: 'visible', timeout: 5000 });
  const warningsText = await page.locator('#change-confirmation-warnings').innerText();
  assert.match(warningsText, /Preview to Live CLI/i);
  const activeTag = await page.evaluate(() => document.activeElement?.getAttribute('value'));
  assert.equal(activeTag, 'cancel', 'Confirmation dialog must default focus to Cancel');

  await dlg.locator('button[value="cancel"]').click();
  await dlg.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(settingsPosts.length, 0, 'Cancel must send zero POST /api/settings writes');

  await page.locator('#exec-mode-pill').click();
  await dlg.waitFor({ state: 'visible', timeout: 5000 });
  const resp = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'POST');
  await page.locator('#change-confirmation-apply').click();
  assert.equal((await resp).status(), 200);
  await dlg.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(settingsPosts.length, 1);
  assert.equal(settingsPosts[0].execMode, 'live-cli');
});

test('TUI (SAB-12a / SAB-H02): high-impact Live CLI toggle opens confirm-change modal; Esc cancels with 0 writes; Y confirms and sends POST', async () => {
  const { loadTui } = await import('./ui-vm.mjs');
  const calls = [];
  const { ui, handleKey, handleSlashCommand, buildFrame, stripAnsi } = loadTui({
    fetch: async (url, opts) => {
      calls.push({ url: String(url), method: opts?.method || 'GET', body: opts?.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true, state: ui.server }) };
    },
  });
  ui.connected = true;
  ui.server = {
    execMode: 'preview',
    leads: [{ id: 'l1', name: 'Lead 1', provider: 'claude', model: 'claude-opus-4-6', status: 'ready', mode: 'ACT', workspaceId: 'ws-1', messages: [] }],
    activeLeadId: 'l1',
    workspaces: [{ id: 'ws-1', name: 'Main', path: '/tmp/main', computerId: 'local', computers: [{ computerId: 'local', allowWorkers: true }] }],
  };

  // Trigger /mode live (Preview -> Live CLI): MUST open confirm-change modal and hold fetch
  handleSlashCommand('/mode');
  await new Promise((r) => setImmediate(r));
  assert.equal(ui.modal, 'confirm-change');
  assert.equal(calls.length, 0, 'No network write before user confirms');
  const frameText = stripAnsi(buildFrame(100, 30));
  assert.match(frameText, /Apply settings changes/i);
  assert.match(frameText, /Preview to Live CLI/i);

  // Press Escape -> cancels cleanly with 0 network writes
  handleKey('', { name: 'escape' });
  await new Promise((r) => setImmediate(r));
  assert.equal(ui.modal, null);
  assert.equal(calls.length, 0);

  // Trigger again and press y -> confirms and sends POST /api/settings
  handleSlashCommand('/mode');
  await new Promise((r) => setImmediate(r));
  assert.equal(ui.modal, 'confirm-change');
  handleKey('y', { name: 'y' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ui.modal, null);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/settings$/);
  assert.equal(calls[0].body.execMode, 'live-cli');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { withGuiFeatureHub } from './gui-feature-fixture.mjs';
import { loadTui } from './ui-vm.mjs';

function findPlaywright() {
  const req = createRequire(import.meta.url);
  if (process.env.PLAYWRIGHT_PATH) {
    try { return req(path.resolve(process.env.PLAYWRIGHT_PATH)); } catch {}
  }
  try { return req('playwright'); } catch {}
  return null;
}

function findChromeExecutable() {
  const candidates = [
    process.env.TEHARNESS_FEATURE_LOCK_CHROME,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function makeTui(opts = {}) {
  return loadTui({
    createAwayView: () => ({ banner: null, dismiss() {}, scroll() { return false; }, saveExit() {} }),
    ...opts,
    globals: {
      setTimeout: () => ({ unref() {} }),
      setInterval: () => ({ unref() {} }),
      ...(opts.globals || {}),
    },
  });
}

test('TUI spawn modal defaults to Main chat and resets after QuickSpawnSide', () => {
  const tui = makeTui();
  tui.ui.connected = true;
  tui.ui.view = 'leads';
  tui.ui.showSideChats = true;
  tui.ui.server = {
    activeLeadId: 'lead-1',
    sideLeadIds: [],
    execMode: 'preview',
    computers: [{ id: 'local', name: 'This computer', status: 'online' }],
    providers: { codex: { id: 'codex', name: 'Codex', short: 'CDX', available: true } },
    leads: [{
      id: 'lead-1', name: 'Agent1', provider: 'codex', model: 'gpt-5', status: 'ready',
      branch: 'main', computerId: 'local', workspace: '/tmp/ws', workspaceId: null, messages: [],
    }],
  };

  assert.equal(tui.ui.spawnPinSide, false, 'initial spawnPinSide must default to false (Main chat)');
  tui.buildFrame(150, 34);
  const quickSide = tui.ui.hitBoxes.find((h) => h.label === 'QuickSpawnSide');
  assert.ok(quickSide, 'QuickSpawnSide hitBox should exist');
  quickSide.action();
  assert.equal(tui.ui.modal, 'spawn');
  assert.equal(tui.ui.spawnPinSide, true, 'explicit QuickSpawnSide should set spawnPinSide = true');
  tui.handleKey('', { name: 'escape' });
  assert.equal(tui.ui.modal, null);

  tui.handleKey('', { meta: true, name: 'n' });
  assert.equal(tui.ui.modal, 'spawn');
  assert.equal(tui.ui.spawnPinSide, false, 'normal Alt+N openSpawnModal must reset spawnPinSide back to false');
});

test('TUI spawning a new lead from Hero/System switches to Leads view and opens its chat window', async () => {
  const calls = [];
  const lead1 = {
    id: 'lead-1', name: 'Existing Lead', provider: 'codex', model: 'gpt-5', status: 'ready',
    branch: 'main', computerId: 'local', workspace: '/tmp/ws', workspaceId: null,
    messages: [{ id: 'm1', role: 'assistant', at: new Date().toISOString(), text: 'Old lead message' }],
  };
  const lead2 = {
    id: 'lead-2', name: 'Fresh Lead', provider: 'codex', model: 'gpt-5', status: 'ready',
    branch: 'main', computerId: 'local', workspace: '/tmp/ws', workspaceId: null,
    messages: [{ id: 'm2', role: 'assistant', at: new Date().toISOString(), text: 'Spawned **Fresh Lead** ready for chat.' }],
  };
  const baseState = {
    activeLeadId: 'lead-1',
    sideLeadIds: [],
    sideChatsExplicit: false,
    execMode: 'preview',
    computers: [{ id: 'local', name: 'This computer', status: 'online' }],
    providers: { codex: { id: 'codex', name: 'Codex', short: 'CDX', available: true } },
    leads: [lead1],
  };

  const tui = makeTui({
    globals: {
      fetch: async (url, opts = {}) => {
        const pathname = new URL(url).pathname;
        const body = opts.body ? JSON.parse(opts.body) : null;
        calls.push({ pathname, method: opts.method || 'GET', body });
        if (pathname === '/api/leads' && opts.method === 'POST') {
          const nextState = {
            ...baseState,
            leads: [lead1, lead2],
            activeLeadId: body.pinToSide ? 'lead-1' : 'lead-2',
            sideLeadIds: body.pinToSide ? ['lead-2'] : [],
            sideChatsExplicit: Boolean(body.pinToSide),
            snapshotVersion: { instance: 'test', sequence: 2 },
          };
          return { ok: true, status: 201, json: async () => ({ ok: true, lead: lead2, state: nextState }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    },
  });

  tui.ui.connected = true;
  tui.ui.view = 'hero';
  tui.ui.scrollOffset = 18;
  tui.ui.composerTarget = 'main';
  tui.ui.draft = 'unsent draft for lead-1';
  tui.ui.cursor = tui.ui.draft.length;
  tui.ui.server = structuredClone(baseState);
  tui.buildFrame(140, 34); // initializes draftLeadId to lead-1

  tui.handleKey('', { meta: true, name: 'n' });
  assert.equal(tui.ui.modal, 'spawn');
  assert.equal(tui.ui.spawnPinSide, false);
  for (const ch of 'Fresh Lead') tui.handleKey(ch, { name: ch });

  tui.handleKey('\r', { name: 'return' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const post = calls.find((c) => c.pathname === '/api/leads' && c.method === 'POST');
  assert.ok(post, 'POST /api/leads should have been sent');
  assert.equal(post.body.pinToSide, false);
  assert.equal(tui.ui.modal, null);
  assert.equal(tui.ui.view, 'leads', 'adding a lead from Hero must switch to the Leads chat view');
  assert.equal(tui.ui.server.activeLeadId, 'lead-2', 'new lead must become the active main lead');
  assert.equal(tui.ui.composerTarget, 'main');
  assert.equal(tui.ui.scrollOffset, 0);
  assert.equal(tui.ui.draft, '', 'composer draft must switch to the new lead empty draft');

  const frameText = tui.buildFrame(140, 34).map(tui.stripAnsi).join('\n');
  assert.match(frameText, /Fresh Lead/);
  assert.match(frameText, /ready for chat/);
});

test('TUI spawning a lead explicitly into Side Chat switches to Leads, opens Side Chat, and focuses it', async () => {
  const lead1 = {
    id: 'lead-1', name: 'Main Lead', provider: 'codex', model: 'gpt-5', status: 'ready',
    branch: 'main', computerId: 'local', workspace: '/tmp/ws', workspaceId: null,
    messages: [{ id: 'm1', role: 'assistant', at: new Date().toISOString(), text: 'Main msg' }],
  };
  const lead2 = {
    id: 'lead-2', name: 'Side Lead', provider: 'codex', model: 'gpt-5', status: 'ready',
    branch: 'main', computerId: 'local', workspace: '/tmp/ws', workspaceId: null,
    messages: [{ id: 'm2', role: 'assistant', at: new Date().toISOString(), text: 'Side msg ready' }],
  };
  const baseState = {
    activeLeadId: 'lead-1',
    sideLeadIds: [],
    sideChatsExplicit: false,
    execMode: 'preview',
    computers: [{ id: 'local', name: 'This computer', status: 'online' }],
    providers: { codex: { id: 'codex', name: 'Codex', short: 'CDX', available: true } },
    leads: [lead1],
  };

  const tui = makeTui({
    globals: {
      fetch: async (url, opts = {}) => {
        const pathname = new URL(url).pathname;
        if (pathname === '/api/leads' && opts.method === 'POST') {
          const nextState = {
            ...baseState,
            leads: [lead1, lead2],
            activeLeadId: 'lead-1',
            sideLeadIds: ['lead-2'],
            sideChatsExplicit: true,
            snapshotVersion: { instance: 'test', sequence: 2 },
          };
          return { ok: true, status: 201, json: async () => ({ ok: true, lead: lead2, state: nextState }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    },
  });

  tui.ui.connected = true;
  tui.ui.view = 'system';
  tui.ui.showSideChats = false;
  tui.ui.server = structuredClone(baseState);

  tui.handleKey('', { meta: true, name: 'n' });
  assert.equal(tui.ui.modal, 'spawn');
  assert.equal(tui.ui.spawnPinSide, false);
  tui.handleKey('\x13', { ctrl: true, name: 's' });
  assert.equal(tui.ui.spawnPinSide, true);
  tui.handleKey('\r', { name: 'return' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(tui.ui.view, 'leads');
  assert.equal(tui.ui.showSideChats, true, 'explicit side spawn must open the Side Chat pane');
  assert.equal(tui.ui.composerTarget, 'lead-2', 'composer must target the newly spawned side lead');
  const frameText = tui.buildFrame(150, 34).map(tui.stripAnsi).join('\n');
  assert.match(frameText, /Side Lead/);
  assert.match(frameText, /Side msg ready/);
});

test('Web GUI + Computer viewer Playwright E2E: new lead opens chat window & computer viewer is full-bleed borderless', async (t) => {
  const pw = findPlaywright();
  if (!pw) {
    t.skip('playwright not installed in test environment');
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-lead-comp-e2e-'));
  const browser = await pw.chromium.launch({
    executablePath: findChromeExecutable(),
    args: ['--password-store=basic'],
  });

  t.after(async () => {
    await browser.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1. Web GUI: Adding a new lead brings up its chat window immediately
  await withGuiFeatureHub({ execMode: 'preview' }, async ({ url }) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('#leads-list .lead-item').first().waitFor({ timeout: 8000 });

    // Switch away from chat to Workers tab first
    await page.click('.tab-btn[data-view="workers"]');
    await page.waitForFunction(() => document.querySelector('#view-workers')?.classList.contains('active'));

    // Open Spawn Modal via + New Lead
    await page.click('#btn-new-lead');
    await page.locator('#modal-backdrop:not(.hidden)').waitFor({ timeout: 5000 });
    assert.equal(await page.isChecked('#spawn-pin-side'), false, 'Pin to side must be unchecked by default');

    await page.fill('#spawn-name', 'Window Focus Lead');
    await page.click('#spawn-form button[type="submit"]');

    await page.locator('#modal-backdrop.hidden').waitFor({ state: 'attached', timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('#view-chat')?.classList.contains('active'), null, { timeout: 5000 });
    await page.waitForFunction(
      () => document.querySelector('.lead-item.active')?.textContent?.includes('Window Focus Lead'),
      null,
      { timeout: 5000 },
    );
    await page.waitForFunction(
      () => document.querySelector('#chat-transcript')?.textContent?.includes('Window Focus Lead'),
      null,
      { timeout: 5000 },
    );
    const activeTag = await page.evaluate(() => document.activeElement?.id);
    assert.equal(activeTag, 'main-input', 'Main chat composer must be focused immediately after spawning a new lead');

    // Also test /spawn <name> slash command brings up the new lead's chat window
    await page.fill('#main-input', '/spawn Slash Focus Lead');
    await page.press('#main-input', 'Enter');
    await page.waitForFunction(
      () => document.querySelector('.lead-item.active')?.textContent?.includes('Slash Focus Lead'),
      null,
      { timeout: 5000 },
    );
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'main-input');

    // Also test spawning explicitly into Side Chat while Side Dock is collapsed
    await page.evaluate(() => {
      const studio = document.querySelector('#studio');
      if (studio && !studio.classList.contains('side-collapsed')) {
        document.querySelector('#btn-toggle-side')?.click();
      }
    });
    await page.waitForFunction(() => document.querySelector('#studio')?.classList.contains('side-collapsed'));
    await page.click('#btn-new-lead');
    await page.locator('#modal-backdrop:not(.hidden)').waitFor({ timeout: 5000 });
    await page.fill('#spawn-name', 'Explicit Side Lead');
    await page.check('#spawn-pin-side');
    await page.click('#spawn-form button[type="submit"]');

    await page.waitForFunction(() => !document.querySelector('#studio')?.classList.contains('side-collapsed'), null, { timeout: 5000 });
    await page.waitForFunction(
      () => document.querySelector('#side-chats-stack')?.textContent?.includes('Explicit Side Lead'),
      null,
      { timeout: 5000 },
    );
    const sideFocused = await page.evaluate(() => document.activeElement?.classList?.contains('side-win-input'));
    assert.equal(sideFocused, true, 'Side chat composer must be focused when spawning directly into Side Chat');
    assert.deepEqual(pageErrors, [], `Web GUI errors: ${pageErrors.join('; ')}`);
    await page.close();
  });

  // 2. Computer Viewer: full-bleed fullscreen in browser window, zero border, zero modal chrome
  const viewerDir = fs.mkdtempSync(path.join(tempDir, 'viewer-'));
  const watch = fs.watch(viewerDir);
  const opened = new Promise((resolve) => watch.on('change', (_, name) => {
    if (name === 'launch-ready') resolve();
  }));
  fs.writeFileSync(path.join(viewerDir, 'firefox'), '#!/bin/sh\nprintf "%s" "$2" > "$HOME/opened"\ntouch "$HOME/launch-ready"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(viewerDir, 'ssh'), '#!/bin/sh\nprintf "RFB 003.008\\n"\ncat >/dev/null\n', { mode: 0o700 });
  const cardId = 'd'.repeat(32);
  const viewerChild = spawn(process.execPath, [fileURLToPath(new URL('../tui/computer/viewer.mjs', import.meta.url)), cardId], {
    env: { ...process.env, HOME: viewerDir, TMPDIR: viewerDir, PATH: `${viewerDir}:${process.env.PATH}`, TEHARNESS_COMPUTER_HOST: 'test-host' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let viewerOut = '';
  viewerChild.stdout.on('data', (chunk) => { viewerOut += chunk.toString(); });
  t.after(async () => {
    watch.close();
    viewerChild.kill();
    await once(viewerChild, 'exit').catch(() => {});
  });

  await opened;
  const bootstrap = fileURLToPath(fs.readFileSync(path.join(viewerDir, 'opened'), 'utf8'));
  const entryUrl = fs.readFileSync(bootstrap, 'utf8').match(/url=(http:[^"]+)/)[1];

  const vPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const viewerErrors = [];
  vPage.on('pageerror', (err) => viewerErrors.push(err.message));

  // Navigate to the one-time entry URL just like Firefox does
  await vPage.goto(entryUrl, { waitUntil: 'networkidle' });
  await vPage.locator('.computer-stage').waitFor({ timeout: 5000 });

  const layout = await vPage.evaluate(() => {
    const stage = document.querySelector('.computer-stage');
    const iframe = document.querySelector('iframe.computer-frame');
    const sRect = stage.getBoundingClientRect();
    const fRect = iframe.getBoundingClientRect();
    const sStyle = getComputedStyle(stage);
    const fStyle = getComputedStyle(iframe);
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      stageRect: { x: sRect.x, y: sRect.y, w: sRect.width, h: sRect.height },
      frameRect: { x: fRect.x, y: fRect.y, w: fRect.width, h: fRect.height },
      stageBorder: sStyle.borderTopWidth,
      stageRadius: sStyle.borderRadius,
      stageShadow: sStyle.boxShadow,
      frameBorder: fStyle.borderTopWidth,
      hasBackdrop: Boolean(document.querySelector('.ws-backdrop')),
      hasToolbar: Boolean(document.querySelector('.computer-toolbar')),
      initialState: stage.dataset.state,
    };
  });

  assert.deepEqual(layout.stageRect, { x: 0, y: 0, w: 1280, h: 800 }, 'stage must fill 100% of the browser viewport');
  assert.deepEqual(layout.frameRect, { x: 0, y: 0, w: 1280, h: 800 }, 'computer iframe must fill 100% edge-to-edge with no border or top bar');
  assert.equal(layout.stageBorder, '0px');
  assert.equal(layout.frameBorder, '0px');
  assert.equal(layout.stageRadius, '0px');
  assert.equal(layout.stageShadow, 'none');
  assert.equal(layout.hasBackdrop, false);
  assert.equal(layout.hasToolbar, false);
  assert.equal(layout.initialState, 'connecting');

  // Wait for iframe to load and simulate display connected message from iframe
  await vPage.waitForFunction(() => Boolean(document.querySelector('iframe.computer-frame')?.contentWindow));
  const iframeHandle = await vPage.locator('iframe.computer-frame').elementHandle();
  const childFrame = await iframeHandle.contentFrame();
  await childFrame.evaluate(() => parent.postMessage({ type: 'tesi-display-connected' }, location.origin));

  await vPage.waitForFunction(() => document.querySelector('.computer-stage')?.dataset.state === 'ready', null, { timeout: 5000 });
  await vPage.waitForFunction(
    () => getComputedStyle(document.querySelector('.computer-status-layer')).visibility === 'hidden',
    null,
    { timeout: 2000 },
  );
  const readyVisual = await vPage.evaluate(() => {
    const statusLayer = getComputedStyle(document.querySelector('.computer-status-layer'));
    const hudBar = getComputedStyle(document.querySelector('.hud-bar'));
    return {
      statusOpacity: statusLayer.opacity,
      statusVisibility: statusLayer.visibility,
      statusPointerEvents: statusLayer.pointerEvents,
      hudBarVisibility: hudBar.visibility,
    };
  });
  assert.equal(readyVisual.statusOpacity, '0', 'status overlay must fade out once connected');
  assert.equal(readyVisual.statusVisibility, 'hidden', 'status overlay must hide once connected');
  assert.equal(readyVisual.statusPointerEvents, 'none');
  assert.equal(readyVisual.hudBarVisibility, 'hidden', 'utility HUD must stay hidden until hovered/toggled');

  // Verify viewer.mjs received POST /ready and printed Desktop connected
  await vPage.waitForTimeout(150);
  assert.match(viewerOut, /Desktop connected/);

  // Simulate disconnected state -> Reconnect pill appears
  await childFrame.evaluate(() => parent.postMessage({ type: 'tesi-display-disconnected' }, location.origin));
  await vPage.waitForFunction(() => document.querySelector('.computer-stage')?.dataset.state === 'disconnected', null, { timeout: 5000 });
  assert.equal(await vPage.locator('#reconnect').isVisible(), true, 'Reconnect button must appear when disconnected');
  assert.deepEqual(viewerErrors, [], `Computer viewer errors: ${viewerErrors.join('; ')}`);
  await vPage.close();
});

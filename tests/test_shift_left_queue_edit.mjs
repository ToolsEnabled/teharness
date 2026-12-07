import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { loadFunctions, loadTui } from './ui-vm.mjs';

const terminalPath = fileURLToPath(new URL('../tui/teharness-tui.mjs', import.meta.url));
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

function makeTuiFixture(queueItemsByLead, { patchHandler, leadPatchHandler, settingsHandler } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const pathname = new URL(url).pathname;
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, pathname, body });
    if (method === 'POST' && settingsHandler && pathname === '/api/settings' && body && body.teciNodes !== undefined) {
      return settingsHandler(body);
    }
    if (method === 'PATCH' && leadPatchHandler && /^\/api\/leads\/[^/]+$/.test(pathname)) {
      return leadPatchHandler(pathname.split('/').pop(), body);
    }
    const getMatch = pathname.match(/^\/api\/leads\/([^/]+)\/queue$/);
    if (method === 'GET' && getMatch) {
      const lid = decodeURIComponent(getMatch[1]);
      return Response.json({ ok: true, items: structuredClone(queueItemsByLead[lid] || []) });
    }
    const patchMatch = pathname.match(/^\/api\/leads\/([^/]+)\/queue\/([^/]+)$/);
    if (method === 'PATCH' && patchMatch) {
      if (patchHandler) return patchHandler({ leadId: decodeURIComponent(patchMatch[1]), queueId: decodeURIComponent(patchMatch[2]), body });
      return Response.json({ ok: true, leadId: decodeURIComponent(patchMatch[1]), queueId: decodeURIComponent(patchMatch[2]) });
    }
    return Response.json({ ok: true });
  };
  const tui = loadTui({
    fetch: fetchImpl,
    createAwayView: () => ({ banner: null, dismiss() { return false; }, scroll() { return false; }, saveExit() {} }),
    globals: { setInterval: () => ({ unref() {} }) },
  });
  tui.ui.connected = true;
  tui.ui.view = 'leads';
  const mainItems = queueItemsByLead['lead-main'] || [];
  const sideItems = queueItemsByLead['lead-side'] || [];
  tui.ui.server = {
    activeLeadId: 'lead-main',
    sideLeadIds: ['lead-side'],
    execMode: 'live-cli',
    providers: {
      antigravity: {
        id: 'antigravity',
        name: 'Antigravity',
        short: 'AGY',
        models: [{ id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
      },
      claude: {
        id: 'claude',
        name: 'Claude Code',
        short: 'CLD',
        models: [{ id: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'max'] }],
      },
    },
    leads: [
      {
        id: 'lead-main',
        name: 'Main Lead',
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
        status: 'working',
        branch: 'main',
        messages: [],
        queue: { count: mainItems.length, previews: mainItems.map(({ id, text }) => ({ id, preview: text })) },
      },
      {
        id: 'lead-side',
        name: 'Side Lead',
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        status: 'working',
        branch: 'main',
        messages: [],
        queue: { count: sideItems.length, previews: sideItems.map(({ id, text }) => ({ id, preview: text })) },
      },
    ],
  };
  return { tui, calls };
}

test('TUI Up/Down enters queued-message edit mode, walks freely preserving edits, exits past #N, and saves via PATCH', async () => {
  const { tui, calls } = makeTuiFixture({
    'lead-main': [
      { id: 'q1', text: 'First queued prompt' },
      { id: 'q2', text: 'Second queued prompt' },
    ],
  });
  tui.ui.draft = 'unsent draft';
  tui.ui.cursor = tui.ui.draft.length;

  // First Up loads the most recent queued message (#2/2)
  tui.handleKey('', { name: 'up' });
  await settle();
  assert.equal(tui.ui.editingQueue?.queueId, 'q2');
  assert.equal(tui.ui.editingQueue?.index, 1);
  assert.equal(tui.ui.draft, 'Second queued prompt');

  // Rendered composer clearly shows EDIT QUEUED #2/2
  const frame = tui.buildFrame(120, 32).map(tui.stripAnsi).join('\n');
  assert.match(frame, /EDIT QUEUED #2\/2/);

  // Modify #2 in progress, step Up to #1/2, verify clamp at #1/2, then Down back to #2/2 retaining partial edit
  tui.ui.draft = 'Second queued prompt WIP';
  tui.ui.cursor = tui.ui.draft.length;
  tui.handleKey('', { name: 'up' });
  assert.equal(tui.ui.editingQueue?.queueId, 'q1');
  assert.equal(tui.ui.draft, 'First queued prompt');

  // Extra Up stays clamped at #1/2
  tui.handleKey('', { name: 'up' });
  assert.equal(tui.ui.editingQueue?.queueId, 'q1');
  assert.equal(tui.ui.draft, 'First queued prompt');

  // Down returns to #2/2 with our in-progress edit preserved
  tui.handleKey('', { name: 'down' });
  assert.equal(tui.ui.editingQueue?.queueId, 'q2');
  assert.equal(tui.ui.draft, 'Second queued prompt WIP');

  // Down past #2/2 exits edit mode cleanly and restores original unsent draft
  tui.handleKey('', { name: 'down' });
  assert.equal(tui.ui.editingQueue, null);
  assert.equal(tui.ui.draft, 'unsent draft');

  // Re-enter with Up, edit #2/2, and press Enter -> PATCHes q2 in place and restores unsent draft
  tui.handleKey('', { name: 'up' });
  await settle();
  assert.equal(tui.ui.editingQueue?.queueId, 'q2');
  tui.ui.draft = 'Second queued prompt revised';
  tui.ui.cursor = tui.ui.draft.length;
  tui.handleKey('', { name: 'return' });
  await settle();

  const patch = calls.find((c) => c.method === 'PATCH');
  assert.deepEqual(patch, {
    method: 'PATCH',
    pathname: '/api/leads/lead-main/queue/q2',
    body: { text: 'Second queued prompt revised' },
  });
  assert.equal(tui.ui.editingQueue, null);
  assert.equal(tui.ui.draft, 'unsent draft');
  assert.match(tui.ui.toast.msg, /Updated queued message #2/);
});

test('TUI Esc cancels queued edit without stopping the running lead, and 404 preserves user edits', async () => {
  const { tui, calls } = makeTuiFixture(
    { 'lead-main': [{ id: 'q1', text: 'Original queued text' }] },
    {
      patchHandler: () => Response.json({ error: 'queue_item_not_found' }, { status: 404 }),
    },
  );
  tui.ui.draft = 'my draft';
  tui.handleKey('', { name: 'up' });
  await settle();
  assert.equal(tui.ui.editingQueue?.queueId, 'q1');

  // Esc cancels edit, restores draft, and does NOT call /interrupt
  tui.handleKey('', { name: 'escape' });
  await settle();
  assert.equal(tui.ui.editingQueue, null);
  assert.equal(tui.ui.draft, 'my draft');
  assert.equal(calls.some((c) => c.pathname.includes('interrupt')), false);

  // Re-enter edit, modify text, hit Enter when server returns 404 -> keeps edited text in composer
  tui.handleKey('', { name: 'up' });
  await settle();
  tui.ui.draft = 'My carefully rewritten prompt';
  tui.handleKey('', { name: 'return' });
  await settle();
  assert.equal(tui.ui.editingQueue, null);
  assert.equal(tui.ui.draft, 'My carefully rewritten prompt');
  assert.match(tui.ui.toast.msg, /kept your text/i);
});

test('TUI Shift+Left walks panes even with queued messages, bare Left/Right never changes Effort, Alt+Up/Down steps Effort, Alt+Q toggles Enter busy mode, and Side Chat Up edits queue', async () => {
  const { tui, calls } = makeTuiFixture({
    'lead-main': [{ id: 'mq1', text: 'Main queued task' }],
    'lead-side': [{ id: 'sq1', text: 'Side queued task' }],
  });

  // Bare Left / Right on empty draft must NOT mutate Effort
  assert.equal(tui.ui.draft, '');
  const effortBefore = tui.ui.server.leads[0].effort;
  tui.handleKey('', { name: 'right' });
  tui.handleKey('', { name: 'left' });
  await settle();
  assert.equal(tui.ui.server.leads[0].effort, effortBefore);
  assert.equal(calls.some((c) => c.method === 'PATCH' && c.pathname === '/api/leads/lead-main' && c.body?.effort), false);

  // Alt+Up / Alt+Down step Effort (via PATCH /api/leads/lead-main)
  tui.handleKey('', { name: 'up', meta: true });
  await settle();
  assert.deepEqual(
    calls.find((c) => c.method === 'PATCH' && c.pathname === '/api/leads/lead-main' && c.body?.effort),
    { method: 'PATCH', pathname: '/api/leads/lead-main', body: { effort: 'xhigh' } },
  );
  tui.ui.server.leads[0].effort = 'xhigh';
  tui.handleKey('', { name: 'down', meta: true });
  await settle();
  const effortPatches = calls.filter((c) => c.method === 'PATCH' && c.pathname === '/api/leads/lead-main' && c.body?.effort);
  assert.deepEqual(effortPatches.at(-1)?.body, { effort: 'high' });
  tui.ui.server.leads[0].effort = 'high';

  // Alt+Q toggles Enter busy mode between steer and queue without sending a message
  assert.equal(tui.ui.enterBusyMode, 'steer');
  tui.ui.draft = 'Hold for next turn';
  tui.handleKey('', { name: 'q', meta: true });
  assert.equal(tui.ui.enterBusyMode, 'queue');
  assert.equal(calls.some((c) => c.pathname.endsWith('/message')), false);
  tui.handleKey('', { name: 'return' });
  await settle();
  const msgCall = calls.find((c) => c.pathname === '/api/leads/lead-main/message');
  assert.equal(msgCall?.body?.busyAction, 'queue');
  tui.handleKey('', { name: 'q', meta: true });
  assert.equal(tui.ui.enterBusyMode, 'steer');
  tui.ui.draft = '';

  // Top-row navigation wraps in both directions with a queued message and draft.
  tui.ui.showSideChats = false;
  tui.ui.draft = 'unsent draft';
  tui.handleKey('', { name: 'left', shift: true });
  assert.equal(tui.ui.editingQueue, null);
  assert.equal(tui.ui.view, 'hero');
  tui.handleKey('', { name: 'right', shift: true });
  assert.equal(tui.ui.view, 'leads');

  // Shift+Right also visits the open Side Chat, and its settings stay per-lead.
  tui.ui.showSideChats = true;
  tui.handleKey('', { name: 'right', shift: true });
  assert.equal(tui.ui.composerTarget, 'lead-side');
  assert.equal(tui.ui.draft, '');
  tui.handleKey('', { name: 'left', shift: true });
  assert.equal(tui.ui.draft, 'unsent draft');
  tui.handleKey('', { name: 'right', shift: true });
  const side = tui.ui.server.leads[1];
  tui.ui.server.fleetMode = 'normal';
  side.parallelism = 'normal';
  side.fleetMode = 'normal';
  tui.ui.server.teciApiActive = true;
  tui.ui.server.teciApiEnabled = true;
  tui.ui.server.teciNodes = 8;
  tui.ui.server.teciNodesSaved = 8;
  side.agents = 8;
  const firstSettingCall = calls.length;
  tui.handleKey('', { name: 'right', meta: true });
  await settle();
  side.parallelism = 'extra';
  side.fleetMode = 'extra';
  tui.handleKey('', { name: 'left', meta: true });
  await settle();
  side.parallelism = 'normal';
  side.fleetMode = 'normal';
  tui.handleKey('s', { name: 's', meta: true });
  await settle();
  tui.ui.server.teciNodes = 256;
  tui.ui.server.teciNodesSaved = 256;
  side.agents = 256;
  tui.handleKey('s', { name: 's', meta: true });
  await settle();
  await tui.handleSlashCommand('/fleet 12f');
  await tui.handleSlashCommand('/fleet 0f');
  await tui.handleSlashCommand('/fleet standard');
  await tui.handleSlashCommand('/fleet default max');
  await tui.handleSlashCommand('/teci 32n');
  assert.deepEqual(calls.slice(firstSettingCall).filter(c => ['PATCH', 'POST'].includes(c.method)), [
    { method: 'PATCH', pathname: `/api/leads/${side.id}`, body: { parallelism: 'extra', fleetCustomLimit: null } },
    { method: 'PATCH', pathname: `/api/leads/${side.id}`, body: { parallelism: 'normal', fleetCustomLimit: null } },
    { method: 'POST', pathname: '/api/settings', body: { teciNodes: 16 } },
    { method: 'POST', pathname: '/api/settings', body: { teciNodes: 1 } },
    { method: 'PATCH', pathname: `/api/leads/${side.id}`, body: { parallelism: 'normal', fleetCustomLimit: 12 } },
    { method: 'PATCH', pathname: `/api/leads/${side.id}`, body: { parallelism: 'normal', fleetCustomLimit: null } },
    { method: 'POST', pathname: '/api/settings', body: { fleetMode: 'max', fleetCustomLimit: null } },
    { method: 'POST', pathname: '/api/settings', body: { teciNodes: 32 } },
  ]);
  assert.equal(tui.ui.draft, '');

  // Plain Up still edits Side Chat's queue.
  tui.handleKey('', { name: 'up' });
  await settle();
  assert.equal(tui.ui.editingQueue?.leadId, 'lead-side');
  assert.equal(tui.ui.editingQueue?.queueId, 'sq1');
  assert.equal(tui.ui.draft, 'Side queued task');

  // Also test /queue modal Enter/e opens edit mode and /queue edit <n> <text> PATCHes directly
  tui.handleKey('', { name: 'escape' });
  await tui.handleSlashCommand('/queue');
  assert.equal(tui.ui.modal, 'queue');
  tui.handleKey('e', { name: 'e' });
  assert.equal(tui.ui.modal, null);
  assert.equal(tui.ui.editingQueue?.queueId, 'sq1');
  tui.handleKey('', { name: 'escape' });

  await tui.handleSlashCommand('/queue edit 1 Updated via slash');
  const slashPatch = calls.find((c) => c.method === 'PATCH' && c.pathname === '/api/leads/lead-side/queue/sq1');
  assert.deepEqual(slashPatch?.body, { text: 'Updated via slash' });
});

test('Composer omits raw n pill while Quota Saver / Offload exposes Fleet cap (f) and TECI scheduler cap (n) with coalesced saves, error revert, and 0n when off', async () => {
  const saves = [];
  const { tui, calls } = makeTuiFixture({}, {
    settingsHandler: (body) => new Promise(resolve => saves.push({ size: body.teciNodes, resolve })),
  });
  tui.ui.server.teciApiActive = true;
  tui.ui.server.teciApiEnabled = true;
  tui.ui.server.teciNodes = 8;
  tui.ui.server.teciNodesSaved = 8;
  tui.ui.server.fleetMode = 'normal';
  tui.ui.server.fleetCustomLimit = null;
  tui.ui.server.leads.forEach(l => { l.agents = 8; });
  tui.ui.server.telemetry = { localLlmReachable: true };
  const frame = () => tui.stripAnsi(tui.buildFrame(180, 40).join('\n'));
  const click = label => {
    frame();
    const hit = tui.ui.hitBoxes.find(h => h.label === label);
    assert.ok(hit, `expected hitbox ${label}`);
    hit.action();
  };
  const step = () => tui.handleKey('s', { name: 's', meta: true });
  const savedState = structuredClone(tui.ui.server);
  const ack = async index => {
    const { size, resolve } = saves[index];
    savedState.teciNodes = size;
    savedState.teciNodesSaved = size;
    savedState.leads.forEach(lead => { lead.agents = size; });
    resolve(Response.json({ ok: true, state: savedState }));
    await settle();
  };

  // Non-Hero Leads composer must NOT show raw `- 8n +` or `TECI 0n` pill (TECI effort uses Low/Med/High)
  tui.ui.view = 'leads';
  const leadsFrame = frame();
  assert.doesNotMatch(leadsFrame, /8n \+/);
  assert.doesNotMatch(leadsFrame, /TECI 0n/);

  // Quota Saver / Offload view exposes BOTH Fleet cap (f) and TECI scheduler cap (n)
  tui.ui.view = 'offload';
  assert.match(frame(), /f\(x\) \+/);
  assert.match(frame(), /8n \+/);
  click('FleetCap+');
  await settle();
  const fleetCapCall = calls.find((c) => c.method === 'POST' && c.pathname === '/api/settings' && c.body?.fleetCustomLimit === 1);
  assert.ok(fleetCapCall, 'Offload FleetCap+ writes hub fleetCustomLimit via /api/settings');

  click('Agents+');
  step();
  step();
  click('Agents-');
  assert.match(frame(), /32n \+/);
  assert.deepEqual(saves.map(s => s.size), [16]);
  tui.applyHubState(structuredClone(savedState));
  assert.match(frame(), /32n \+/);

  // Global n is shared across Main and Side Chat (switching composerTarget keeps 32n!)
  tui.ui.composerTarget = 'lead-side';
  assert.match(frame(), /32n \+/);
  await ack(0);
  assert.deepEqual(saves.map(s => s.size), [16, 32]);
  await ack(1);
  assert.match(frame(), /32n \+/);

  // Switch back to main, step 32 -> 64, verify error reverts cleanly to 32n
  tui.ui.composerTarget = 'main';
  assert.match(frame(), /32n \+/);
  step();
  assert.match(frame(), /64n \+/);
  assert.equal(saves.length, 3);
  saves[2].resolve(Response.json({ error: 'Save rejected' }, { status: 503 }));
  await settle();
  assert.match(frame(), /32n \+/);
  assert.match(tui.ui.toast.msg, /Save rejected/);

  // Alt+O Quota Saver & Offload modal exposes TECI API, Quota Saver Mode, Fleet Cap (f), and TECI Cap (n)
  tui.ui.modal = 'offload';
  tui.ui.modalIdx = 0;
  const modalFrame = frame();
  assert.match(modalFrame, /QUOTA SAVER & OFFLOAD/);
  assert.match(modalFrame, /Fleet Agent Cap \(f\)/);
  assert.match(modalFrame, /TECI Scheduler Cap \(n\)/);
  tui.ui.modal = null;

  // When TECI API is OFF, effective n is 0n globally and Alt+S does not write a live n change
  const offState = structuredClone(savedState);
  offState.teciApiActive = false;
  offState.teciApiEnabled = false;
  offState.teciNodes = 0;
  offState.teciNodesSaved = 32;
  offState.leads.forEach(l => { l.agents = 0; });
  tui.applyHubState(offState);
  assert.match(frame(), /0n \(off\)/);
  step();
  await settle();
  assert.equal(saves.length, 3, 'Alt+S while TECI API is OFF must not dispatch a live node write');
  assert.match(tui.ui.toast.msg, /0n/);

  // Turning TECI API back ON restores saved 32n immediately
  tui.applyHubState(structuredClone(savedState));
  assert.match(frame(), /32n \+/);
});

test('Real TUI process handles Up/Down arrows (ESC[A / ESC[B) to browse and edit a queued message end-to-end', { timeout: 20000 }, async (t) => {
  const queueItems = [
    { id: 'q-one', text: 'First item' },
    { id: 'q-two', text: 'Second item' },
  ];
  const patched = [];
  const main = {
    id: 'main',
    name: 'Main chat',
    provider: 'antigravity',
    status: 'working',
    messages: [],
    queue: { count: 2, previews: queueItems.map(({ id, text }) => ({ id, preview: text })) },
  };
  const state = { activeLeadId: main.id, sideLeadIds: [], leads: [main] };
  let stream;
  let onConnected;
  const connected = new Promise((r) => { onConnected = r; });

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/leads/main/queue') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, items: queueItems }));
    }
    if (req.method === 'PATCH' && req.url.startsWith('/api/leads/main/queue/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const qid = req.url.split('/').pop();
      patched.push({ qid, body });
      const target = queueItems.find((it) => it.id === qid);
      if (target) target.text = body.text;
      main.queue.previews = queueItems.map(({ id, text }) => ({ id, preview: text }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, leadId: 'main', queueId: qid }));
      stream?.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      return;
    }
    if (req.url.startsWith('/api/events')) {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      onConnected();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/state' ? state : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((r) => server.close(r)); });

  const child = spawn(process.execPath, [terminalPath, '--url', `http://127.0.0.1:${server.address().port}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null) child.kill(); });

  let out = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  const see = async (needle) => {
    const deadline = Date.now() + 12000;
    while (!stripVTControlCharacters(out).includes(needle)) {
      assert.ok(child.exitCode === null && Date.now() < deadline, `TUI did not render "${needle}"`);
      await delay(15);
    }
    out = '';
  };

  await see('Second item');
  await connected;

  // Send Up Arrow (ESC[A) -> opens edit mode for #2/2 ("Second item")
  child.stdin.write('\x1b[A');
  await see('EDIT QUEUED #2/2');

  // Send Up Arrow again -> steps to #1/2 ("First item")
  child.stdin.write('\x1b[A');
  await see('EDIT QUEUED #1/2');

  // Send Down Arrow (ESC[B) -> steps back to #2/2 ("Second item")
  child.stdin.write('\x1b[B');
  await see('EDIT QUEUED #2/2');

  // Append text and press Enter -> PATCHes q-two in place, leaving q-one untouched
  child.stdin.write(' edited\r');
  await see('Updated queued message #2');
  assert.deepEqual(patched, [{ qid: 'q-two', body: { text: 'Second item edited' } }]);
  assert.deepEqual(queueItems.map((it) => it.id), ['q-one', 'q-two']);
  assert.equal(queueItems[0].text, 'First item');

  child.stdin.write('\x1b[27;5u');
  assert.deepEqual(await closed, [0, null]);
});

test('Web UI queue rendering exposes Edit button & Up hint, queue helpers walk/preserve edits/PATCH cleanly, and Alt+Q toggles Enter busy mode', async () => {
  const queueSection = { dataset: {}, contains: () => false, closest: () => null, hidden: true, innerHTML: '' };
  const editSection = { dataset: {}, hidden: true, innerHTML: '' };
  const busyModeClasses = new Set();
  const busyModeBtn = {
    textContent: 'Enter: Steer',
    title: '',
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    classList: { toggle(cls, on) { if (on) busyModeClasses.add(cls); else busyModeClasses.delete(cls); } },
  };
  const input = { value: 'prior draft', focus() {}, setSelectionRange() {} };
  const calls = [];
  const toasts = [];
  const lead = {
    id: 'l-web',
    name: 'Web Lead',
    queue: {
      count: 2,
      previews: [
        { id: 'wq1', preview: 'Alpha queued' },
        { id: 'wq2', preview: 'Beta queued' },
      ],
    },
  };
  const renderCache = { chatQueue: '', chatQueueEdit: '' };

  const fns = loadFunctions('web/app.js', [
    'esc', 'leadQueueSignature', 'renderChatQueue', 'renderChatQueueEdit',
    'getQueueEditState', 'setQueueEditState', 'openQueueEditForLead',
    'cancelQueueEditForLead', 'saveQueueEditForLead',
    'updateEnterBusyModeUi', 'toggleEnterBusyMode',
  ], {
    $: (sel) => sel === '#chat-queue'
      ? queueSection
      : (sel === '#chat-queue-edit'
        ? editSection
        : (sel === '#main-input'
          ? input
          : (sel === '#btn-busy-mode' ? busyModeBtn : null))),
    $$: () => [],
    renderCache,
    document: { activeElement: null },
    scheduleStreamScrollBottom() {},
    activeLead: () => lead,
    sideWindowCache: new Map(),
    sideQueueEdits: new Map(),
    mainQueueEdit: null,
    queueEditReqSeq: 0,
    enterBusyMode: 'steer',
    recordDraft() {},
    showToast: (msg) => toasts.push(msg),
    renderSideQueueEditBanner() {},
    api: async (route, method = 'GET', body) => {
      calls.push({ route, method, body });
      if (method === 'GET') {
        return { items: [{ id: 'wq1', text: 'Alpha queued full' }, { id: 'wq2', text: 'Beta queued full' }] };
      }
      return { ok: true };
    },
  });

  fns.renderChatQueue(lead, { scrollHeight: 0, scrollTop: 0, clientHeight: 100 });
  assert.match(queueSection.innerHTML, /↑ to edit/);
  assert.match(queueSection.innerHTML, /data-edit-queue="wq1"/);
  assert.match(queueSection.innerHTML, /data-remove-queue="wq1"/);

  await fns.openQueueEditForLead('l-web', { inputEl: input });
  assert.equal(input.value, 'Beta queued full');
  assert.equal(editSection.hidden, false);
  assert.match(editSection.innerHTML, /Editing queued #2\/2/);

  // Modify #2 in progress, step Up to #1/2, verify clamp, step Down to #2/2 keeping partial edit, then Down past #2/2 to exit
  input.value = 'Beta queued WIP';
  await fns.openQueueEditForLead('l-web', { delta: -1, inputEl: input });
  assert.equal(input.value, 'Alpha queued full');
  assert.match(editSection.innerHTML, /Editing queued #1\/2/);

  await fns.openQueueEditForLead('l-web', { delta: -1, inputEl: input });
  assert.equal(input.value, 'Alpha queued full');
  assert.match(editSection.innerHTML, /Editing queued #1\/2/);

  await fns.openQueueEditForLead('l-web', { delta: 1, inputEl: input });
  assert.equal(input.value, 'Beta queued WIP');
  assert.match(editSection.innerHTML, /Editing queued #2\/2/);

  await fns.openQueueEditForLead('l-web', { delta: 1, inputEl: input });
  assert.equal(input.value, 'prior draft');
  assert.equal(editSection.hidden, true);

  // Re-open, step to #1/2, edit and save via PATCH
  await fns.openQueueEditForLead('l-web', { inputEl: input });
  await fns.openQueueEditForLead('l-web', { delta: -1, inputEl: input });
  input.value = 'Alpha queued updated';
  await fns.saveQueueEditForLead('l-web', input);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), {
    route: '/api/leads/l-web/queue/wq1',
    method: 'PATCH',
    body: { text: 'Alpha queued updated' },
  });
  assert.equal(input.value, 'prior draft');
  assert.equal(editSection.hidden, true);
  assert.ok(toasts.some((t) => /Updated queued message #1/.test(t)));

  // Alt+Q helper toggles Enter busy mode between Steer and Queue
  fns.toggleEnterBusyMode();
  assert.equal(busyModeBtn.textContent, 'Enter: Queue');
  assert.equal(busyModeBtn.attrs['aria-pressed'], 'true');
  assert.match(busyModeBtn.title, /Alt\+Q to switch to Steer/);
  fns.toggleEnterBusyMode();
  assert.equal(busyModeBtn.textContent, 'Enter: Steer');
  assert.equal(busyModeBtn.attrs['aria-pressed'], 'false');
  assert.match(busyModeBtn.title, /Alt\+Q to switch to Queue/);
});

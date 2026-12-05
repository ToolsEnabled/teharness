import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { completionTimestamp } from '../web/turn-timeline.js';
import { emptyReplyNote, isDoneNote } from '../web/turn-note.js';
import { vaultRequestSlot } from '../web/vault-chat.js';
import { loadFunctions, loadTui } from './ui-vm.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

test('completionTimestamp returns null while streaming, prefers completedAt/stoppedAt, and derives completion for older records', () => {
  assert.equal(completionTimestamp({ streaming: true, at: '2026-01-01T12:00:00.000Z', completedAt: '2026-01-01T12:05:00.000Z' }), null);
  assert.equal(
    completionTimestamp({ at: '2026-01-01T12:00:00.000Z', completedAt: '2026-01-01T12:07:30.000Z', elapsedSec: 12 }),
    '2026-01-01T12:07:30.000Z'
  );
  assert.equal(
    completionTimestamp({ at: '2026-01-01T12:00:00.000Z', stoppedAt: '2026-01-01T12:04:00.000Z' }),
    '2026-01-01T12:04:00.000Z'
  );
  assert.equal(
    completionTimestamp({ at: '2026-01-01T12:00:00.000Z', elapsedSec: 185 }),
    '2026-01-01T12:03:05.000Z'
  );
  assert.equal(completionTimestamp({ at: '2026-01-01T12:00:00.000Z' }), '2026-01-01T12:00:00.000Z');
});

test('web main and side chats show agent completion timestamps at the bottom, never in the top header', () => {
  const fmt = (iso) => (iso ? iso.slice(11, 16) : '');
  const lead = {
    id: 'lead-ts',
    name: 'Timestamps',
    provider: 'claude',
    mode: 'ACT',
    status: 'ready',
    messages: [
      { id: 'u1', role: 'user', text: 'Check this', at: '2026-01-01T09:10:00.000Z' },
      {
        id: 'a1',
        role: 'assistant',
        text: 'All done.',
        at: '2026-01-01T09:10:01.000Z',
        completedAt: '2026-01-01T09:14:22.000Z',
        elapsedSec: 261,
        steps: [{ label: 'Done', status: 'done' }],
      },
      {
        id: 'a2',
        role: 'assistant',
        streaming: true,
        text: 'Still working…',
        at: '2026-01-01T09:15:00.000Z',
      },
      {
        id: 'a3',
        role: 'assistant',
        text: '',
        statusLine: 'Done · worked in 1 tool step',
        at: '2026-01-01T09:16:00.000Z',
        completedAt: '2026-01-01T09:18:00.000Z',
      },
    ],
  };

  const gui = loadFunctions('web/app.js', [
    'esc', 'chatHistory', 'renderSingleMessageHtml', 'renderTurnTimeline', 'renderTurnFooter', 'buildSideWindowElement',
  ], {
    vaultRequestSlot, emptyReplyNote, isDoneNote, olderMessagesByLead: new Map(), expandedStepMsgs: new Set(),
    document: { createElement: () => ({ dataset: {}, querySelector: () => null }) },
    getProviderDisplayMeta: () => ({ name: 'Claude', short: 'Claude' }),
    resolveLeadModel: () => ({ label: 'Fixture' }), buildGroupedModelOptionsHtml: () => '',
    fmtTime: fmt, renderMd: (t) => `<p>${t}</p>`, renderLiveStatusLine: () => '',
    renderMessageSubscriptionBanner: () => '', renderStepsRibbon: () => '', renderThinkingDropdown: () => '',
    renderToolEventsDropdown: () => '', parseContractQuorum: () => ({ passedNodes: 0, totalNodes: 0, checks: [] }),
    renderQuorumGlyph: () => '', renderSideToolBadge: () => '', getLeadModelSelectValue: () => '',
  });

  // User message keeps timestamp in top header.
  const userHtml = gui.renderSingleMessageHtml(lead, lead.messages[0], true);
  const userHead = userHtml.match(/<div class="msg-head">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(userHead, /09:10/);

  // Completed assistant message: NO timestamp in top header, completion time at bottom inside turn-footer.
  const doneHtml = gui.renderSingleMessageHtml(lead, lead.messages[1], true);
  const doneHead = doneHtml.match(/<div class="msg-head">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.doesNotMatch(doneHead, /09:10|09:14/, 'assistant top header must not contain timestamp');
  assert.match(doneHtml, /<div class="turn-footer is-done">[\s\S]*<time class="turn-footer-time"[^>]*>09:14<\/time>/);
  assert.ok(doneHtml.indexOf('All done.') < doneHtml.indexOf('09:14'), 'completion timestamp appears after response body');

  // Streaming assistant message: no completion timestamp anywhere yet.
  const liveHtml = gui.renderSingleMessageHtml(lead, lead.messages[2], true);
  assert.doesNotMatch(liveHtml, /09:15/, 'streaming assistant reply shows no completion timestamp');

  // Empty-text completed assistant message (no turn-footer): completion timestamp at bottom via .msg-completed-at.
  const noteHtml = gui.renderSingleMessageHtml(lead, lead.messages[3], true);
  const noteHead = noteHtml.match(/<div class="msg-head">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.doesNotMatch(noteHead, /09:16|09:18/);
  assert.match(noteHtml, /<div class="msg-completed-at"><time class="turn-footer-time"[^>]*>09:18<\/time><\/div>/);

  // Side chat: user keeps top timestamp; completed agent moves completion timestamp to bottom (.side-msg-foot); streaming shows none.
  const sideHtml = gui.buildSideWindowElement(lead, false).innerHTML;
  const sideCards = [...sideHtml.matchAll(/<div class="side-msg [\s\S]*?(?=<div class="side-msg |$)/g)].map((m) => m[0]);
  assert.equal(sideCards.length, 4);
  assert.match(sideCards[0].match(/<div class="side-msg-meta">([\s\S]*?)<\/div>/)?.[1] || '', /09:10/);
  const sideDoneHead = sideCards[1].match(/<div class="side-msg-meta">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.doesNotMatch(sideDoneHead, /09:10|09:14/, 'side chat assistant header must not contain timestamp');
  assert.match(sideCards[1], /<div class="side-msg-foot"><time class="side-msg-time"[^>]*>09:14<\/time>/);
  assert.ok(sideCards[1].indexOf('All done.') < sideCards[1].indexOf('09:14'));
  assert.doesNotMatch(sideCards[2], /09:15/);
  assert.match(sideCards[3], /<div class="side-msg-foot"><time class="side-msg-time"[^>]*>09:18<\/time>/);
});

test('terminal main and side chats render agent completion timestamps at the bottom, not the top header', () => {
  const tui = loadTui();
  tui.ui.connected = true;
  tui.ui.showSideChats = true;
  const startIso = '2026-01-01T12:00:00.000Z';
  const doneIso = '2026-01-01T12:07:00.000Z';
  const clockFmt = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  const startClock = clockFmt.format(new Date(startIso));
  const doneClock = clockFmt.format(new Date(doneIso));

  const mainLead = {
    id: 'lead-main',
    name: 'Main',
    provider: 'claude',
    model: 'Fixture',
    status: 'ready',
    branch: 'main',
    messages: [
      { id: 'u1', role: 'user', text: 'Ship it', at: startIso },
      {
        id: 'a1',
        role: 'assistant',
        text: 'Shipped and verified.',
        at: startIso,
        completedAt: doneIso,
        elapsedSec: 420,
      },
    ],
  };
  const sideLead = {
    id: 'lead-side',
    name: 'Side',
    provider: 'codex',
    model: 'Fixture',
    status: 'ready',
    branch: 'main',
    messages: [
      {
        id: 's1',
        role: 'assistant',
        text: 'Side task finished.',
        at: startIso,
        completedAt: doneIso,
        elapsedSec: 420,
      },
    ],
  };
  tui.ui.server = {
    execMode: 'live-cli',
    activeLeadId: mainLead.id,
    sideLeadIds: [sideLead.id],
    leads: [mainLead, sideLead],
    providers: {
      claude: { id: 'claude', name: 'Claude', short: 'CLD' },
      codex: { id: 'codex', name: 'Codex', short: 'CDX' },
    },
  };

  const lines = tui.buildFrame(150, 36).map(tui.stripAnsi);
  const mainHeader = lines.find((l) => l.includes('● Claude'));
  const mainBody = lines.findIndex((l) => l.includes('Shipped and verified.'));
  const mainFooter = lines.findIndex((l) => l.includes('✓ Done') && l.includes(doneClock));
  assert.ok(mainHeader, 'main assistant header rendered');
  assert.ok(!mainHeader.includes(startClock) && !mainHeader.includes(doneClock),
    `main assistant header should not show timestamp: ${mainHeader}`);
  assert.ok(mainBody >= 0 && mainFooter > mainBody, 'main completion timestamp renders below response body');

  const sideHeaderIdx = lines.findIndex((l) => l.includes('● CDX'));
  const sideBodyIdx = lines.findIndex((l) => l.includes('Side task finished.'));
  const sideFootIdx = lines.findIndex((l, idx) => idx > sideBodyIdx && l.includes(doneClock) && l.includes('7m 00s'));
  assert.ok(sideHeaderIdx >= 0, 'side assistant header rendered');
  assert.ok(!lines[sideHeaderIdx].includes(startClock) && !lines[sideHeaderIdx].includes(doneClock),
    `side assistant header should not show timestamp: ${lines[sideHeaderIdx]}`);
  assert.ok(sideBodyIdx > sideHeaderIdx && sideFootIdx > sideBodyIdx, 'side completion timestamp renders below body');
});

test('hub records completedAt on finished live assistant turns', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-completed-at-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-completed-ws-'));
  const hub = createHarnessServer({
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl: () => {
      const p = new EventEmitter();
      p.stdin = new PassThrough();
      p.stdout = new PassThrough();
      p.stderr = new PassThrough();
      p.exitCode = null;
      p.kill = () => { if (p.exitCode === null) { p.exitCode = 0; p.emit('close', 0); } return true; };
      p.stdin.on('data', () => {
        setTimeout(() => {
          p.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'Completed cleanly.' }) + '\n');
        }, 60);
      });
      return p;
    },
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const post = async (route, body) => (await fetch(url + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })).json();
  const lead = (await post('/api/leads', { name: 'Clock', provider: 'claude', mode: 'ACT', workspace })).lead;
  await post(`/api/leads/${lead.id}/message`, { text: 'Reply', mode: 'ACT' });
  let msg;
  for (let i = 0; i < 200; i += 1) {
    const res = await (await fetch(`${url}/api/leads/${lead.id}`)).json();
    if (res.lead.status !== 'working') {
      msg = res.lead.messages.at(-1);
      break;
    }
    await delay(20);
  }
  assert.ok(msg?.completedAt, 'finished live message carries completedAt');
  assert.ok(Date.parse(msg.completedAt) >= Date.parse(msg.at), 'completedAt is at or after turn start');
});

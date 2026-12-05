// A lead turn reads in the order the agent worked (web/turn-timeline.js, both clients, and the hub record):
// response, the tool calls after it, the next response, ..., then one line saying how the turn ended.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  fmtDuration, shortToolName, splitSegments, toolNamesLine, toolSummary, turnFooterParts, turnOutcome, turnTimeline,
} from '../web/turn-timeline.js';
import { emptyReplyNote, isDoneNote } from '../web/turn-note.js';
import { vaultRequestSlot } from '../web/vault-chat.js';
import { loadFunctions, loadTui } from './ui-vm.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const SEP = '\n\n---\n\n';
const call = (name, seg, extra = {}) => ({ id: `t-${name}-${seg}-${Math.random()}`, kind: 'tool', name, input: '', status: 'done', durationMs: 400, seg, ...extra });

test('timeline: responses and the calls between them, in order; calls after the last response stay after it', () => {
  const msg = {
    text: ['Checking the deploy.', 'Deploy verified; reading the renderer.', 'Fixed and verified.'].join(SEP),
    toolEvents: [call('Bash', 1), call('Read', 1), call('Grep', 2), call('Bash', 2, { status: 'error' }), call('Edit', 2, { kind: 'edit' })],
  };
  const { entries, placed, pieces, outcome } = turnTimeline(msg);
  assert.equal(placed, true);
  assert.equal(pieces, 3);
  assert.equal(outcome.kind, 'done');
  assert.deepEqual(entries.map((e) => (e.type === 'say' ? `say:${e.text.slice(0, 8)}` : `tools:${e.events.length}`)),
    ['say:Checking', 'tools:2', 'say:Deploy v', 'tools:3', 'say:Fixed an']);
  assert.equal(entries.at(-1).final, true);
  // Calls made after the final response (an empty final result) are placed after it, not merged into the previous group.
  const tail = turnTimeline({ text: 'Narration.', toolEvents: [call('Bash', 0), call('Read', 1), call('Edit', 1)] });
  assert.deepEqual(tail.entries.map((e) => e.type), ['tools', 'say', 'tools']);
  // A turn saved before the hub recorded positions: one group of calls first, then the responses.
  const old = turnTimeline({ text: `A${SEP}B`, toolEvents: [{ name: 'Bash', status: 'done' }, { name: 'Read', status: 'done' }] });
  assert.equal(old.placed, false);
  assert.deepEqual(old.entries.map((e) => e.type), ['tools', 'say', 'say']);
  // Only the newest group of a running turn is live.
  const live = turnTimeline({ streaming: true, text: 'Working.', toolEvents: [call('Bash', 0), call('Read', 1, { status: 'running' })] });
  assert.deepEqual(live.entries.map((e) => [e.type, Boolean(e.live)]), [['tools', false], ['say', false], ['tools', true]]);
});

test('outcome and footer: an unfinished turn never reads as done, and the footer counts what the turn did', () => {
  assert.equal(turnOutcome({ streaming: true }).kind, 'live');
  assert.deepEqual(turnOutcome({ turnStatus: 'interrupted-by-restart' }), { kind: 'interrupted', label: 'Interrupted by restart' });
  assert.deepEqual(turnOutcome({ turnStatus: 'stopped: turn limit' }), { kind: 'stopped', label: 'Stopped: turn limit' });
  assert.equal(turnOutcome({ turnFailed: true }).kind, 'failed');
  assert.equal(turnOutcome({ turnStatus: 'waiting-for-reset' }).kind, 'waiting');
  assert.equal(turnOutcome({ turnStatus: 'steered' }).kind, 'steered');
  assert.equal(turnOutcome({}).kind, 'done');
  const events = [call('Bash', 0), call('Bash', 0, { status: 'error' }), call('Edit', 0, { kind: 'edit' }), { kind: 'notice', name: 'note' }];
  // The kept list is bounded; toolCallCount is how many calls the turn really made.
  const foot = turnFooterParts({ text: '', elapsedSec: 893, toolEvents: events, toolCallCount: 41 });
  assert.deepEqual(foot.parts, ['Done', '14m 53s', '41 tool calls', '1 failed', '1 edit', 'no written reply']);
  assert.deepEqual(turnFooterParts({ text: 'ok', toolEvents: [call('Read', 0)] }).parts, ['Done', '1 tool call']);
  const sum = toolSummary(events);
  assert.equal(sum.total, 3);
  assert.equal(toolNamesLine(sum), 'Bash ×2 · Edit');
  assert.equal(toolNamesLine(toolSummary([call('A', 0), call('B', 0), call('C', 0), call('D', 0)])), 'A · B · C · +1');
  assert.deepEqual(splitSegments(` A ${SEP}${SEP} B `), ['A', 'B']);
});

test('short tool names and durations', () => {
  assert.equal(shortToolName('mcp__tevault__vault_list'), 'vault_list');
  assert.equal(shortToolName('mcp__team-board__board_read'), 'board_read');
  assert.equal(shortToolName("/bin/bash -lc 'git status --short'"), 'git');
  assert.equal(shortToolName('FOO=1 /usr/bin/node --check x.mjs'), 'node');
  assert.equal(shortToolName(''), 'tool');
  assert.equal(fmtDuration(400), '400ms');
  assert.equal(fmtDuration(1400), '1.4s');
  assert.equal(fmtDuration(12_400), '12s');
  assert.equal(fmtDuration(185_000), '3m 05s');
  assert.equal(fmtDuration(3_720_000), '1h 02m');
  assert.equal(fmtDuration(-1), '');
});

const lead = { id: 'lead-t', name: 'Timeline fixture', provider: 'claude', mode: 'ACT', status: 'ready', messages: [] };
const reply = {
  id: 'a1', role: 'assistant', at: '2026-01-01T12:00:05Z', elapsedSec: 1.4, toolCallCount: 4,
  text: ['First, a quick check that the deploy finished.', 'Found the cause: the empty result erased the narration.', 'Fixed and verified.'].join(SEP),
  toolEvents: [call('Bash', 1), call('Read', 1), call('Bash', 2, { status: 'error' }), call('Edit', 2, { kind: 'edit' })],
  steps: [{ label: 'Plan', status: 'done' }, { label: 'Execute on Claude', status: 'done' }, { label: 'Verify', status: 'done' }],
};

function web() {
  return loadFunctions('web/app.js', ['esc', 'computerCardIdFromMessage', 'stripComputerCardDirective', 'renderComputerCardSlot', 'renderSingleMessageHtml', 'renderTurnTimeline', 'renderTurnFooter', 'renderStepsRibbon', 'renderToolEventsDropdown', 'traceInputRepeatsName'], {
    vaultRequestSlot, emptyReplyNote, isDoneNote, expandedStepMsgs: new Set(), expandedToolMsgs: new Set(), expandedToolItems: new Set(),
    codeBlockScope: 'chat', codeBlockMap: new Map(),
    getProviderDisplayMeta: () => ({ name: 'Claude', short: 'Claude' }), fmtTime: () => '', renderMd: (t) => `<p>${t}</p>`,
    renderLiveStatusLine: () => '', renderMessageSubscriptionBanner: () => '', renderThinkingDropdown: () => '',
    parseContractQuorum: () => ({ passedNodes: 0, totalNodes: 0, checks: [] }), renderQuorumGlyph: () => '',
  });
}

test('web: responses and tool groups interleave, then one footer line; steps fold into its details', () => {
  const gui = web();
  const html = gui.renderSingleMessageHtml(lead, reply, true);
  const order = [...html.matchAll(/class="(turn-say[^"]*|trace-block trace-tools-block[^"]*|turn-footer[^"]*)"/g)].map((m) => m[1].split(' ')[0]);
  assert.deepEqual(order.filter((c) => ['turn-say', 'trace-block', 'turn-footer'].includes(c)),
    ['turn-say', 'trace-block', 'turn-say', 'trace-block', 'turn-say', 'turn-footer']);
  assert.match(html, /data-toggle-tools="a1"/, 'the first group keeps the message id');
  assert.match(html, /data-toggle-tools="a1:g2"/);
  assert.match(html, /<span class="trace-tool-names">Bash · Edit<\/span>/);
  assert.match(html, /turn-footer is-done/);
  assert.match(html, /1\.4s<span class="turn-footer-dot">·<\/span>4 tool calls<span class="turn-footer-dot">·<\/span>1 failed<span class="turn-footer-dot">·<\/span>1 edit/);
  assert.doesNotMatch(html, /steps-ribbon/, 'the hub steps are details of a finished turn');
  assert.match(html, /data-toggle-steps="a1"/);
  assert.doesNotMatch(html, /msg-done-note|---/);
  // An empty final keeps nothing hidden: the footer says there was no written reply, never a bare "Done".
  const silent = gui.renderSingleMessageHtml(lead, { ...reply, text: '' }, true);
  assert.match(silent, /no written reply/);
  assert.doesNotMatch(silent, /msg-done-note/);
});

test('web: an interrupted or failed turn says so, and its unfinished steps are not ticked as done', () => {
  const gui = web();
  const interrupted = { ...reply, id: 'a2', turnStatus: 'interrupted-by-restart',
    steps: [{ label: 'Plan', status: 'done' }, { label: 'Execute on Claude', status: 'stopped', detail: 'interrupted by restart' }] };
  const html = gui.renderSingleMessageHtml(lead, interrupted, true);
  assert.match(html, /turn-footer is-interrupted/);
  assert.match(html, />Interrupted by restart</);
  const failed = gui.renderSingleMessageHtml(lead, { ...reply, id: 'a3', turnFailed: true }, true);
  assert.match(failed, /turn-footer is-failed/);
  const ribbon = gui.renderStepsRibbon({ id: 'a2', steps: interrupted.steps.concat({ label: 'Verify', status: 'failed' }) });
  assert.match(ribbon, /step-chip step-stopped">▲ Execute on Claude/);
  assert.match(ribbon, /step-chip step-failed">✕ Verify/);
});

test('web: a running turn shows what the running call is doing, and the hub steps stay one line', () => {
  const gui = web();
  const live = { ...reply, id: 'a4', streaming: true, text: 'Checking the deploy.',
    toolEvents: [call('Read', 1), { id: 'run', kind: 'tool', name: 'Bash', input: 'node --test tests/test_response_segments.mjs', status: 'running', seg: 1 }],
    steps: [{ label: 'Plan', status: 'done' }, { label: 'Execute on Claude', status: 'running' }] };
  const html = gui.renderSingleMessageHtml(lead, live, true);
  assert.match(html, /Running Bash…<\/span>\s*<span class="trace-run-count">\(1\/2\)<\/span>\s*<span class="trace-tool-preview">node --test tests\/test_response_segments\.mjs<\/span>/);
  assert.match(html, /steps-ribbon is-live/);
  assert.doesNotMatch(html, /steps-detail-list/, 'the pipeline steps do not unfold while the agent works');
  assert.doesNotMatch(html, /turn-footer/, 'no outcome line until the turn ends');
});

test('terminal: the same order, compact call rows, and an honest footer', () => {
  const tui = loadTui();
  tui.ui.connected = true;
  const msgs = [{ id: 'u1', role: 'user', text: 'Fix the chat output', at: '2026-01-01T12:00:00Z' }, reply,
    { ...reply, id: 'a2', text: '', turnStatus: 'interrupted-by-restart', at: '2026-01-01T12:01:00Z' }];
  tui.ui.server = { execMode: 'live-cli', activeLeadId: lead.id, leads: [{ ...lead, messages: msgs }], sideLeadIds: [] };
  const frame = tui.buildFrame(150, 60).map(tui.stripAnsi).join('\n');
  const at = (s) => { const i = frame.indexOf(s); assert.ok(i >= 0, `frame shows ${s}`); return i; };
  assert.ok(at('First, a quick check') < at('└ ✓ Bash') && at('└ ✓ Bash') < at('Found the cause') && at('Found the cause') < at('└ ✕ Bash')
    && at('└ ✕ Bash') < at('Fixed and verified.'), 'responses and calls interleave');
  assert.match(frame, /✓ Done · 1\.4s · 4 tool calls · 1 failed · 1 edit/);
  assert.match(frame, /▲ Interrupted by restart · 1\.4s · 4 tool calls · 1 failed · 1 edit · no written reply|▲ Interrupted by restart/);
  assert.doesNotMatch(frame, /\n.*┃\s*---\s/);
});

function fakeClaude() {
  const p = new EventEmitter();
  p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
  p.exitCode = null; p.lines = [];
  p.stdin.on('data', (c) => { p.lines.push(String(c)); });
  p.say = (o) => p.stdout.write(`${JSON.stringify(o)}\n`);
  p.kill = () => { if (p.exitCode === null) { p.exitCode = 0; p.emit('close', 0); } return true; };
  return p;
}

for (const emptyFinal of [false, true]) {
  test(`hub: a Claude turn keeps its narration${emptyFinal ? ' when the final result is empty' : ''}, places each call, and records thinking once`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-timeline-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'teh-timeline-ws-'));
    let proc;
    const hub = createHarnessServer({ port: 0, stateDir: dir, execMode: 'live-cli', readResources: healthyResources,
      localLlmUrl: 'http://127.0.0.1:1', detectCliOnPath: () => ({ installed: true }), spawnImpl: () => (proc = fakeClaude()) });
    const { url } = await hub.listen();
    t.after(async () => { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(workspace, { recursive: true, force: true }); });
    const api = async (route, body) => (await fetch(url + route, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)).json();
    const id = (await api('/api/leads', { name: 'Timeline', provider: 'claude', mode: 'ACT', workspace })).lead.id;
    await api(`/api/leads/${id}/message`, { text: 'Fix the chat output', mode: 'ACT' });
    for (let i = 0; i < 400 && !proc?.lines.length; i += 1) await sleep(10);
    assert.ok(proc?.lines.length, 'the hub started the Claude stream');
    const say = async (o) => { proc.say(o); await sleep(12); };
    let n = 0;
    const think = async (text) => {
      for (const part of text.match(/.{1,20}/gs)) await say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: part } } });
      await say({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: text }] } });
    };
    const speak = async (text) => {
      for (const part of text.match(/.{1,20}/gs)) await say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } } });
      await say({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    };
    const tool = async (name, input, output, isError = false) => {
      const tid = `toolu_${++n}`;
      await say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: tid, name, input }] } });
      await say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tid, content: output, is_error: isError }] } });
    };
    await say({ type: 'system', subtype: 'init', session_id: 'claude-timeline' });
    await think('**Checking the deploy**\nConfirm it before touching the UI.');
    await speak('First, a quick check that the deploy finished.');
    await tool('Bash', { command: 'systemctl --user show hub -p NRestarts' }, 'NRestarts=0');
    await think('**Tracing the empty reply**\nWhy was the text empty?');
    await speak('Found the cause.');
    await tool('Grep', { pattern: 'reconcileFinal', path: 'server' }, 'server/lib/response-segments.mjs:94');
    await tool('Bash', { command: 'node --check broken.mjs' }, 'SyntaxError', true);
    const final = 'Fixed and verified.';
    if (emptyFinal) await say({ type: 'result', subtype: 'success', result: '', usage: { input_tokens: 10, output_tokens: 5 } });
    else {
      await speak(final);
      await say({ type: 'result', subtype: 'success', result: final, usage: { input_tokens: 10, output_tokens: 5 } });
    }
    let leadState;
    for (let i = 0; i < 500; i += 1) {
      leadState = (await api(`/api/leads/${id}`)).lead;
      if (leadState.status !== 'working') break;
      await sleep(20);
    }
    const msg = (await api(`/api/leads/${id}/messages?limit=10`)).messages.at(-1);
    const expected = ['First, a quick check that the deploy finished.', 'Found the cause.', ...(emptyFinal ? [] : [final])];
    assert.deepEqual(splitSegments(msg.text), expected, 'the streamed responses are kept');
    assert.deepEqual(msg.toolEvents.map((e) => [e.name, e.seg]), [['Bash', 1], ['Grep', 2], ['Bash', 2]]);
    assert.equal(msg.toolCallCount, 3);
    assert.equal(msg.toolEvents.find((e) => e.name === 'Grep').input, 'reconcileFinal in server');
    // Each thinking block once (its deltas, not again as the whole block), blocks separated by a blank line.
    assert.equal(msg.thinking, '**Checking the deploy**\nConfirm it before touching the UI.\n\n**Tracing the empty reply**\nWhy was the text empty?');
    const foot = turnFooterParts(msg);
    assert.equal(foot.outcome.kind, 'done');
    assert.ok(foot.parts.includes('3 tool calls') && foot.parts.includes('1 failed'));
    assert.equal(foot.parts.includes('no written reply'), false);
  });
}

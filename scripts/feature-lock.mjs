#!/usr/bin/env node
// Preserve public features and preview performance. An intentional baseline
// change uses --update --reason "what the maintainer approved and why".
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { createStateStreamReader } from '../web/state-stream.js';
import { inspectSources } from './lib/feature-lock-inventory.mjs';
import { measureGuiIdle } from './lib/feature-lock-gui.mjs';
import {
  cliPath, jsonRequest, operatorHeaders, previewEnv, request, settings, signedInUrl, temporaryState, waitFor, withPreview,
} from './lib/feature-lock-preview.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASELINE = path.join(ROOT, 'tests', 'feature-lock.baseline.json');
const exec = promisify(execFile);
const CONDITIONAL_LEAD_TYPES = {
  cliSession: ['object'], isGitRepo: ['boolean'], remoteDiskNotice: ['string'],
};
const TYPE_ALTERNATIVES = {
  lead: { accountId: ['string'], customProviderId: ['string'], prStatus: ['object'] },
};
const BUDGETS = {
  stateBytes: 56000, stateMs: 50, leadMessages: 40,
  fullFramesPerPatchConnection: 2, settingPatchBytes: 2048,
  idleStreamSeconds: 20, idleStreamFrames: 2, idleStreamBytes: 4096,
  burstFramesPerSecond: 5,
  tuiStartupBytes: 48 * 1024, tuiBytesPerSecond: 4 * 1024, tuiFramesPerSecond: 5,
  guiTaskSeconds: 0.75, guiPaints: 320, guiIntervals: 0, guiOtherRaf: 0,
};
const AUDIT_ASSET_BYTES = {
  '/app.js': 246965, '/index.html': 44445, '/app.css': 81520,
  '/state-stream.js': 4255, '/collective-field.js': 15737, '/health': 1177,
};

export function jsonType(value) {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

function typeInventory(rows, alternatives = {}, optional = {}) {
  const keys = Object.keys(rows[0]).filter(key =>
    !Object.hasOwn(optional, key) && rows.every(row => Object.hasOwn(row, key)));
  return keys.sort().flatMap(key => {
    const types = new Set([...rows.map(row => jsonType(row[key])), ...(alternatives[key] || [])]);
    return [...types].sort().map(type => `${key}:${type}`);
  });
}

export function typeErrors(label, row, expected, { optional = false } = {}) {
  if (jsonType(row) !== 'object') return [`${label} must be a JSON object`];
  const types = new Map();
  for (const entry of expected) {
    const [key, type] = entry.split(':');
    if (!types.has(key)) types.set(key, []);
    types.get(key).push(type);
  }
  const errors = [];
  for (const [key, allowed] of types) {
    if (!Object.hasOwn(row, key)) {
      if (!optional) errors.push(`${label} missing ${key}`);
    } else if (!allowed.includes(jsonType(row[key]))) {
      errors.push(`${label}.${key} must be ${allowed.join(' or ')}, got ${jsonType(row[key])}`);
    }
  }
  return errors;
}

export function inventoryChanges(previous, current) {
  const removed = [];
  const added = [];
  for (const section of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const before = new Set(previous[section] || []);
    const after = new Set(current[section] || []);
    for (const value of before) if (!after.has(value)) removed.push(`${section}: ${value}`);
    for (const value of after) if (!before.has(value)) added.push(`${section}: ${value}`);
  }
  return { removed: removed.sort(), added: added.sort() };
}

export function lockArguments(args) {
  if (args.length === 0) return { update: false };
  if (args.length === 3 && args[0] === '--update' && args[1] === '--reason' && args[2].trim()) {
    return { update: true, reason: args[2].trim() };
  }
  throw new Error('Usage: node scripts/feature-lock.mjs [--update --reason "<text>"]');
}

export function validateWindow(lead) {
  assert.ok(Array.isArray(lead.messages), 'lead messages must be an array');
  assert.ok(lead.messages.length <= BUDGETS.leadMessages, 'lead messages must be windowed to 40');
  assert.ok(Number.isInteger(lead.messageCount) && Number.isInteger(lead.messagesOmitted), 'lead message counts must be integers');
  assert.equal(lead.messagesOmitted, Math.max(0, lead.messageCount - BUDGETS.leadMessages));
  assert.equal(lead.messageCount, lead.messages.length + lead.messagesOmitted);
}

function upperBound(value, max, label) {
  assert.ok(Number.isFinite(value) && value >= 0 && value <= max, `${label}: ${value} exceeds ${max}`);
}

function subscribe(url, route, reader) {
  const frames = [];
  const chunks = [];
  let pending = '';
  let error;
  const req = http.get(new URL(route, url), { headers: operatorHeaders(url) }, res => {
    if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('text/event-stream')) {
      error = new Error(`${route} did not return HTTP 200 SSE`);
      res.resume();
      return;
    }
    res.setEncoding('utf8');
    res.on('error', err => { error = err; });
    res.on('end', () => { error = new Error(`${route} closed unexpectedly`); });
    res.on('data', chunk => {
      const at = performance.now();
      chunks.push({ at, bytes: Buffer.byteLength(chunk) });
      reader?.push(chunk);
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const raw = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const event = raw.match(/^event: (.*)$/m)?.[1] || (raw.startsWith(':') ? 'comment' : 'message');
        const data = [...raw.matchAll(/^data: (.*)$/gm)].map(match => match[1]).join('\n');
        try {
          frames.push({ event, data: data ? JSON.parse(data) : null, bytes: Buffer.byteLength(raw) + 2, at });
        } catch {
          error = new Error(`${route} returned an invalid JSON frame`);
        }
      }
    });
  });
  req.on('error', err => { error = err; });
  return {
    frames,
    chunks,
    check() { if (error) throw error; },
    close() { req.destroy(); },
  };
}

export function summarizeIdleStream(stream, from, until) {
  const inWindow = ({ at }) => at >= from && at < until;
  const events = stream.frames.filter(frame => inWindow(frame) && frame.event !== 'comment').length;
  const bytes = stream.chunks.filter(inWindow).reduce((sum, chunk) => sum + chunk.bytes, 0);
  return { events, bytes };
}

export function peakFramesPerSecond(frames) {
  let peak = 0;
  let first = 0;
  for (let last = 0; last < frames.length; last++) {
    while (frames[last].at - frames[first].at >= 1000) first++;
    peak = Math.max(peak, last - first + 1);
  }
  return peak;
}

async function measureStreams(url, idleProbes) {
  const rebuilt = new Map();
  let resyncs = 0;
  const reader = createStateStreamReader({
    onState: state => rebuilt.set(state.stateSeq, state),
    onResync: () => { resyncs++; },
  });
  const patch = subscribe(url, '/api/events?patch=1', reader);
  const plain = subscribe(url, '/api/events');
  const events = stream => stream.frames.filter(frame => frame.event !== 'comment');
  const newest = stream => events(stream).at(-1);
  function checkConnections() { patch.check(); plain.check(); }
  async function changeTheme(uiTheme) {
    assert.equal((await settings(url, { uiTheme })).status, 200);
    return waitFor(() => {
      checkConnections();
      const frame = newest(plain);
      return frame && frame.data.stateSeq >= 0 && frame.data.uiTheme === uiTheme &&
        rebuilt.has(frame.data.stateSeq) && newest(patch);
    }, `both SSE streams to deliver ${uiTheme}`);
  }

  try {
    await waitFor(() => {
      checkConnections();
      return patch.frames.length && plain.frames.length;
    }, 'initial SSE frames');
    assert.equal(patch.frames[0].event, 'state');
    assert.equal(plain.frames[0].event, 'state');
    const original = patch.frames[0].data.uiTheme;
    const other = original === 'dark' ? 'light' : 'dark';
    await changeTheme(other);
    const single = await changeTheme(original);
    assert.equal(single.event, 'patch', 'single setting change after warmup must be a patch');
    upperBound(single.bytes, BUDGETS.settingPatchBytes, 'single setting patch bytes');

    const idleStart = performance.now();
    const idleDuration = BUDGETS.idleStreamSeconds * 1000;
    await Promise.all([sleep(idleDuration), idleProbes()]);
    checkConnections();
    const idle = summarizeIdleStream(patch, idleStart, idleStart + idleDuration);
    upperBound(idle.events, BUDGETS.idleStreamFrames, 'idle SSE event count');
    upperBound(idle.bytes, BUDGETS.idleStreamBytes, 'idle SSE bytes including keepalives');

    const burstStarts = [events(patch).length, events(plain).length];
    const burstStartTime = performance.now();
    const operations = [];
    for (let index = 0; index < 5; index++) {
      for (let item = 0; item < 8; item++) {
        // Settle each request immediately, even if it fails while the burst
        // scheduler is waiting to issue the remaining batches.
        operations.push(settings(url, { uiTheme: index % 2 ? original : other, turnTimeoutSec: 900 + index })
          .then(reply => ({ reply }), error => ({ error })));
      }
      if (index < 4) await sleep(Math.max(0, burstStartTime + 140 * (index + 1) - performance.now()));
    }
    const burstDuration = performance.now() - burstStartTime;
    const outcomes = await Promise.all(operations);
    const failure = outcomes.find(outcome => outcome.error);
    if (failure) throw failure.error;
    assert.ok(burstDuration <= 1000, `burst probe took ${burstDuration.toFixed(0)} ms to issue 40 writes`);
    assert.ok(outcomes.every(({ reply }) => reply.status === 200), 'burst settings updates must succeed');
    // Concurrent HTTP requests can finish in a different order than they start.
    const final = await jsonRequest(url, '/api/settings');
    assert.equal(final.status, 200);
    const { turnTimeoutSec, uiTheme } = final.json;
    assert.ok(Number.isInteger(turnTimeoutSec) && turnTimeoutSec >= 900 && turnTimeoutSec <= 904,
      'the effective timeout must come from the burst');
    assert.equal(uiTheme, turnTimeoutSec % 2 ? original : other, 'the effective theme must match the same burst write');
    await waitFor(() => {
      checkConnections();
      const frame = newest(plain);
      return frame?.data.turnTimeoutSec === turnTimeoutSec && frame.data.uiTheme === uiTheme &&
        rebuilt.has(frame.data.stateSeq);
    }, `both SSE streams to deliver the effective burst setting (${turnTimeoutSec}, ${uiTheme})`);
    const patchBurst = events(patch).slice(burstStarts[0]);
    const plainBurst = events(plain).slice(burstStarts[1]);
    assert.ok(patchBurst.length >= 2 && plainBurst.length >= 2, 'burst must exercise both subscribers');
    const patchPeak = peakFramesPerSecond(patchBurst);
    const plainPeak = peakFramesPerSecond(plainBurst);
    upperBound(patchPeak, BUDGETS.burstFramesPerSecond, 'patch stream burst frames/s');
    upperBound(plainPeak, BUDGETS.burstFramesPerSecond, 'plain stream burst frames/s');

    const patchEvents = events(patch);
    const fullFrames = patchEvents.filter(frame => frame.event === 'state').length;
    upperBound(fullFrames, BUDGETS.fullFramesPerPatchConnection, 'full frames on a patch connection');
    assert.ok(patchEvents.slice(0, fullFrames).every(frame => frame.event === 'state') &&
      patchEvents.slice(fullFrames).every(frame => frame.event === 'patch'), 'patch connection must send initial state then only patches');
    assert.equal(resyncs, 0, 'client patch reader should never request resync');
    for (const frame of events(plain)) {
      assert.equal(frame.event, 'state', 'plain stream must only send full state');
      assert.equal(jsonType(frame.data.stateSeq), 'number', 'SSE states must carry a numeric sequence');
      // Initial snapshots are made separately. Every shared push must match exactly.
      if (frame.data.stateSeq >= 0) {
        assert.deepEqual(rebuilt.get(frame.data.stateSeq), frame.data, `reconstructed SSE state at sequence ${frame.data.stateSeq}`);
      }
    }
    console.log(`SSE: ${fullFrames} full initial frames, ${single.bytes} B setting patch, ${idle.events} idle events / ${idle.bytes} B, burst ${patchPeak}/${plainPeak} patch/plain frames/s`);
  } finally {
    patch.close();
    plain.close();
  }
}

async function measureTui(url, dir) {
  if (process.platform === 'win32') {
    console.warn('TUI idle could not be checked: Unix PTY unavailable on Windows.');
    return;
  }
  let stdout;
  try {
    ({ stdout } = await exec(process.env.TEHARNESS_FEATURE_LOCK_PYTHON || 'python3', [
      '-I', '-B', path.join(ROOT, 'tests', 'feature-lock-pty.py'), process.execPath,
      path.join(ROOT, 'tui', 'teharness-tui.mjs'), url,
    ], { cwd: dir, env: { ...previewEnv(dir), PATH: process.env.PATH }, timeout: 14000 }));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.warn('TUI idle could not be checked: python3 unavailable.');
    return;
  }
  const result = JSON.parse(stdout);
  if (result.unavailable) {
    console.warn(`TUI idle could not be checked: ${result.unavailable}.`);
    return;
  }
  upperBound(result.startupBytes, BUDGETS.tuiStartupBytes, 'TUI startup bytes');
  upperBound(result.bytesPerSecond, BUDGETS.tuiBytesPerSecond, 'TUI idle bytes/s');
  upperBound(result.framesPerSecond, BUDGETS.tuiFramesPerSecond, 'TUI idle frames/s');
  console.log(`TUI idle: ${result.startupBytes} B startup, ${result.bytesPerSecond.toFixed(1)} B/s, ${result.framesPerSecond.toFixed(2)} frames/s`);
}

async function optionalGui(url, dir) {
  const playwrightPath = process.env.PLAYWRIGHT_PATH;
  if (!playwrightPath) {
    console.warn('GUI idle could not be checked: PLAYWRIGHT_PATH is unset.');
    return;
  }
  const result = await measureGuiIdle(await signedInUrl(url), previewEnv(dir), {
    playwrightPath: path.resolve(playwrightPath),
    executablePath: process.env.TEHARNESS_FEATURE_LOCK_CHROME || undefined,
  });
  if (result.unavailable) {
    console.warn(`GUI idle could not be checked: ${result.unavailable}.`);
    return;
  }
  upperBound(result.taskSeconds, BUDGETS.guiTaskSeconds, 'GUI idle task seconds');
  upperBound(result.paints, BUDGETS.guiPaints, 'GUI idle canvas paints');
  upperBound(result.intervals, BUDGETS.guiIntervals, 'GUI idle interval callbacks');
  upperBound(result.otherRaf, BUDGETS.guiOtherRaf, 'GUI idle animation frames outside collective-field.js');
  console.log(`GUI idle: ${result.taskSeconds.toFixed(3)} task seconds, ${result.paints} paints, ${result.intervals} interval callbacks, ${result.otherRaf} other animation frames`);
}

async function checkRuntime(url, dir, routes, expected) {
  // Warm the HTTP client before measuring the server's steady preview responses.
  const health = await jsonRequest(url, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.service, 'teharness');
  assert.equal(health.json.execMode, 'preview');

  let state;
  let maxBytes = 0;
  let maxMs = 0;
  const samples = expected ? 5 : 1;
  for (let index = 0; index < samples; index++) {
    const reply = await jsonRequest(url, '/api/state');
    assert.equal(reply.status, 200);
    state = reply.json;
    assert.equal(state.leads?.length, 4, 'state size fixture needs four preview leads');
    for (const lead of state.leads) validateWindow(lead);
    maxBytes = Math.max(maxBytes, reply.bytes.length);
    maxMs = Math.max(maxMs, reply.ms);
  }
  // A reasoned inventory update captures the public shape. The normal check
  // enforces the same fixed performance budgets regardless of baseline edits.
  if (expected) {
    upperBound(maxBytes, BUDGETS.stateBytes, 'fresh /api/state bytes');
    upperBound(maxMs, BUDGETS.stateMs, 'fresh /api/state response ms');
    console.log(`State: ${maxBytes} B, ${maxMs.toFixed(1)} ms maximum across five reads`);
  }

  const leadId = encodeURIComponent(state.leads[0].id);
  const previewReads = [
    '/api/telogins', '/api/connect', '/api/connected-computers', '/api/computers',
    '/api/models', '/api/workspaces', '/api/settings', '/api/doctor', `/api/leads/${leadId}/messages`,
  ];
  for (const route of previewReads) {
    const template = route.replace(`/api/leads/${leadId}/`, '/api/leads/:id/');
    if (routes.includes(`GET ${template}`)) assert.equal((await jsonRequest(url, route)).status, 200, route);
  }
  const missing = await jsonRequest(url, '/api/feature-lock-no-such-route');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, 'not_found');
  const refused = await settings(url, { uiTheme: 'light' }, { origin: 'https://other-origin.invalid' });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error, 'request_refused');
  const index = await request(url, '/');
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'] || '', /^text\/html\b/);
  const head = await request(url, '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.bytes.length, 0);

  const shapes = {
    state: typeInventory([state]),
    lead: typeInventory(state.leads, TYPE_ALTERNATIVES.lead, CONDITIONAL_LEAD_TYPES),
    health: typeInventory([health.json]),
    optionalLead: Object.entries(CONDITIONAL_LEAD_TYPES).flatMap(([key, types]) => types.map(type => `${key}:${type}`)),
  };
  const requirements = expected || shapes;
  const shapeErrors = [
    ...typeErrors('/api/state', state, requirements.state),
    ...typeErrors('/health', health.json, requirements.health),
    ...state.leads.flatMap((lead, index) => [
      ...typeErrors(`leads[${index}]`, lead, requirements.lead),
      ...typeErrors(`leads[${index}]`, lead, requirements.optionalLead, { optional: true }),
    ]),
  ];
  if (!expected || shapeErrors.length) return { shapes, shapeErrors };

  for (const [asset, measured] of Object.entries(AUDIT_ASSET_BYTES)) {
    const reply = asset === '/health' ? health : await request(url, asset);
    assert.equal(reply.status, 200, asset);
    if (reply.bytes.length > measured * 1.15) {
      console.warn(`Asset warning: ${asset} grew from ${measured} B to ${reply.bytes.length} B (over 15%)`);
    }
  }
  await measureStreams(url, async () => {
    const results = await Promise.allSettled([measureTui(url, dir), optionalGui(url, dir)]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  });
  return { shapes, shapeErrors };
}

async function main() {
  const { update, reason } = lockArguments(process.argv.slice(2));
  let baseline;
  try {
    baseline = JSON.parse(await fs.readFile(BASELINE, 'utf8'));
  } catch (error) {
    if (!(update && error.code === 'ENOENT')) throw error;
  }
  if (baseline && (baseline.version !== 1 || !baseline.features || !baseline.shapes || !Array.isArray(baseline.changelog))) {
    throw new Error('Invalid feature-lock baseline');
  }
  if (baseline && !update) assert.deepEqual(baseline.budgets, BUDGETS, 'baseline and enforced budgets differ');
  const { inventory, errors, warnings } = await temporaryState(async dir => {
    const options = { cwd: dir, env: previewEnv(dir), timeout: 5000 };
    const { stdout: help } = await exec(process.execPath, [cliPath(ROOT), '--help'], options);
    const { stdout: version } = await exec(process.execPath, [cliPath(ROOT), '--version'], options);
    assert.match(version.trim(), /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/);
    return inspectSources(ROOT, help);
  });
  for (const warning of warnings) console.warn(warning);
  const staticChanges = inventoryChanges(baseline?.features || {}, inventory);
  if (errors.length || (!update && staticChanges.removed.length)) {
    assert.fail([...errors, ...staticChanges.removed.map(item => `Removed ${item}`)].join('\n'));
  }

  const { shapes, shapeErrors } = await temporaryState(dir => withPreview(ROOT, dir,
    url => checkRuntime(url, dir, inventory.routes, update ? null : baseline.shapes),
    { onPid: (pid, url) => console.log(`Private preview hub PID ${pid} at ${url}`) }));
  const shapeChanges = inventoryChanges(baseline?.shapes || {}, shapes);
  if (shapeErrors.length) assert.fail(shapeErrors.join('\n'));
  const added = [...staticChanges.added, ...shapeChanges.added];
  const removed = [...staticChanges.removed, ...shapeChanges.removed];
  if (update) {
    const changelog = [...(baseline?.changelog || []), { at: new Date().toISOString(), reason, removed, added }];
    const output = JSON.stringify({ version: 1, features: inventory, shapes, budgets: BUDGETS, changelog }, null, 2) + '\n';
    const parent = path.dirname(BASELINE);
    await temporaryState(async dir => {
      const staged = path.join(dir, 'baseline.json');
      await fs.writeFile(staged, output, { flag: 'wx' });
      await fs.rename(staged, BASELINE);
    }, parent);
    console.log(`Feature baseline updated (${added.length} added, ${removed.length} removed)`);
  } else {
    for (const feature of added) console.log(`Added outside baseline: ${feature}`);
    console.log('Feature lock passed');
  }
}

const isDirectFeatureLockEntry = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (isDirectFeatureLockEntry) {
  main().catch(error => {
    const regression = error instanceof assert.AssertionError;
    console.error(`Feature lock ${regression ? 'failed' : 'could not be checked'}: ${error.message}`);
    process.exitCode = regression ? 1 : 2;
  });
}

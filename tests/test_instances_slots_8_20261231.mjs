import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openHub, tempDir, cleanup } from './fixture-local-lead.mjs';

const BY_HAND = { 'x-teharness-client': 'terminal' };

function startMock(t, tag) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') return res.writeHead(404).end();
      if (req.url === '/v1/auth/session') { req.resume(); res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); return; }
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `OK_${tag}` } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}/v1`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

test('probe instances mutating endpoints', async (t) => {
  const dir = tempDir(t, 'probe');
  const stateDir = path.join(dir, 'state');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const mockDesktop = await startMock(t, 'desktop');
  const mockSlot1 = await startMock(t, 'slot1');
  const mockSlot2 = await startMock(t, 'slot2');
  cleanup(t, async () => { await mockDesktop.close(); await mockSlot1.close(); await mockSlot2.close(); });

  const slotStateFile = path.join(dir, 'fake-slots.json');
  fs.writeFileSync(slotStateFile, JSON.stringify({ 1: null, 2: null }));
  const fakeRunner = path.join(dir, 'fake-runner.mjs');
  fs.writeFileSync(fakeRunner, `#!/usr/bin/env node
import fs from 'node:fs';
const stateFile = ${JSON.stringify(slotStateFile)};
const urls = { desktop: ${JSON.stringify(mockDesktop.url)}, 1: ${JSON.stringify(mockSlot1.url)}, 2: ${JSON.stringify(mockSlot2.url)} };
const args = process.argv.slice(2);
const sub = args[0] || '';
const getFlag = (name, def = null) => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : def; };
const load = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
if (sub === 'status') {
  const st = load();
  console.log(JSON.stringify({ ok: true, desktop: { healthy: true }, colab_auth: { authenticated: true, balance_cu: 800 },
    slots: {
      1: st[1] ? { active: true, healthy: true, ...st[1], port: 19110, endpoint_url: urls[1] } : { active: false, healthy: false, port: 19110 },
      2: st[2] ? { active: true, healthy: true, ...st[2], port: 18111, endpoint_url: urls[2] } : { active: false, healthy: false, port: 18111 },
    } }));
  process.exit(0);
}
if (sub === 'launch') {
  const target = getFlag('--target', 'desktop');
  const quant = getFlag('--quant', 'UD-IQ2_XS');
  const reqSlot = getFlag('--slot', 'auto');
  const st = load();
  if (target === 'desktop') {
    if (args.includes('--stop-colab')) { st[1] = null; st[2] = null; save(st); }
    console.log(JSON.stringify({ ok: true, target: 'desktop', endpoint_url: urls.desktop, reused_allocation: false }));
    process.exit(0);
  }
  let chosen = null; let reused = false;
  if (reqSlot === 'auto') {
    if (st[1]?.target === target) { chosen = 1; reused = true; }
    else if (st[2]?.target === target) { chosen = 2; reused = true; }
    else if (!st[1]) chosen = 1;
    else if (!st[2]) chosen = 2;
    else { console.log(JSON.stringify({ ok: false, code: 'ALL_SLOTS_FULL', error: 'Both Colab slots are busy.' })); process.exit(1); }
  } else {
    chosen = Number(reqSlot) === 2 ? 2 : 1;
    reused = Boolean(st[chosen]?.target === target);
  }
  st[chosen] = { target, quant, gpu: target.toUpperCase() };
  save(st);
  console.log(JSON.stringify({ ok: true, target, slot: chosen, endpoint_url: urls[chosen], reused_allocation: reused, gpu_live: target.toUpperCase() }));
  process.exit(0);
}
if (sub === 'stop') {
  const reqSlot = getFlag('--slot', 'all');
  const st = load();
  if (reqSlot === '1') st[1] = null; else if (reqSlot === '2') st[2] = null; else { st[1] = null; st[2] = null; }
  save(st);
  console.log(JSON.stringify({ ok: true, slot: reqSlot, stopped_sessions: [reqSlot] }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`, { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: fakeRunner, accountLabel: 'probe', desktopBaseUrl: mockDesktop.url,
    colabSlot1BaseUrl: mockSlot1.url, colabSlot2BaseUrl: mockSlot2.url,
  }), { mode: 0o600 });

  const hub = await openHub(t, stateDir, workDir, { execMode: 'live-cli', probeVersionsOnStart: false, attachConnectors: false });
  const log = (name, r) => console.log(`[${name}] status=${r.status} ok=${r.json?.ok} code=${r.json?.code || r.json?.error || ''} msg=${String(r.json?.message || r.json?.error || '').slice(0, 120)}`);

  await hub.api('/api/telogins', { action: 'add_custom_provider', id: 'cp-probe', kind: 'api-key', protocol: 'openai', label: 'Probe', baseUrl: mockDesktop.url, model: 'probe-model', apiKey: 'local_dummy_key_0000' });
  const mkLead = async (name) => (await hub.api('/api/leads', { name, provider: 'custom', customProviderId: 'cp-probe', workspace: workDir, mode: 'ACT', fleetMode: 'native' })).json.lead;
  const leadA = await mkLead('Probe A');
  const leadB = await mkLead('Probe B');

  // 1. invalid preset
  let r = await hub.api('/api/instances/launch', { leadId: leadA.id, presetId: 'nope-preset', slot: 'auto' }, { headers: BY_HAND });
  log('launch bad preset', r); assert.equal(r.status, 400, JSON.stringify(r.json).slice(0, 300));

  // 2. invalid slot 9
  r = await hub.api('/api/instances/launch', { leadId: leadA.id, presetId: 'g4-squad-4', slot: 9 }, { headers: BY_HAND });
  log('launch slot 9', r); assert.equal(r.json.ok, false);

  // 3. launch A g4 auto -> slot 1
  r = await hub.api('/api/instances/launch', { leadId: leadA.id, presetId: 'g4-squad-4', slot: 'auto' }, { headers: BY_HAND });
  log('launch A g4', r); assert.equal(r.json.ok, true, JSON.stringify(r.json).slice(0, 400)); assert.equal(r.json.slot, 1);

  // 4. launch B l4 auto -> slot 2
  r = await hub.api('/api/instances/launch', { leadId: leadB.id, presetId: 'l4-balanced-4bit', slot: 'auto' }, { headers: BY_HAND });
  log('launch B l4', r); assert.equal(r.json.ok, true, JSON.stringify(r.json).slice(0, 400)); assert.equal(r.json.slot, 2);

  // 5. stop slot 1 -> A falls back, B untouched
  r = await hub.api('/api/instances/stop', { slot: 1 }, { headers: BY_HAND });
  log('stop slot 1', r); console.log('  stop1 json:', JSON.stringify(r.json).slice(0, 300));
  const pool1 = await hub.api('/api/instances/pool');
  console.log('  pool after stop1: slots1.active=', pool1.json.slots?.[1]?.active, 'slots2.active=', pool1.json.slots?.[2]?.active);

  // 6. stop invalid slot
  r = await hub.api('/api/instances/stop', { slot: 99 }, { headers: BY_HAND });
  log('stop slot 99', r);

  // 7. attach B (already bound) -> expect slot-full or ok?
  r = await hub.api('/api/instances/attach', { slot: 2, leadId: leadB.id, leadAction: 'bind' }, { headers: BY_HAND });
  log('attach B slot2 bind', r); console.log('  attach json:', JSON.stringify(r.json).slice(0, 300));

  // 8. detach B
  r = await hub.api('/api/instances/detach', { leadId: leadB.id }, { headers: BY_HAND });
  log('detach B', r); console.log('  detach json:', JSON.stringify(r.json).slice(0, 300));

  // 9. race with no targets
  r = await hub.api('/api/instances/race', { targets: [] }, { headers: BY_HAND });
  log('race empty', r);

  // 10. hot-swap: slots 3-8 must pass slot validation (regression: was hard-coded 0-2)
  r = await hub.api('/api/instances/hot-swap', { leadId: leadA.id, presetId: 'desktop-solo', slot: 5 }, { headers: BY_HAND });
  log('hot-swap slot 5', r); assert.notEqual(r.json.code, 'INVALID_SLOT', 'slot 5 must be accepted by hot-swap');
  r = await hub.api('/api/instances/hot-swap', { leadId: leadA.id, presetId: 'desktop-solo', slot: 9 }, { headers: BY_HAND });
  log('hot-swap slot 9', r); assert.equal(r.json.code, 'INVALID_SLOT', 'slot 9 must be rejected');
  r = await hub.api('/api/instances/hot-swap', { leadId: 'nope', presetId: 'desktop-solo' }, { headers: BY_HAND });
  log('hot-swap unknown lead', r);

  // 11. cancel with no launch in progress
  r = await hub.api('/api/instances/cancel', {}, { headers: BY_HAND });
  log('cancel idle', r);

  // 12. rentals/active + managed
  r = await hub.api('/api/instances/rentals/active');
  log('rentals/active', r);
  r = await hub.api('/api/instances/managed');
  log('managed', r);

  // 13. estimate bad preset
  r = await hub.api('/api/instances/estimate', { presetId: 'nope' });
  log('estimate bad preset', r); console.log('  estimate:', JSON.stringify(r.json).slice(0, 300));

  // 14. limit invalid
  r = await hub.api('/api/instances/limit', { limit: 'banana' }, { headers: BY_HAND });
  log('limit banana', r);

  // 15. tools invalid
  r = await hub.api('/api/instances/tools', { tools: 'nope' }, { headers: BY_HAND });
  log('tools nope', r);

  console.log('PROBE DONE');
});

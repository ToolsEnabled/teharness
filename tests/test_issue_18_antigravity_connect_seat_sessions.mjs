import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { missingConversationFailure, corruptedSessionFailure } from '../server/lib/subscription-continuation.mjs';

const GiB = 1024 ** 3;

test('Issue 18: Antigravity Connect leads preserve per-seat conversations across seat rotations (with and without peer seat telemetry) while still evicting genuinely corrupted sessions', async (t) => {
  assert.ok(missingConversationFailure('antigravity', { status: 'failed', text: 'ANTIGRAVITY_EXIT conversation "11111111-2222-3333-4444-555555555555" not found (exit code 1)' }));
  assert.equal(missingConversationFailure('antigravity', { status: 'failed', text: 'unpaired tool call in history' }), null);
  assert.ok(corruptedSessionFailure('antigravity', { status: 'failed', text: 'unpaired tool call in history' }));

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-issue18-')));
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'issue18-token\n', { mode: 0o600 });

  const modernPair = 'pair-' + 'a'.repeat(32);
  const legacyPair = 'pair-' + 'b'.repeat(32);

  let modernActiveSeat = 'seat-alpha';
  let legacyActiveSeat = 'seat-1';
  let forceUnpairedCorruptionOnce = false;

  // Simulated per-seat conversation directories on the two remote Connect computers
  const modernSeatStore = {
    'seat-alpha': new Set(),
    'seat-beta': new Set(),
  };
  const legacySeatStore = {
    'seat-1': new Set(),
    'seat-2': new Set(),
  };

  let modernSeq = 0;
  let legacySeq = 0;
  const submitted = [];
  const contracts = new Map();

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call') {
        const body = raw ? JSON.parse(raw) : {};
        if (body.op === 'status') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [
                {
                  pairId: modernPair,
                  computerId: 'device-linux-modern',
                  name: 'Linux-Desktop-Modern',
                  state: 'connected',
                  folder: '/home/user/Work',
                  platform: 'linux',
                  allowWorkers: true,
                  workAllowed: true,
                  clis: ['agy'],
                },
                {
                  pairId: legacyPair,
                  computerId: 'device-linux-legacy',
                  name: 'Linux-Desktop-Legacy',
                  state: 'connected',
                  folder: '/home/user/Work',
                  platform: 'linux',
                  allowWorkers: true,
                  workAllowed: true,
                  clis: ['agy'],
                },
              ],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          const isModern = body.pairId === modernPair;
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'linux',
              arch: 'x64',
              cliCapabilities: { gemini: true },
              reverseMcpCapabilities: { gemini: true },
              ...(isModern ? { providerSeats: { gemini: modernActiveSeat } } : {}),
              resources: {
                cpuCount: 16,
                cpuBusyPercent: 8,
                totalMemBytes: 32 * GiB,
                availMemBytes: 24 * GiB,
                freeDiskBytes: 200 * GiB,
              },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const directTransport = {
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        const contract = structuredClone(args.contract || {});
        submitted.push({ pairId, contract });
        const cid = `fc_i18_${submitted.length}`;
        const requestedTid = contract.session?.threadId || null;

        if (pairId === modernPair) {
          // If session.seatKey is supplied and healthy, modern runtime honors it; here we test forced active-seat rotation too
          const seat = modernActiveSeat;
          const storeSet = modernSeatStore[seat];
          if (requestedTid && !storeSet.has(requestedTid)) {
            const failRec = {
              contractId: cid,
              status: 'failed',
              revision: 1,
              execution: { seatKey: seat },
              failure: { code: 'ANTIGRAVITY_EXIT', message: `ANTIGRAVITY_EXIT conversation "${requestedTid}" not found (exit code 1)` },
            };
            contracts.set(cid, failRec);
            return failRec;
          }
          const tid = requestedTid || `conv-${seat}-${++modernSeq}`;
          storeSet.add(tid);
          const okRec = {
            contractId: cid,
            status: 'completed',
            revision: 1,
            sessionId: tid,
            execution: { sessionId: tid, seatKey: seat },
            reportedOutcome: { items: [{ text: `MODERN_OK_${seat}_${tid}` }] },
          };
          contracts.set(cid, okRec);
          return okRec;
        }

        // Legacy peer: reports NO providerSeats and NO execution.seatKey
        const seat = legacyActiveSeat;
        const storeSet = legacySeatStore[seat];
        if (requestedTid && forceUnpairedCorruptionOnce) {
          forceUnpairedCorruptionOnce = false;
          const corruptRec = {
            contractId: cid,
            status: 'failed',
            revision: 1,
            failure: { code: 'ANTIGRAVITY_EXIT', message: 'unpaired tool call in persisted conversation' },
          };
          contracts.set(cid, corruptRec);
          return corruptRec;
        }
        if (requestedTid && !storeSet.has(requestedTid)) {
          const failRec = {
            contractId: cid,
            status: 'failed',
            revision: 1,
            failure: { code: 'ANTIGRAVITY_EXIT', message: `ANTIGRAVITY_EXIT conversation "${requestedTid}" not found (exit code 1)` },
          };
          contracts.set(cid, failRec);
          return failRec;
        }
        const tid = requestedTid || `conv-legacy-${seat}-${++legacySeq}`;
        storeSet.add(tid);
        const okRec = {
          contractId: cid,
          status: 'completed',
          revision: 1,
          sessionId: tid,
          reportedOutcome: { items: [{ text: `LEGACY_OK_${seat}_${tid}` }] },
        };
        contracts.set(cid, okRec);
        return okRec;
      }
      if (method === 'inspect') {
        return contracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      }
      return { ok: true };
    },
  };

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
    readResources: () => ({
      availableBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      load1m: 0.5,
      cores: 16,
      cpuBusyPercent: 10,
    }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-i18',
      workspaceIds: ['ws-i18'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });

  let srvClosed = false;
  const { url } = await srv.listen();
  t.after(async () => {
    try { if (!srvClosed) await srv.close(); } finally {
      broker.closeAllConnections?.();
      await new Promise((resolve) => broker.close(resolve));
    }
  });

  await fetch(`${url}/api/computers/resources?refresh=1`);
  const wsRes = await (await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-i18',
      name: 'Desktop Sessions',
      path: dir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: modernPair, allowWorkers: true },
        { computerId: legacyPair, allowWorkers: true },
      ],
      folders: [
        { computerId: 'local', path: dir },
        { computerId: modernPair, path: '/home/user/Work' },
        { computerId: legacyPair, path: '/home/user/Work' },
      ],
    }),
  })).json();
  assert.equal(wsRes.ok, true);

  const waitReady = async (leadId) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const lead = (await (await fetch(`${url}/api/leads/${leadId}`)).json()).lead;
      if (lead && lead.status === 'ready') return lead;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for lead ${leadId}`);
  };

  // --- Part A: Modern Connect peer reporting providerSeats ---
  const modernLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Modern Desktop Lead',
      provider: 'antigravity',
      workspaceId: 'ws-i18',
      computerId: modernPair,
      workspace: '/home/user/Work',
      pinComputer: true,
    }),
  })).json()).lead;

  // Turn 1 on seat-alpha
  await fetch(`${url}/api/leads/${modernLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Turn 1 on alpha', mode: 'ACT' }),
  });
  const m1 = await waitReady(modernLead.id);
  assert.equal(m1.threadId, 'conv-seat-alpha-1');

  // Rotate peer to seat-beta and refresh probe -> Turn 2 starts cleanly on seat-beta with 0 failed contracts
  modernActiveSeat = 'seat-beta';
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const beforeM2 = submitted.length;
  await fetch(`${url}/api/leads/${modernLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Turn 2 after rotation to beta', mode: 'ACT' }),
  });
  const m2 = await waitReady(modernLead.id);
  assert.equal(submitted.length - beforeM2, 1, 'Known seat rotation must switch cleanly in 1 submit without crashing agy');
  assert.equal(m2.threadId, 'conv-seat-beta-2');
  assert.match(submitted[beforeM2].contract.objective, /MODERN_OK_seat-alpha_conv-seat-alpha-1/, 'Turn 2 must carry handoff context from seat-alpha');

  // Rotate peer back to seat-alpha -> Turn 3 MUST resume conv-seat-alpha-1 with seatKey='seat-alpha' and delta handoff!
  modernActiveSeat = 'seat-alpha';
  await fetch(`${url}/api/computers/resources?refresh=1`);
  const beforeM3 = submitted.length;
  await fetch(`${url}/api/leads/${modernLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Turn 3 back on alpha', mode: 'ACT' }),
  });
  const m3 = await waitReady(modernLead.id);
  assert.equal(submitted.length - beforeM3, 1, 'Rotating back to seat-alpha must resume conv-seat-alpha-1 in 1 submit');
  assert.equal(submitted[beforeM3].contract.session?.threadId, 'conv-seat-alpha-1');
  assert.equal(submitted[beforeM3].contract.session?.seatKey, 'seat-alpha');
  assert.match(submitted[beforeM3].contract.objective, /MODERN_OK_seat-beta_conv-seat-beta-2/, 'Resumed seat-alpha conversation must receive delta handoff from seat-beta turn');
  assert.equal(m3.threadId, 'conv-seat-alpha-1');

  // --- Part B: Legacy Connect peer without seat telemetry rotating A -> B -> A -> B ---
  const legacyLead = (await (await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Legacy Desktop Lead',
      provider: 'antigravity',
      workspaceId: 'ws-i18',
      computerId: legacyPair,
      workspace: '/home/user/Work',
      pinComputer: true,
    }),
  })).json()).lead;

  // Turn 1 on seat-1 -> creates conv-legacy-seat-1-1
  await fetch(`${url}/api/leads/${legacyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Legacy turn 1', mode: 'ACT' }),
  });
  const l1 = await waitReady(legacyLead.id);
  assert.equal(l1.threadId, 'conv-legacy-seat-1-1');

  // Rotate to seat-2 (unannounced): Turn 2 creates conv-legacy-seat-2-2 while keeping conv-legacy-seat-1-1 in connectSessions
  legacyActiveSeat = 'seat-2';
  await fetch(`${url}/api/leads/${legacyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Legacy turn 2 on seat-2', mode: 'ACT' }),
  });
  const l2 = await waitReady(legacyLead.id);
  assert.equal(l2.threadId, 'conv-legacy-seat-2-2');

  // Rotate back to seat-1 (unannounced): Turn 3 MUST recover conv-legacy-seat-1-1 instead of resetting to a 3rd conversation!
  legacyActiveSeat = 'seat-1';
  await fetch(`${url}/api/leads/${legacyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Legacy turn 3 back on seat-1', mode: 'ACT' }),
  });
  const l3 = await waitReady(legacyLead.id);
  assert.equal(l3.threadId, 'conv-legacy-seat-1-1', 'Rotating back to seat-1 must resume original conv-legacy-seat-1-1 instead of creating conv-3');
  assert.equal(legacySeq, 2, 'Only 2 conversations total should exist across 2 seats, not 3');

  // Rotate back to seat-2 (unannounced): Turn 4 MUST recover conv-legacy-seat-2-2 instead of creating conv-4!
  legacyActiveSeat = 'seat-2';
  await fetch(`${url}/api/leads/${legacyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Legacy turn 4 back on seat-2', mode: 'ACT' }),
  });
  const l4 = await waitReady(legacyLead.id);
  assert.equal(l4.threadId, 'conv-legacy-seat-2-2', 'Rotating back to seat-2 must resume conv-legacy-seat-2-2 instead of creating conv-4');
  assert.equal(legacySeq, 2, 'Still only 2 conversations across 4 turns and 3 seat rotations');

  // --- Part C: Genuine tool-call corruption evicts the broken threadId ---
  forceUnpairedCorruptionOnce = true;
  await fetch(`${url}/api/leads/${legacyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Legacy turn 5 after genuine tool corruption', mode: 'ACT' }),
  });
  const l5 = await waitReady(legacyLead.id);
  assert.equal(l5.threadId, 'conv-legacy-seat-2-3', 'Genuinely corrupted conversation must be evicted and replaced');

  // Flush buffered events.jsonl by closing the server cleanly before inspecting disk events
  srvClosed = true;
  await srv.close();

  // Verify events.jsonl count: modernLead had ZERO lead_corrupted_session_reset events;
  // legacyLead had only 2 (first unannounced visit to seat-2, plus the genuine unpaired-tool corruption), NOT on every rotation!
  const eventsRaw = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const modernResets = eventsRaw.filter((e) => e.type === 'lead_corrupted_session_reset' && e.leadId === modernLead.id);
  const legacyResets = eventsRaw.filter((e) => e.type === 'lead_corrupted_session_reset' && e.leadId === legacyLead.id);
  assert.equal(modernResets.length, 0, `Expected 0 session resets on seat-aware Connect peer, got ${JSON.stringify(modernResets)}`);
  assert.equal(legacyResets.length, 2, `Expected no resets on A->B->A->B return rotations, got ${JSON.stringify(legacyResets)}`);
});

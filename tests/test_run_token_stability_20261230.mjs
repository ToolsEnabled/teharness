// A lead's run token must have one value everywhere: in every tool server of a turn, in the turn itself and after a
// hub restart. Two random mints in one turn used to leave the first tool server with a dead token (HTTP 403,
// "requires an active Work lead token" / "requires the current local Work lead token").
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createOperatorGate, leadRunToken, OPERATOR_TOKEN_FILE, workerRunToken } from '../server/lib/operator-auth.mjs';
import { RUN_TOKEN_HEADER, RUN_TOKEN_PATTERN } from '../server/lib/worker-delegation.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = (t, name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('run tokens are stable per lead, workspace and mode, and never cross between them', (t) => {
  const stateDir = tempDir(t, 'th-run-token-');
  const lead = { id: 'lead-a', workspaceId: 'ws-1' };
  const first = createOperatorGate({ stateDir });
  const act = first.runTokenFor(lead, 'ACT');
  const read = first.runTokenFor(lead, 'READ');
  const worker = first.workerTokenFor(lead, 'w_1');
  first.close();
  const second = createOperatorGate({ stateDir });
  t.after(() => second.close());

  assert.equal(second.runTokenFor(lead, 'ACT'), act, 'a hub restart keeps the token');
  assert.equal(second.runTokenFor(lead, 'READ'), read);
  assert.equal(second.workerTokenFor(lead, 'w_1'), worker);
  for (const token of [act, read, worker]) assert.match(token, RUN_TOKEN_PATTERN);

  const others = [read, worker, second.workerTokenFor(lead, 'w_2'), second.runTokenFor({ ...lead, id: 'lead-b' }, 'ACT'),
    second.runTokenFor({ ...lead, workspaceId: 'ws-2' }, 'ACT')];
  assert.equal(new Set([act, ...others]).size, others.length + 1, 'every scope has its own token');

  assert.equal(second.runTokenMode(act, lead), 'ACT');
  assert.equal(second.runTokenMode(read, lead), 'READ');
  assert.equal(second.runTokenMode(worker, lead), null, 'a worker token is not a lead token');
  assert.equal(second.runTokenMode(act, { ...lead, id: 'lead-b' }), null);
  assert.equal(second.runTokenMode(act, { ...lead, workspaceId: 'ws-2' }), null, 'a moved lead gets a new token');
  for (const bad of [undefined, null, '', 'thrun_x', `${act}x`, [act]]) assert.equal(second.runTokenMode(bad, lead), null);

  // The parts of a scope cannot be shifted into each other.
  const op = `thop_${'A'.repeat(43)}`;
  assert.notEqual(leadRunToken(op, { leadId: 'b', workspaceId: 'a:' }), leadRunToken(op, { leadId: ':b', workspaceId: 'a' }));
  assert.notEqual(workerRunToken(op, { leadId: 'a', workerId: 'b' }), leadRunToken(op, { leadId: 'a', workspaceId: 'b' }));
  assert.notEqual(leadRunToken(op, { leadId: 'a' }), leadRunToken(`thop_${'B'.repeat(43)}`, { leadId: 'a' }));
});

test('no launch path mints its own lead or worker run token', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server', 'teharness-server.mjs'), 'utf8');
  const allowed = /^(?:null|leadToken|operatorGate\.(?:runTokenFor|workerTokenFor)\(.*\))[;,]?$/;
  const assigned = [...source.matchAll(/\.(workerRunToken|workerReachToken)\s*(\|\|=|\?\?=|=)(?!=)\s*([^\n]+)/g)];
  assert.ok(assigned.length >= 8, `found only ${assigned.length} assignments`);
  for (const [line, , , value] of assigned) assert.match(value.trim(), allowed, `not the lead's own token: ${line}`);
  const named = [...source.matchAll(/const leadToken = ([^\n]+)/g)].map((m) => m[1]);
  assert.ok(named.length >= 2);
  for (const value of named) assert.match(value, /^operatorGate\.runTokenFor\(lead, 'ACT'\);$/);
});

function startHub(stateDir, onTurn) {
  let pid = 320000;
  return createHarnessServer({
    stateDir, port: 0, host: '127.0.0.1', execMode: 'live-cli', enableFleetHub: false, probeVersionsOnStart: false,
    disableExternalPasskeyRelay: true, operatorAuth: 'transition',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', healthy: true }),
    readResources: () => ({ availableBytes: 12e9, totalBytes: 16e9, load1m: 0.1, cores: 8, cpuBusyPercent: 2 }),
    spawnImpl: (cmd, args, opts = {}) => {
      if (!/(?:^|[/\\])claude(?:\.exe)?$/i.test(String(cmd))) return spawn(cmd, args, opts);
      const proc = Object.assign(new EventEmitter(), {
        pid: pid += 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      });
      let started = false;
      proc.stdin.on('data', () => {
        if (started) return;
        started = true;
        setImmediate(async () => {
          let text = 'RUN_TOKEN_TURN_DONE';
          try { await onTurn(opts.env || {}); } catch (err) { text = `RUN_TOKEN_TURN_FAILED ${err.message}`; }
          proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text })}\n`);
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      });
      return proc;
    },
  });
}

test('a tool server started before a hub restart is still accepted, and a read-only token stays read-only', async (t) => {
  const stateDir = tempDir(t, 'th-run-token-hub-');
  const workDir = tempDir(t, 'th-run-token-work-');
  fs.writeFileSync(path.join(workDir, 'proof.txt'), 'RUN_TOKEN_PROOF\n');
  let turn = null;
  let workspaceId = null;
  const exec = async (url, leadId, token) => {
    const res = await fetch(`${url}/api/leads/${leadId}/workstation-exec`, {
      method: 'POST', headers: { [RUN_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'cat proof.txt', computerId: 'local' }),
    });
    return { status: res.status, body: await res.json() };
  };
  const command = async (url, leadId, token) => (await fetch(`${url}/api/leads/${leadId}/worker-command`,
    { headers: { [RUN_TOKEN_HEADER]: token } })).status;
  const send = async (url, leadId, text, mode) => {
    const headers = { 'content-type': 'application/json', origin: url };
    await fetch(`${url}/api/leads/${leadId}/message`, { method: 'POST', headers, body: JSON.stringify({ text, mode }) });
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const { lead } = await (await fetch(`${url}/api/leads/${leadId}`, { headers })).json();
      const last = (lead?.messages || []).filter((m) => m.role === 'assistant').at(-1);
      if (lead?.status === 'ready' && turn && /RUN_TOKEN_TURN_/.test(last?.text || '')) return last.text;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('the turn did not finish');
  };

  const onTurn = async (env) => {
    const url = env.TEHARNESS_HUB_URL;
    const leadId = env.TEHARNESS_LEAD_ID;
    const readToken = leadRunToken(fs.readFileSync(path.join(stateDir, OPERATOR_TOKEN_FILE), 'utf8').trim(),
      { leadId, workspaceId, mode: 'READ' });
    const started = await fetch(`${url}/api/leads/${leadId}/worker-command`, {
      method: 'POST', headers: { [RUN_TOKEN_HEADER]: readToken, 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'must not start', computerId: 'local' }),
    });
    turn = { token: env.TEHARNESS_RUN_TOKEN, exec: await exec(url, leadId, env.TEHARNESS_RUN_TOKEN),
      command: await command(url, leadId, env.TEHARNESS_RUN_TOKEN),
      readExec: await exec(url, leadId, readToken), readStart: { status: started.status, body: await started.json() } };
  };

  const one = startHub(stateDir, onTurn);
  const { url: urlOne } = await one.listen();
  const created = await (await fetch(`${urlOne}/api/leads`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: urlOne },
    body: JSON.stringify({ name: 'RunTokenLead', provider: 'claude', mode: 'ACT', workspace: workDir }),
  })).json();
  const leadId = created.lead.id;
  workspaceId = created.lead.workspaceId;
  assert.equal(await send(urlOne, leadId, 'First turn', 'ACT'), 'RUN_TOKEN_TURN_DONE');
  const before = turn;
  assert.equal(before.exec.status, 200, JSON.stringify(before.exec.body));
  assert.equal(before.command, 200);
  // A read-only token inside a work turn keeps read-only rights: nothing runs or starts on the lead's own computer.
  for (const refused of [before.readExec, before.readStart]) {
    assert.equal(refused.status, 403);
    assert.match(refused.body.message, /^In this turn .* only the other designated workstations/);
  }
  assert.equal(await command(urlOne, leadId, before.token), 403, 'delegation still ends with the turn');
  await one.close();
  assert.equal(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8').includes(before.token), false,
    'the token is never written to the saved state');

  const two = startHub(stateDir, onTurn);
  const { url: urlTwo } = await two.listen();
  t.after(() => two.close());
  const survived = await exec(urlTwo, leadId, before.token);
  assert.equal(survived.status, 200, `a surviving tool server is refused after a restart: ${JSON.stringify(survived.body)}`);
  assert.equal(survived.body.exec?.stdout?.trim(), 'RUN_TOKEN_PROOF');

  turn = null;
  assert.equal(await send(urlTwo, leadId, 'Second turn', 'ACT'), 'RUN_TOKEN_TURN_DONE');
  assert.equal(turn.token, before.token, 'the next turn and the next hub use the same token');
  assert.equal(turn.exec.status, 200);
  assert.equal(turn.command, 200);
  assert.equal((await exec(urlTwo, leadId, `thrun_${'z'.repeat(43)}`)).status, 403, 'an unknown token is refused');
  assert.equal((await exec(urlTwo, 'lead-other', before.token)).status, 403, 'another lead is refused');
});

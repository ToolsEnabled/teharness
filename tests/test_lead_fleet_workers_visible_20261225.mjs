// A lead's own Fleet work: every connection has its own name, and the workers show on the lead's Workers page.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createMcpToolClient } from '../server/lib/mcp-tool-client.mjs';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const tmp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-lead-fleet-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

// Stands in for `fleetV6.js serve --attach`: it names itself like Fleet does and refuses a name that is in use.
const FAKE = `
const fs=require('fs'),path=require('path');const dir=process.argv[2];
const name=process.env.FLEET_V2_ORCHESTRATOR_NAME||('local-'+process.ppid);const held=path.join(dir,name);
try{fs.writeFileSync(held,'',{flag:'wx'})}catch{process.stderr.write('HUB_ORCHESTRATOR_NAME_IN_USE: '+name+'\\n');process.exit(1)}
const done=()=>{try{fs.unlinkSync(held)}catch{}process.exit(0)};process.stdin.on('end',done);process.on('SIGTERM',done);
let b='';process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l.trim())continue;const m=JSON.parse(l);if(m.id===undefined)continue;
const result=m.method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'f',version:'1'}}:m.method==='tools/list'?{tools:[{name:'who',description:'',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:name}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')}});`;

function client(dir, lead) {
  const script = path.join(dir, 'fleet.cjs'), held = path.join(dir, 'held'), file = path.join(dir, `${lead}-act.json`);
  fs.mkdirSync(held, { recursive: true });
  fs.writeFileSync(script, FAKE);
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { fleet: { command: process.execPath, args: [script, held, 'serve', '--attach', '--actor', 'local'], env: {} } } }), { mode: 0o600 });
  return createMcpToolClient({ mcpConfigFile: file, env: { PATH: process.env.PATH, HOME: dir }, cwd: dir });
}
const who = async (c) => (await c.callTool({ server: 'fleet', name: 'who' })).output;

test('several agents of one lead, and of several leads, use Fleet at the same time', async (t) => {
  const dir = tmp(t), open = [client(dir, 'lead-aa11bb'), client(dir, 'lead-aa11bb'), client(dir, 'lead-cc22dd')];
  t.after(() => Promise.all(open.map((c) => c.close())));
  const names = await Promise.all(open.map(who));
  assert.deepEqual([...names].sort(), ['local-lead-aa11bb', 'local-lead-aa11bb-2', 'local-lead-cc22dd'], names.join(' | '));
});

test('a closed connection gives its name back', async (t) => {
  const dir = tmp(t), first = client(dir, 'lead-ee33ff');
  assert.equal(await who(first), 'local-lead-ee33ff');
  await first.close();
  await new Promise((r) => setTimeout(r, 900));
  const second = client(dir, 'lead-ee33ff'); t.after(() => second.close());
  assert.equal(await who(second), 'local-lead-ee33ff');
});

const id = (n) => `fc_${String(n).padStart(32, '0')}`;
function hub(dir, jobs) {
  const folder = path.join(dir, 'workers', 'openshell-tree', 'teaa'); fs.mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(path.join(folder, 'tree.sqlite3'));
  db.exec('CREATE TABLE IF NOT EXISTS records(key TEXT PRIMARY KEY, json TEXT, kind TEXT); DELETE FROM records');
  const put = db.prepare('INSERT INTO records VALUES(?,?,?)');
  jobs.forEach((job, n) => {
    put.run(JSON.stringify(['nodes', n]), JSON.stringify({ nodeId: `node-${n}`, displayName: `Subagent ${n}`, provider: 'local-gpu-18110', model: 'muse-glimmer-1.5-30b',
      state: job.node, startedAt: job.at || new Date().toISOString(), updatedAt: new Date().toISOString(), workspaceRoot: '/work', lastTurn: job.turn ? { status: job.turn } : null }), 'object');
    put.run(JSON.stringify(['fleetControl', 'lanes', job.id]), JSON.stringify({ nodeId: `node-${n}`, state: job.lane, reason: job.reason || null, createdAt: job.at || new Date().toISOString(), createdBy: job.by }), 'object');
    put.run(JSON.stringify(['fleetControl', 'lanes', job.id, 'items']), '1', 'array');
    put.run(JSON.stringify(['fleetControl', 'lanes', job.id, 'items', 0]), JSON.stringify({ n: 1, text: `Question ${n}` }), 'object');
  });
  db.close();
}
const submitted = (n, name, status = 'done') => ({ name: 'mcp_call_tool', status, input: `{"server":"fleet","name":"fleet_contract_submit","arguments":{"idempotencyKey":"${name}"}}`,
  output: `{"disposition":"submitted","contract":{"contractId":"${id(n)}","idempotencyKey":"${name}"` });

test('a lead shows the workers it started, with their state, and nobody else\'s', async (t) => {
  const { createLeadFleetWorkers } = await import('../server/lib/lead-fleet-workers.mjs');
  const dir = tmp(t);
  hub(dir, [
    { id: id(1), lane: 'running', node: 'running', by: 'local-99' },
    { id: id(2), lane: 'running', node: 'running', by: 'local-lead-aa11bb-2' },
    { id: id(3), lane: 'idle', node: 'stopped', by: 'local-lead-aa11bb' },
    { id: id(4), lane: 'paused', node: 'failed', by: 'local-lead-aa11bb', reason: 'Provider turn failed. Cause: The model API returned HTTP 502.' },
    { id: id(5), lane: 'running', node: 'failed', by: 'local-lead-aa11bb' },
    { id: id(6), lane: 'running', node: 'running', by: 'local-99' },
    { id: id(7), lane: 'running', node: 'running', by: 'local-lead-aa11bb', at: new Date(Date.now() - 3 * 864e5).toISOString() },
  ]);
  const leads = [{ id: 'lead-aa11bb', model: 'muse-glimmer-1.5-30b', modelLabel: 'Muse-Glimmer-1.5-30B', messages: [{ role: 'assistant', toolEvents: [submitted(1, 'first-question')] }] }, { id: 'lead-cc22dd', messages: [] }];
  let pushes = 0;
  const workers = createLeadFleetWorkers({ stateRoot: dir, getLeads: () => leads, onChange: () => { pushes += 1; } });
  workers.refresh(); workers.refresh();
  const rows = workers.rowsFor('lead-aa11bb'), of = (n) => rows.find((row) => row.contractId === id(n));
  assert.equal(pushes, 1, 'an unchanged list is not sent again');
  assert.equal(rows.length, 5);
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => of(n).status), ['running', 'running', 'done', 'failed', 'failed']);
  assert.equal(of(1).name, 'first-question'); assert.equal(of(2).name, 'Worker 1');
  assert.equal(of(1).modelLabel, 'Muse-Glimmer-1.5-30B'); assert.equal(of(1).objective, 'Question 0');
  assert.equal(of(4).error, 'The model API returned HTTP 502.');
  assert.deepEqual(workers.rowsFor('lead-cc22dd'), [], 'a job of unknown origin belongs to no lead');
  assert.equal(workers.contractOf('lead-aa11bb', of(2).id), id(2));
  assert.equal(workers.contractOf('lead-cc22dd', of(2).id), null, 'another lead cannot stop it');
});

test('a job is still known when its call has left the reply\'s short tool list', async (t) => {
  const { createLeadFleetWorkers, noteDroppedToolEvent, submittedContract } = await import('../server/lib/lead-fleet-workers.mjs');
  const dir = tmp(t); hub(dir, [{ id: id(1), lane: 'running', node: 'running', by: 'codex-77' }]);
  const events = []; noteDroppedToolEvent(events, submitted(1, 'early')); events.push({ name: 'read_file', status: 'done', output: '' });
  const lead = { id: 'lead-aa11bb', messages: [{ role: 'assistant', toolEvents: events }] };
  const workers = createLeadFleetWorkers({ stateRoot: dir, getLeads: () => [lead] });
  workers.refresh();
  assert.equal(workers.rowsFor(lead.id)[0]?.name, 'early');
  assert.equal(submittedContract(submitted(1, 'x', 'running')), null);
  assert.equal(submittedContract({ name: 'read_file', status: 'done', input: 'notes.md', output: submitted(1, 'x').output }), null, 'reading about a job is not submitting it');
  lead.messages = [];
  workers.refresh();
  assert.equal(workers.rowsFor(lead.id).length, 1, 'kept after the message is gone');
});

test('no Fleet records: no rows and no error', async (t) => {
  const { createLeadFleetWorkers } = await import('../server/lib/lead-fleet-workers.mjs');
  const workers = createLeadFleetWorkers({ stateRoot: tmp(t), getLeads: () => [{ id: 'lead-aa11bb', messages: [] }] });
  assert.equal(workers.refresh(), false);
  assert.deepEqual(workers.rowsFor('lead-aa11bb'), []);
});

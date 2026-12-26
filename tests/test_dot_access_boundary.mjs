import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { operatorMcp } from '../server/lib/operator-mcp.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { createPhonePushApprover } from '../server/vendor/connectors/tevault/src/firefox/phone-push.js';

function workspace(t, servers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'assigned.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }));
  return { dir, file, env: { TEHARNESS_MCP_CONFIG: file } };
}

test('assigned tools survive Dot filtering under native and custom names', t => {
  const knowledge = { command: 'knowledge' };
  const phone = { command: 'python3', args: ['/pkg/dot-access/adapters/tephoneuse-mcp.py'] };
  const input = { dot_access: {url: 'http://invalid'}, alias: {command:'node', args:['/pkg/bin/dot-access.mjs']},
    another: {command:'C:\\Tools\\dot-access-for-dot.cmd'}, knowledge, tephoneuse: phone };
  const {env, file} = workspace(t, input);
  const config = operatorMcp({env});
  assert.deepEqual(config.stdio.map(r => r.name), ['knowledge','tephoneuse']);
  assert.notEqual(config.file, file);
  assert.equal(fs.statSync(config.file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.file)).mcpServers, {knowledge,tephoneuse:phone});
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).mcpServers, input);
});

test('Dot-only catalog yields an explicitly empty agent catalog', t => {
  const {env} = workspace(t, {'dot-access': {command:'fixture'}});
  assert.deepEqual(JSON.parse(fs.readFileSync(operatorMcp({env}).file)).mcpServers, {});
});

test('Codex receives disabled Dot registrations in the agent launch arguments', t => {
  const { dir } = workspace(t, {});
  fs.writeFileSync(path.join(dir,'config.toml'), '[mcp_servers.dot_access]\ncommand="fixture"\n[mcp_servers.dot-access]\nurl="http://invalid"\n');
  const spec = buildDriverLaunchSpec('codex', {env:{CODEX_HOME:dir}, args:['mcp','list','--json']});
  for (const name of ['dot_access','dot-access']) {
    assert.ok(spec.args.some(a => a === 'mcp_servers.' + name + '.enabled=false'));
  }
  if (process.env.TEST_CODEX_BINARY) {
    const result = spawnSync(process.env.TEST_CODEX_BINARY, spec.args, {cwd:dir,env:{...process.env,CODEX_HOME:dir},encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
    for (const name of ['dot_access','dot-access']) assert.equal(JSON.parse(result.stdout).find(r => r.name === name)?.enabled, false);
  }
});

test('phone status uses its assigned stdio server and respects disconnected state', async t => {
  const script = "const r=require('node:readline').createInterface({input:process.stdin});r.on('line',s=>{const m=JSON.parse(s);if(!m.id)return;const result=m.method==='initialize'?{serverInfo:{name:'fixture',version:'1'},capabilities:{tools:{}}}:m.params.name==='phone_status'?{content:[{type:'text',text:JSON.stringify({connected:false})}]}:{};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});";
  const row = {command:process.execPath,args:['-e',script]};
  const {env} = workspace(t, {'owner-phone-mcp':row,tephoneuse:row});
  assert.deepEqual(await createPhonePushApprover({env})(), {approved:false,reason:'disconnected'});
  assert.deepEqual(await createPhonePushApprover({env:{}})(), {approved:false,reason:'unavailable'});
});

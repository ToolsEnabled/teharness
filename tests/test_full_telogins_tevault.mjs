import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import { createTeloginsMcpHandler, TELOGINS_TOOLS } from '../server/lib/telogins-mcp.mjs';

const vaultHeaders = origin => ({ 'X-TEHarness-Vault': '1', origin });
const post = (url, route, body, origin) => fetch(new URL(route, url), { method:'POST',
  headers:{ ...vaultHeaders(origin), 'content-type':'application/json' }, body:JSON.stringify(body) });

test('TEVault 0.3.5 provides isolated full opaque CRUD without plaintext secrets', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'teharness-full-vault-'));
  const savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(TEAA_VAULT_|TEVAULT_|TEHARNESS_TEVAULT_BIN$)/.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME:tmp, USERPROFILE:tmp, TEVAULT_HOME:path.join(tmp,'user-vault'), TEAA_VAULT_HOME:path.join(tmp,'user-vault') });
  const hub = createHarnessServer({ host:'127.0.0.1', port:0, execMode:'live-cli', stateDir:path.join(tmp,'state') });
  try {
    const { url } = await hub.listen(); const origin = new URL(url).origin;
    const workspace = await fetch(new URL('/api/workspaces', url), { method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({ id:'isolated-test', name:'Isolated', computers:[{computerId:'local',allowWorkers:true}], computerId:'local', isolatedVault:true }) });
    assert.equal(workspace.status, 200);
    const query = '?workspaceId=isolated-test';
    const secret = 'synthetic-password-value';
    let response = await post(url, '/api/vault', { workspaceId:'isolated-test', site:'example.test', username:'sample-user', password:secret, label:'main' }, origin);
    assert.equal(response.status, 200);
    response = await post(url, '/api/vault', { workspaceId:'isolated-test', site:'example.test', username:'sample-user', password:'replacement-secret', label:'main', replace:true }, origin);
    assert.equal(response.status, 200);
    const pan = '4242424242424242', cvc = '9481';
    response = await post(url, '/api/vault/cards', { workspaceId:'isolated-test', label:'daily', cardholderName:'Sample User', number:pan, expMonth:'12', expYear:'2030', cvc, billingZip:'00000' }, origin);
    assert.equal(response.status, 200); const cardReply = JSON.stringify(await response.json()); assert.doesNotMatch(cardReply, new RegExp(pan)); assert.doesNotMatch(cardReply, new RegExp(cvc));
    const token = 'opaque-token-secret-value';
    response = await post(url, '/api/vault/tokens', { workspaceId:'isolated-test', site:'service.test', label:'automation', token, scopes:['read','write'] }, origin);
    assert.equal(response.status, 200); assert.doesNotMatch(JSON.stringify(await response.json()), new RegExp(token));
    response = await post(url, '/api/vault/policy', { workspaceId:'isolated-test', approvalMode:'allowlisted', maxPerTransactionUsd:25, dailyCapUsd:100 }, origin);
    assert.equal(response.status, 200);
    response = await fetch(new URL('/api/vault' + query, url), { headers:vaultHeaders(origin) });
    const listed = await response.json(); assert.equal(response.status, 200); assert.equal(listed.vaultScope, 'workspace:isolated-test'); assert.equal(listed.toolCount, 24);
    assert.deepEqual(listed.cards.map(({label,brand,last4,expMonth,expYear}) => ({label,brand,last4,expMonth,expYear})),
      [{label:'daily',brand:'Visa',last4:'4242',expMonth:'12',expYear:'2030'}]);
    assert.deepEqual(listed.tokens, [{site:'service.test',label:'automation',scopes:['read','write'],present:true}]);
    assert.equal(listed.policy.dailyCapUsd, 100);
    const vaultDir = path.join(tmp,'state','vault','workspaces','isolated-test');
    assert.equal(statSync(vaultDir).mode & 0o777, 0o700);
    const disk = readdirSync(vaultDir).filter(name => statSync(path.join(vaultDir,name)).isFile()).map(name => readFileSync(path.join(vaultDir,name),'utf8')).join('\n');
    for (const value of [secret,'replacement-secret',pan,token,'"cvc"']) assert.equal(disk.includes(value), false);
    response = await post(url, '/api/vault/cards', { workspaceId:'isolated-test', action:'delete_card', ref:listed.cards[0].ref }, origin); assert.equal(response.status, 200);
    response = await post(url, '/api/vault/tokens', { workspaceId:'isolated-test', action:'delete_token', site:'service.test', label:'automation' }, origin); assert.equal(response.status, 200);
    response = await post(url, '/api/vault', { workspaceId:'isolated-test', action:'delete_login', site:'example.test', label:'main' }, origin); assert.equal(response.status, 200);
    const empty = await (await fetch(new URL('/api/vault' + query, url), {headers:vaultHeaders(origin)})).json();
    assert.equal(empty.logins.length, 0); assert.equal(empty.cards.length, 0); assert.equal(empty.tokens.length, 0);
  } finally {
    await hub.close();
    for (const key of ['HOME','USERPROFILE','TEVAULT_HOME','TEAA_VAULT_HOME']) delete process.env[key]; Object.assign(process.env, savedEnv);
  }
});

test('TELogins profiles, role/model grants, reserves, credits and MCP are exact and opaque', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'teharness-full-logins-'));
  const store = createLocalTeloginsStore({ stateDir:dir });
  for (const account of store.getPublicSnapshot().accounts) store.applyMutation({action:'update',id:account.id,enabled:false});
  const enroll = (id, provider, roleGrant, model, extra={}) => store.applyMutation({ action:'enroll_profile', id, provider, label:id,
    roleGrant, modelGrants:{[model]:roleGrant}, ...extra });
  assert.equal(enroll('lead-main','codex','lead','model-lead').ok, true);
  assert.equal(enroll('lead-reserve','codex','lead','model-lead',{lastResort:true}).ok, true);
  assert.equal(enroll('worker-main','claude','worker','model-worker').ok, true);
  assert.equal(enroll('worker-credit','grok','worker','model-credit',{creditsAllowed:true,creditBalanceRemaining:5,quotaWindows:{fiveHourPct:100,sevenDayPct:100}}).ok, true);
  assert.equal(enroll('worker-empty','gemini','worker','model-empty',{quotaWindows:{fiveHourPct:100,sevenDayPct:100}}).ok, true);
  assert.equal(statSync(path.join(dir,'cli-profiles','codex','lead-main')).mode & 0o777, 0o700);
  let lead = store.presentAvailableModels({role:'lead'}); assert.deepEqual(lead.find(x=>x.model==='model-lead').seatIds, ['lead-main']);
  assert.equal(store.presentAvailableModels({role:'worker'}).some(x=>x.model==='model-lead'), false);
  const worker = store.presentAvailableModels({role:'worker'}); assert.equal(worker.some(x=>x.model==='model-worker'), true);
  assert.equal(worker.some(x=>x.model==='model-credit'), true); assert.equal(worker.some(x=>x.model==='model-empty'), false);
  store.applyMutation({action:'update',id:'lead-main',enabled:false}); lead = store.presentAvailableModels({role:'lead'});
  assert.equal(lead.find(x=>x.model==='model-lead').selectedSeatId, 'lead-reserve'); assert.equal(lead.find(x=>x.model==='model-lead').usingLastResort, true);
  const launch = store.launchLogin('lead-reserve'); assert.equal(launch.command, 'codex'); assert.deepEqual(launch.args, ['login']); assert.ok(launch.env.CODEX_HOME.startsWith(launch.profileDir));
  const call = createTeloginsMcpHandler(store); assert.equal(TELOGINS_TOOLS.length, 3);
  const models = await call('telogins_presented_models',{role:'worker'}); assert.equal(models.ok, true); assert.equal(models.models.some(x=>x.model==='model-credit'), true);
  const health = await call('telogins_accounts_health',{}); assert.equal(health.ok,true); assert.equal(JSON.stringify(health).includes('token'),false);
  const seat = await call('telogins_select_seat',{role:'lead',model:'model-lead'}); assert.deepEqual(seat,{ok:true,model:'model-lead',provider:'codex',seatId:'lead-reserve',usingLastResort:true});
});

test('GUI and TUI expose the complete TEVault and TELogins controls', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url),'utf8');
  const web = readFileSync(new URL('../web/vault.js', import.meta.url),'utf8');
  const tui = readFileSync(new URL('../tui/teharness-tui.mjs', import.meta.url),'utf8');
  for (const label of ['Logins','Cards','Tokens &amp; OAuth','Policy &amp; Security','roleGrant','lastResort','creditsAllowed','Probe / Sync']) assert.ok((html+web).includes(label));
  for (const command of ["action === 'add'", "action === 'replace'", "action === 'rm'", "action === 'request'", "['Logins', 'Cards', 'Tokens', 'Policy']", '/logins enroll']) assert.ok(tui.includes(command));
});

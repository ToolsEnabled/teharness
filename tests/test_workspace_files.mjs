import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createHarnessServer} from '../server/teharness-server.mjs';

async function preview(t, tesiProfile, connectConfig) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'workspace-files-'));
  const hub = createHarnessServer({port:0, stateDir, tesiProfile, connectConfig, execMode:'preview'});
  t.after(async () => { await hub.close(); await rm(stateDir, {force:true, recursive:true}); });
  return (await hub.listen()).url;
}

test('standalone Files has an empty catalog and no implicit folder', async t => {
  const url = await preview(t, null);
  assert.deepEqual(await (await fetch(url+'/api/workspace-files')).json(),
    {ok:true, linked:false, canCreate:false, workspaces:[]});
  assert.equal((await fetch(url+'/api/workspace-files/uws_a/folders')).status, 404);
});

test('Files uses exact account IDs, current membership and the per-workspace folder', async t => {
  const cookie = 'tesi_local_fixture=abcdefghijklmnop';
  let revokeOnRead = false;
  let spaces = ['alpha','beta'].map(folderName => ({
    id:'uws_'+folderName,name:'Design',role:'owner',folderName,fenced:false,ownerDefault:false,
    computers:[], members:[], attachedPairIds:[], includeTesiComputer:true
  }));
  const portal = http.createServer((req, res) => {
    const url = new URL(req.url,'http://localhost');
    function json(status, data) {
      res.writeHead(status, {'Content-Type':'application/json','x-tesi-workspace-authority':'registry'});
      res.end(JSON.stringify(data));
    }
    if (req.headers.cookie !== cookie) return json(401, {});
    if (url.pathname === '/api/local/session') return json(200,{instanceName:'fixture',conversationId:'conv',csrfToken:'synthetic'});
    if (url.pathname === '/api/workspaces/spaces') return json(200,{spaces});
    if (url.pathname !== '/api/computer/files') return json(404,{});
    const space = spaces.find(row => row.id === url.searchParams.get('space'));
    if (!space || url.searchParams.get('path') !== '/var/lib/tesi/state/instance/workspace/'+space.folderName) return json(403,{});
    if (revokeOnRead) spaces = spaces.filter(row => row !== space);
    return json(200,{ok:true,folderIdentity:'fixture-folder', entries:[{name:space.folderName+'.txt',kind:'file'}]});
  });
  await new Promise(resolve => portal.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => portal.close(resolve)));
  const url = await preview(t,{origin:'http://127.0.0.1:'+portal.address().port,cookieName:'tesi_local_fixture'});
  const base = url+'/api/workspace-files';
  const read = suffix => fetch(base+suffix,{headers:{cookie}});
  assert.equal((await fetch(base)).status,401);
  assert.equal((await fetch(base,{headers:{cookie,origin:'https://example.invalid'}})).status,403);
  assert.equal((await fetch(base,{method:'POST',headers:{cookie,origin:url,'content-type':'application/json'},body:'{}'})).status,403);
  assert.deepEqual((await (await read('')).json()).workspaces.map(w => w.id), ['uws_alpha','uws_beta']);
  for (const space of spaces) {
    const listing = await (await read('/'+space.id+'/folders?path=tesi')).json();
    assert.equal(listing.workspaceId,space.id);
    assert.equal(listing.entries[0].name,space.folderName+'.txt');
  }
  assert.equal((await read('/uws_missing/folders')).status,403);
  assert.equal((await read('/uws_alpha/folders?path=unassigned')).status,403);
  assert.equal((await read('/uws_alpha/folders?space=uws_beta')).status,400);

  let playwright = null; try { playwright = createRequire(import.meta.url)(process.env.TEHARNESS_PLAYWRIGHT || 'playwright-core'); } catch { return; }
  const browser = await playwright.chromium.launch({headless:true,
    executablePath:process.env.CHROME_BIN || '/usr/bin/google-chrome',args:['--password-store=basic']});
  try {
    const page = await browser.newPage({viewport:{width:1400,height:950}});
    page.setDefaultTimeout(7000);
    await page.context().addCookies([{name:'tesi_local_fixture',value:'abcdefghijklmnop',url}]);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(url);
    await page.locator('[data-workspace-files="uws_beta"]').waitFor().catch(error => {
      throw new Error(error.message + ' ' + JSON.stringify(errors));
    });
    await page.locator('[data-workspace-files="uws_beta"]').click();
    const dialog = page.locator('#native-workspaces');
    await dialog.getByRole('button',{name:/TECI computer/}).click();
    await dialog.getByText('beta.txt',{exact:false}).waitFor();
    assert.equal(await dialog.getByText('alpha.txt',{exact:false}).count(),0);
  } finally { await browser.close(); }
  revokeOnRead = true;
  const refused = await read('/uws_beta/folders?path=tesi');
  assert.equal(refused.status,403);
  assert.ok(!(await refused.text()).includes('beta.txt'));
});


test('workspace Connect status follows the signed-in workspace and keeps shared viewers out of placement', async t => {
  const cookie = 'tesi_local_fixture=abcdefghijklmnop';
  const laptop = {id:'pair-laptop', name:'Laptop', allowWorkers:true};
  const desktop = {id:'pair-desktop', name:'Desktop', allowWorkers:true};
  const viewer = {id:'pair-viewer', name:'Viewer', allowWorkers:false};
  const spaces = [
    {id:'uws_alpha', name:'Alpha', role:'owner', isDefault:true, includeTesiComputer:true, computers:[laptop,viewer]},
    {id:'uws_beta', name:'Beta', role:'owner', computers:[desktop,viewer]},
    {id:'uws_member', name:'Member', role:'member', computers:[viewer]},
  ].map(space => ({...space, members:[], attachedPairIds:space.computers.map(computer => computer.id)}));
  const seen = [];
  let revoke = false;
  const broker = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push(JSON.parse(Buffer.concat(chunks)).spaceId);
    if (revoke) spaces.splice(0, 1);
    res.end(JSON.stringify({ok:true,value:{computers:[laptop,desktop,viewer].map(row => ({
      pairId:row.id, name:row.name, state:'connected', allowWorkers:true, workAllowed:true, folder:'/fixture',
    }))}}));
  });
  const portal = http.createServer((req, res) => {
    res.setHeader('x-tesi-workspace-authority','registry');
    if (req.headers.cookie !== cookie) { res.writeHead(401).end('{}'); return; }
    res.end(JSON.stringify(req.url === '/api/local/session'
      ? {instanceName:'fixture',conversationId:'conv',csrfToken:'synthetic'} : {spaces}));
  });
  for (const server of [broker,portal]) {
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
  }
  const dir = await mkdtemp(path.join(os.tmpdir(),'workspace-connect-fixture-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const tokenFile = path.join(dir,'token');
  await writeFile(tokenFile,'fixture-token',{mode:0o600});
  const url = await preview(t, {origin:'http://127.0.0.1:'+portal.address().port,cookieName:'tesi_local_fixture'},
    {brokerUrl:'http://127.0.0.1:'+broker.address().port,tokenFile,localName:'Hub'});
  const endpoint = id => url+'/api/workspace-files/computers?workspaceId='+id;
  assert.equal((await fetch(endpoint('uws_alpha'))).status,401);
  const get = id => fetch(endpoint(id),{headers:{cookie}});
  const alpha = await (await get('uws_alpha')).json();
  assert.deepEqual(alpha.devices.map(d => [d.name,d.workAllowed]),[['Hub',true],['Laptop',true],['Viewer',false]]);
  const beta = await (await get('uws_beta')).json();
  assert.deepEqual(beta.devices.map(d => [d.name,d.workAllowed]),[['Desktop',true],['Viewer',false]]);
  const member = await (await get('uws_member')).json();
  assert.deepEqual(member.devices.map(d => [d.name,d.workAllowed]),[['Viewer',false]]);
  assert.equal((await get('uws_unknown')).status,403);
  assert.deepEqual(seen,['uws_alpha','uws_beta']);
  revoke = true;
  const denied = await get('uws_alpha');
  assert.equal(denied.status,403);
  assert.ok(!(await denied.text()).includes('Laptop'));
});

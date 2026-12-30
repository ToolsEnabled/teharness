import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { derivedPairComputerId as nativePairComputerId } from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  sanitizeLocalComputerId,
  buildComputersRegistryObject,
  createFleetHubBridge,
  derivedPairComputerId,
} from '../server/lib/fleet-hub-bridge.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

function makeTempDir(t, prefix = 'teharness-fleet-fra-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('long hostnames produce distinct stable Fleet computer IDs within the registry limit', () => {
  const prefix = 'runner-'.repeat(10);
  const id = sanitizeLocalComputerId(prefix + '.example');
  assert.match(id, /^[a-z0-9][a-z0-9-]{0,62}$/);
  assert.equal(id, sanitizeLocalComputerId(prefix.toUpperCase() + '.EXAMPLE'));
  assert.notEqual(id, sanitizeLocalComputerId(prefix + '.other'));
  assert.equal(sanitizeLocalComputerId('Portable.local'), 'portable-local');
});

test('Fleet and Connect use one native ID and replace only the matching legacy pair entry', () => {
  const pairId = 'pair-' + 'a'.repeat(32);
  const legacy = 'device-' + createHash('sha256').update(`tesi-connect-computer:v1:${pairId}`).digest('hex').slice(0, 24);
  const canonical = nativePairComputerId(pairId);
  assert.notEqual(legacy, canonical);
  const preserved = { computerId: 'static-host', label: 'Static' };
  const seed = {
    localComputerId: 'hub',
    existingComputers: [preserved, { computerId: legacy, connectedPairId: pairId }],
    connectRows: [{ pairId, platform: 'win32', allowWorkers: true }],
  };
  const reg = buildComputersRegistryObject(seed);
  assert.deepEqual(reg.computers.map(c => c.computerId), ['hub', 'static-host', canonical]);
  assert.deepEqual(reg.computers[1], preserved);
  assert.equal(reg.computers[2].connectedPairId, pairId);
  assert.equal(reg.computers[2].platform, 'win32');
  assert.deepEqual(buildComputersRegistryObject({ ...seed, connectRows: [] }).computers.map(c => c.computerId),
    ['hub', 'static-host', legacy]);

  const explicit = { computerId: 'named-executor', connectedPairId: pairId };
  const withPrior = buildComputersRegistryObject({ ...seed, existingComputers: [...seed.existingComputers, explicit] });
  assert.equal(withPrior.computers.at(-1).computerId, explicit.computerId);
  assert.equal(buildComputersRegistryObject({
    ...seed, connectRows: [{ pairId, computerId: 'hub' }],
  }).computers[0].connectedPairId, undefined);
});

test('Fleet+FRA 1: buildComputersRegistryObject enrolls win32 & linux FRA peers and enforces allowWorkers:false on thin clients', () => {
  const winPair = 'pair-' + 'a'.repeat(32);
  const thinPair = 'pair-' + 'b'.repeat(32);
  const linuxPair = 'pair-' + 'c'.repeat(32);

  const reg = buildComputersRegistryObject({
    localComputerId: 'hub-host-01',
    fleetStateRoot: '/tmp/fleet-state',
    brokerUrl: 'http://127.0.0.1:45156/',
    tokenFile: '/tmp/bridge.token',
    connectRows: [
      {
        pairId: winPair,
        name: 'WinWorkstation01',
        state: 'connected',
        folder: 'C:\\Users\\user\\Work',
        allowWorkers: true,
        workAllowed: true,
        resources: { host: { platform: 'win32', arch: 'x64' } },
      },
      {
        pairId: thinPair,
        name: 'ThinLaptop',
        state: 'connected',
        folder: '/home/user/Work',
        allowWorkers: false,
        workAllowed: false,
      },
      {
        pairId: linuxPair,
        name: 'LinuxDesktop01',
        state: 'connected',
        folder: '/home/user/Work',
        allowWorkers: true,
        workAllowed: true,
        platform: 'linux',
      },
    ],
  });

  assert.equal(reg.localComputerId, 'hub-host-01');
  assert.equal(reg.computers.length, 4);

  const winComp = reg.computers.find((c) => c.connectedPairId === winPair);
  assert.ok(winComp);
  assert.equal(winComp.computerId, derivedPairComputerId(winPair));
  assert.equal(winComp.platform, 'win32');
  assert.equal(winComp.folder, 'C:\\Users\\user\\Work');
  assert.ok(winComp.probe?.args?.includes('--probe'));
  assert.ok(winComp.dispatch?.args?.includes('--dispatch'));

  const thinComp = reg.computers.find((c) => c.connectedPairId === thinPair);
  assert.ok(thinComp);
  assert.equal(thinComp.allowWorkers, false);
  assert.equal(thinComp.dispatch, undefined, 'thin client must never have worker dispatch');

  const linComp = reg.computers.find((c) => c.connectedPairId === linuxPair);
  assert.ok(linComp);
  assert.equal(linComp.platform, 'linux');
  assert.ok(linComp.dispatch?.args?.includes('--dispatch'));
});

test('Fleet+FRA 2: ensureLeadMcpCatalog injects fleet, tevault, toolsengine, and telogins into Codex, Claude, and Grok drivers', (t) => {
  const stateDir = makeTempDir(t, 'th-mcp-cat-');
  const fleetDir = path.join(stateDir, 'fleet');
  fs.mkdirSync(fleetDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'fleet-owner.json'), JSON.stringify({ ownerId: 'test' }), { mode: 0o600 });

  const bridge = createFleetHubBridge({
    stateDir,
    workspaceDir: stateDir,
    enabled: true,
  });

  const { catalogPath, serverNames } = bridge.ensureLeadMcpCatalog({
    leadId: 'lead-1',
    provider: 'codex',
    cwd: stateDir,
    mode: 'ACT',
  });
  assert.ok(serverNames.includes('fleet'));
  assert.ok(serverNames.includes('tevault'));
  assert.ok(serverNames.includes('toolsengine'));
  assert.ok(serverNames.includes('telogins'));
  assert.equal(fs.statSync(catalogPath).mode & 0o077, 0, 'MCP catalog must be mode 0600');
  const catalogJson = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  assert.ok(catalogJson.mcpServers.tevault.env.TEVAULT_HOME, 'shared tevault MCP catalog binds TEVAULT_HOME');
  assert.equal(catalogJson.mcpServers.tevault.env.TEAA_VAULT_HOME, catalogJson.mcpServers.tevault.env.TEVAULT_HOME);
  assert.equal(catalogJson.mcpServers.tevault.env.TEVAULT_DIR, catalogJson.mcpServers.tevault.env.TEVAULT_HOME);

  const isoVault = path.join(stateDir, 'iso-vault');
  const isoCat = bridge.ensureLeadMcpCatalog({
    leadId: 'lead-iso',
    provider: 'antigravity',
    cwd: stateDir,
    mode: 'ACT',
    isolatedVaultDir: isoVault,
  });
  const isoCatalogJson = JSON.parse(fs.readFileSync(isoCat.catalogPath, 'utf8'));
  assert.equal(isoCatalogJson.mcpServers.tevault.env.TEVAULT_HOME, isoVault);
  assert.equal(isoCatalogJson.mcpServers.tevault.env.TEAA_VAULT_HOME, isoVault);
  assert.equal(isoCatalogJson.mcpServers.tevault.env.TEVAULT_DIR, isoVault);

  const delegationEnv = { TEHARNESS_MCP_CONFIG: catalogPath };

  const codexSpec = buildDriverLaunchSpec('codex', { cwd: stateDir, mode: 'ACT', delegationEnv });
  // Codex keeps quotes in a `-c` path segment as part of the server name, so registrations must be bare.
  assert.ok(codexSpec.args.some((a) => a.startsWith('mcp_servers.fleet=')), 'Codex app-server receives fleet MCP override');
  assert.ok(codexSpec.args.some((a) => a.startsWith('mcp_servers.tevault=')), 'Codex app-server receives tevault MCP override');
  assert.ok(!codexSpec.args.some((a) => a.startsWith('mcp_servers."')), 'Codex MCP registrations never quote the server name');

  const claudeSpec = buildDriverLaunchSpec('claude', { cwd: stateDir, mode: 'ACT', delegationEnv });
  const mcpIdx = claudeSpec.args.indexOf('--mcp-config');
  assert.ok(mcpIdx >= 0, 'Claude receives --mcp-config');
  assert.equal(claudeSpec.args[mcpIdx + 1], catalogPath);

  const grokSpec = buildDriverLaunchSpec('grok', { cwd: stateDir, mode: 'ACT', delegationEnv });
  assert.ok(Array.isArray(grokSpec.mcpServers));
  assert.ok(grokSpec.mcpServers.some((s) => s.name === 'fleet'));

  // READ mode omits worker-mutating fleet submit server while keeping read-safe connectors
  const readCat = bridge.ensureLeadMcpCatalog({
    leadId: 'lead-1',
    provider: 'codex',
    cwd: stateDir,
    mode: 'READ',
  });
  assert.equal(readCat.serverNames.includes('fleet'), false);
  assert.ok(readCat.serverNames.includes('toolsengine'));
});

test('Fleet+FRA 3: Live TEHarness server starts Fleet V6 Hub + FRA reconciliation and enforces contract review gate over /api/fleet', async (t) => {
  const stateDir = makeTempDir(t, 'th-live-fleet-');
  const tokenFile = path.join(stateDir, 'fra.token');
  fs.writeFileSync(tokenFile, 'test-fra-bridge-token\n', { mode: 0o600 });

  // Start mock FRA Connect broker on loopback
  const winPair = 'pair-' + 'd'.repeat(32);
  const thinPair = 'pair-' + 'e'.repeat(32);
  const mockBroker = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/device/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [
            {
              pairId: winPair,
              name: 'WinStationQA',
              state: 'connected',
              folder: 'C:\\Users\\user\\Work',
              allowWorkers: true,
              workAllowed: true,
              resources: { host: { platform: 'win32', arch: 'x64' } },
            },
            {
              pairId: thinPair,
              name: 'SurfaceThin',
              state: 'connected',
              folder: '/home/user/Work',
              allowWorkers: false,
              workAllowed: false,
            },
          ],
        },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => mockBroker.listen(0, '127.0.0.1', resolve));
  const brokerPort = mockBroker.address().port;
  t.after(() => new Promise((resolve) => mockBroker.close(resolve)));

  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    enableFleetHub: true,
    connectConfig: {
      brokerUrl: `http://127.0.0.1:${brokerPort}/`,
      tokenFile,
      workspaceId: 'ws_default',
      localName: 'linux-hub-test',
    },
  });
  const { url } = await harness.listen();
  t.after(() => harness.close());

  const origin = new URL(url).origin;
  const authHeaders = {
    'content-type': 'application/json',
    'x-teharness-fleet': '1',
    origin,
  };
  // Cross-origin request must be refused with 403
  const crossOrigin = await fetch(`${url}/api/fleet`, { headers: { origin: 'https://evil.example.org' } });
  assert.equal(crossOrigin.status, 403);

  // GET /api/fleet starts/verifies Hub + FRA sync
  const fleetRes = await fetch(`${url}/api/fleet`, { headers: { origin } });
  assert.equal(fleetRes.status, 200, await fleetRes.clone().text());
  const fleetJson = await fleetRes.json();
  assert.equal(fleetJson.ok, true);
  assert.equal(fleetJson.fleet.enabled, true);
  assert.equal(fleetJson.fleet.running, true);
  assert.ok(Number.isInteger(fleetJson.fleet.hubPid) && fleetJson.fleet.hubPid > 0);
  assert.equal(fleetJson.fleet.windowsWorkerCount, 1);
  assert.equal(fleetJson.fleet.remoteWorkerCount, 1);
  const hubPid = fleetJson.fleet.hubPid;

  // Verify contract submission WITH openPoints > 0 is strictly refused by contract review gate!
  const badSubmit = await fetch(`${url}/api/fleet`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      action: 'submit',
      idempotencyKey: 'bad-unverified-contract-1',
      contract: {
        objective: 'Write unverified output file.',
        scope: 'Write out/unverified.txt nicely.',
        outputs: [{ id: 'unchecked', path: 'out/unverified.txt', description: 'Output with no check covering it' }],
        definitionOfDone: 'Done cleanly.',
      },
    }),
  });
  assert.equal(badSubmit.status, 422);
  const badJson = await badSubmit.json();
  assert.equal(badJson.ok, false);
  assert.equal(badJson.result?.code, 'CONTRACT_REVIEW_OPEN_POINTS');
  assert.ok(badJson.result?.openPoints?.length > 0);

  // Verify well-formed contract passes review with openPoints === 0
  const goodReview = await fetch(`${url}/api/fleet`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      action: 'review',
      contract: {
        objective: 'Write verified out/hello.json inside assigned workspace.',
        scope: 'Create out/hello.json containing {"ok":true} inside assigned workspace.',
        outputs: [{ id: 'hello', path: 'out/hello.json', description: 'Verified JSON artifact' }],
        checks: [{
          id: 'verify-hello',
          description: 'out/hello.json exists and contains ok=true',
          command: 'node -e "const d=JSON.parse(require(\'fs\').readFileSync(\'out/hello.json\',\'utf8\')); if(!d.ok) process.exit(1);"',
          timeoutSeconds: 30,
        }],
        definitionOfDone: 'out/hello.json exists and verify-hello check exits 0.',
      },
    }),
  });
  assert.equal(goodReview.status, 200);
  const goodJson = await goodReview.json();
  assert.equal(goodJson.ok, true);
  assert.deepEqual(goodJson.review?.openPoints, []);

  // Close harness and verify Fleet Hub child process terminates cleanly
  await harness.close();
  let hubAlive = true;
  try {
    process.kill(hubPid, 0);
  } catch {
    hubAlive = false;
  }
  assert.equal(hubAlive, false, 'Fleet V6 Hub process must terminate cleanly on server.close()');
});

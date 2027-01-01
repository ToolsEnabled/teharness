import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  WORKSPACE_PRESETS,
  resolveWorkspacePolicy,
  applyWorkspacePolicyPatch,
  detectWorkspacePreset,
} from '../server/lib/workspace-policy.mjs';
import { resolveWorkspaceVault } from '../server/lib/workspace-vault.mjs';
import {
  ensureIsolatedWorkspaceKnowledge,
  resolveWorkspaceKnowledge,
  syncScopedWorkspaceKnowledge,
} from '../server/lib/workspace-knowledge.mjs';
import {
  workspaceConnectorScopesLocked,
  workerComputers,
} from '../web/workspaces.js';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';
import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function gitIn(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

test('workspace-policy resolves presets, custom overrides, and unlocks non-fenced encrypted/microvm workspaces', () => {
  // Non-fenced microvm-luks2 workspace MUST honor explicit host Knowledge + shared TEVault
  const ws = {
    id: 'ws-business',
    name: 'Business',
    isolationMode: 'microvm-luks2',
    knowledgeMode: 'host',
    isolatedVault: false,
  };
  const pol = resolveWorkspacePolicy(ws);
  assert.equal(pol.fencedLocked, false);
  assert.equal(pol.knowledgeMode, 'host');
  assert.equal(pol.vaultScope, 'shared');
  assert.equal(workspaceConnectorScopesLocked(ws), false);

  // Easy-access preset
  const easy = applyWorkspacePolicyPatch(ws, { preset: 'easy-access' });
  assert.equal(easy.policy.preset, 'easy-access');
  assert.equal(easy.policy.knowledgeMode, 'host');
  assert.equal(easy.policy.vaultScope, 'shared');
  assert.equal(easy.policy.folderAccess, 'open');
  assert.equal(easy.policy.crossComputerAccess, 'shared');
  assert.equal(easy.policy.boardSharing, 'shared');
  assert.equal(easy.policy.hostMcps, 'shared');
  assert.equal(easy.policy.computerCardIsolation, 'auto');

  // Balanced preset + custom allowlisted sync projects
  const bal = applyWorkspacePolicyPatch(ws, { preset: 'balanced', knowledgeSyncProjects: 'alpha, beta-1, INVALID!!' });
  assert.equal(bal.policy.preset, 'balanced');
  assert.equal(bal.policy.knowledgeMode, 'synced');
  assert.equal(bal.policy.knowledgeInheritGlobalRules, true);
  assert.deepEqual(bal.policy.knowledgeSyncProjects, ['alpha', 'beta-1']);

  // Strict preset
  const strict = applyWorkspacePolicyPatch(ws, { preset: 'strict' });
  assert.equal(strict.policy.preset, 'strict');
  assert.equal(strict.policy.knowledgeMode, 'isolated');
  assert.equal(strict.policy.vaultScope, 'workspace');
  assert.equal(strict.policy.computerCardIsolation, 'microvm');
  assert.equal(strict.policy.boardSharing, 'workspace');
  assert.equal(strict.policy.hostMcps, 'workspace');
  assert.equal(strict.policy.passkeySharing, 'off');

  // Custom granular mix
  const custom = applyWorkspacePolicyPatch(ws, {
    preset: 'strict',
    knowledgeMode: 'host',
    vaultScope: 'off',
    crossComputerAccess: 'local',
  });
  assert.equal(custom.policy.preset, 'custom');
  assert.equal(detectWorkspacePreset(custom.policy), 'custom');
  assert.equal(custom.policy.knowledgeMode, 'host');
  assert.equal(custom.policy.vaultScope, 'off');
  assert.equal(custom.policy.crossComputerAccess, 'local');
  assert.ok(WORKSPACE_PRESETS['easy-access'] && WORKSPACE_PRESETS.balanced && WORKSPACE_PRESETS.strict);
});

test('fencedFolder customer/family workspaces stay fail-closed and cannot disable isolation', () => {
  const fenced = {
    id: 'ws-family',
    name: 'Family',
    fencedFolder: '/tmp/family-fence',
    isolationMode: 'encrypted-folder',
  };
  assert.equal(workspaceConnectorScopesLocked(fenced), true);

  const attempt = applyWorkspacePolicyPatch(fenced, {
    preset: 'easy-access',
    knowledgeMode: 'host',
    vaultScope: 'shared',
    folderAccess: 'open',
    crossComputerAccess: 'shared',
    boardSharing: 'shared',
    hostMcps: 'shared',
  }, { fencedFolder: fenced.fencedFolder });

  assert.equal(attempt.policy.fencedLocked, true);
  assert.equal(attempt.policy.knowledgeMode, 'isolated');
  assert.equal(attempt.policy.vaultScope, 'workspace');
  assert.equal(attempt.policy.folderAccess, 'workspace');
  assert.equal(attempt.policy.crossComputerAccess, 'workspace');
  assert.equal(attempt.policy.boardSharing, 'workspace');
  assert.equal(attempt.policy.hostMcps, 'workspace');
});

test('workspace-vault honors shared, workspace, and off even on microvm-luks2 workspaces', (t) => {
  const stateDir = makeTmp('teharness-vault-pol-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const workspaces = [
    { id: 'ws-shared-vm', name: 'Shared VM', isolationMode: 'microvm-luks2', isolatedVault: false, vaultScope: 'shared' },
    { id: 'ws-iso-vm', name: 'Iso VM', isolationMode: 'microvm-luks2', isolatedVault: true, vaultScope: 'workspace' },
    { id: 'ws-off', name: 'No Vault', isolationMode: 'standard', vaultScope: 'off' },
    { id: 'ws-fenced', name: 'Fenced', isolationMode: 'encrypted-folder', fencedFolder: '/tmp/f', isolatedVault: false, vaultScope: 'shared' },
  ];

  const s1 = resolveWorkspaceVault({ stateDir, workspaces, workspaceId: 'ws-shared-vm' });
  assert.equal(s1.vaultScope, 'user');
  assert.equal(s1.vaultDir, null);
  assert.equal(s1.disabled, false);

  const s2 = resolveWorkspaceVault({ stateDir, workspaces, workspaceId: 'ws-iso-vm' });
  assert.equal(s2.vaultScope, 'workspace:ws-iso-vm');
  assert.ok(s2.vaultDir.endsWith(path.join('vault', 'workspaces', 'ws-iso-vm')));
  assert.equal(s2.disabled, false);

  const s3 = resolveWorkspaceVault({ stateDir, workspaces, workspaceId: 'ws-off' });
  assert.equal(s3.vaultScope, 'off');
  assert.equal(s3.vaultDir, null);
  assert.equal(s3.disabled, true);
  assert.equal(s3.passkeyAllowed, false);

  // Fenced folder overrides shared -> always workspace vault
  const s4 = resolveWorkspaceVault({ stateDir, workspaces, workspaceId: 'ws-fenced' });
  assert.equal(s4.vaultScope, 'workspace:ws-fenced');
  assert.ok(s4.vaultDir);
});

test('scoped Knowledge sync ("synced" mode) syncs global rules and allowlisted projects without leaking private projects', (t) => {
  const base = makeTmp('teharness-kb-sync-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const hostDir = path.join(base, 'host-kb');
  const wsDir = path.join(base, 'ws-kb');
  const hostConfig = ensureIsolatedWorkspaceKnowledge(hostDir, { workspaceName: 'Canonical Host' });
  const hostRepo = path.join(hostDir, 'repo');

  // Seed host global rules + two host projects (one allowlisted, one unrelated)
  fs.writeFileSync(path.join(hostRepo, 'rules', 'global.md'), '# Global Rules\n\nRule D1: Host canonical rule.\n');
  fs.mkdirSync(path.join(hostRepo, 'projects', 'shared-proj'), { recursive: true });
  fs.writeFileSync(path.join(hostRepo, 'projects', 'shared-proj', 'brief.md'), '# Shared Project\n\nFrom host.\n');
  fs.mkdirSync(path.join(hostRepo, 'projects', 'host-only-secret'), { recursive: true });
  fs.writeFileSync(path.join(hostRepo, 'projects', 'host-only-secret', 'brief.md'), '# Host Private\n\nMust not enter workspace.\n');
  gitIn(hostRepo, ['add', '-A']);
  gitIn(hostRepo, ['-c', 'user.name=Test', '-c', 'user.email=t@localhost', 'commit', '-m', 'seed host']);

  // First sync: pull global rules + allowlisted 'shared-proj' into workspace
  const first = syncScopedWorkspaceKnowledge({
    workspaceDir: wsDir,
    hostConfigFile: hostConfig,
    inheritGlobalRules: true,
    syncProjects: ['shared-proj', 'ws-outbound'],
    workspaceName: 'Balanced Workspace',
  });
  assert.equal(first.ok, true);
  assert.equal(first.pulledGlobalRules, true);
  assert.deepEqual(first.pulledProjects, ['shared-proj']);

  const wsRepo = path.join(wsDir, 'repo');
  assert.match(fs.readFileSync(path.join(wsRepo, 'rules', 'global.md'), 'utf8'), /Host canonical rule/);
  assert.match(fs.readFileSync(path.join(wsRepo, 'projects', 'shared-proj', 'brief.md'), 'utf8'), /From host/);
  assert.equal(fs.existsSync(path.join(wsRepo, 'projects', 'host-only-secret', 'brief.md')), false, 'unrelated host project must not leak into workspace');

  // Create one allowlisted outbound project AND one private workspace-only project
  fs.mkdirSync(path.join(wsRepo, 'projects', 'ws-outbound'), { recursive: true });
  fs.writeFileSync(path.join(wsRepo, 'projects', 'ws-outbound', 'brief.md'), '# Outbound Shared\n\nCreated in workspace.\n');
  fs.mkdirSync(path.join(wsRepo, 'projects', 'ws-private-only'), { recursive: true });
  fs.writeFileSync(path.join(wsRepo, 'projects', 'ws-private-only', 'brief.md'), '# Private Workspace\n\nNever push to host.\n');
  gitIn(wsRepo, ['add', '-A']);
  gitIn(wsRepo, ['-c', 'user.name=Test', '-c', 'user.email=t@localhost', 'commit', '-m', 'workspace work']);

  // Second sync via resolveWorkspaceKnowledge('synced'): pushes ONLY ws-outbound to host, keeps ws-private-only strictly isolated
  const stateDir = path.join(base, 'state');
  const resolved = resolveWorkspaceKnowledge({
    stateDir,
    workspaces: [{
      id: 'ws-bal',
      name: 'Balanced',
      knowledgeMode: 'synced',
      knowledgeInheritGlobalRules: true,
      knowledgeSyncProjects: ['shared-proj', 'ws-outbound'],
    }],
    workspaceId: 'ws-bal',
    hostConfigPath: hostConfig,
  });
  assert.equal(resolved.mode, 'synced');
  assert.equal(resolved.synced, true);
  assert.equal(resolved.knowledgeScope, 'workspace-synced:ws-bal');

  const second = syncScopedWorkspaceKnowledge({
    workspaceDir: wsDir,
    hostConfigFile: hostConfig,
    inheritGlobalRules: true,
    syncProjects: ['shared-proj', 'ws-outbound'],
    workspaceName: 'Balanced Workspace',
  });
  assert.equal(second.ok, true);
  assert.deepEqual(second.pushedProjects, ['ws-outbound']);
  assert.match(fs.readFileSync(path.join(hostRepo, 'projects', 'ws-outbound', 'brief.md'), 'utf8'), /Created in workspace/);
  assert.equal(fs.existsSync(path.join(hostRepo, 'projects', 'ws-private-only', 'brief.md')), false, 'private workspace project must never leak to host');
});

test('workerComputers honors crossComputerAccess (shared, workspace, local) and fleet-hub-bridge enforces board/hostMcps/vaultDisabled', (t) => {
  const base = makeTmp('teharness-bridge-pol-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const inventory = [
    { id: 'local', status: 'online', reachable: true, workAllowed: true },
    { id: 'ssh-box-1', status: 'online', reachable: true, workAllowed: true },
    { id: 'ssh-box-2', status: 'online', reachable: true, workAllowed: true },
  ];
  const wsShared = { id: 'w1', computerId: 'local', computers: [{ computerId: 'local', allowWorkers: true }], crossComputerAccess: 'shared' };
  const wsScoped = { id: 'w2', computerId: 'local', computers: [{ computerId: 'local', allowWorkers: true }, { computerId: 'ssh-box-1', allowWorkers: true }], crossComputerAccess: 'workspace' };
  const wsLocal = { id: 'w3', computerId: 'local', computers: [{ computerId: 'local', allowWorkers: true }, { computerId: 'ssh-box-1', allowWorkers: true }], crossComputerAccess: 'local' };

  assert.deepEqual(workerComputers([wsShared], { workspaceId: 'w1' }, inventory).map(c => c.id), ['local', 'ssh-box-1', 'ssh-box-2']);
  assert.deepEqual(workerComputers([wsScoped], { workspaceId: 'w2' }, inventory).map(c => c.id), ['local', 'ssh-box-1']);
  assert.deepEqual(workerComputers([wsLocal], { workspaceId: 'w3' }, inventory).map(c => c.id), ['local']);

  // Fleet hub bridge MCP catalog filtering
  const opMcpPath = path.join(base, 'operator-mcp.json');
  fs.writeFileSync(opMcpPath, JSON.stringify({
    mcpServers: {
      board: { command: 'node', args: ['-v'] },
      'custom-host-tool': { command: 'node', args: ['-v'] },
    },
  }));
  const bridge = createFleetHubBridge({
    stateDir: path.join(base, 'state'),
    workspaceDir: base,
    operatorMcpConfigFile: opMcpPath,
  });

  const sharedCat = bridge.ensureLeadMcpCatalog({
    leadId: 'lead-shared',
    provider: 'claude',
    cwd: base,
    mode: 'ACT',
    boardSharing: 'shared',
    hostMcps: 'shared',
    vaultDisabled: false,
  });
  const sharedServers = JSON.parse(fs.readFileSync(sharedCat.catalogPath, 'utf8')).mcpServers;
  assert.ok(sharedServers.board, 'shared board must be present');
  assert.ok(sharedServers['custom-host-tool'], 'shared host MCP must be present');
  assert.ok(sharedServers.tevault, 'tevault must be present when enabled');

  const strictCat = bridge.ensureLeadMcpCatalog({
    leadId: 'lead-strict',
    provider: 'claude',
    cwd: base,
    mode: 'ACT',
    boardSharing: 'workspace',
    hostMcps: 'workspace',
    vaultDisabled: true,
  });
  const strictServers = JSON.parse(fs.readFileSync(strictCat.catalogPath, 'utf8')).mcpServers;
  assert.equal(strictServers.board, undefined, 'boardSharing=workspace must strip shared board');
  assert.equal(strictServers['custom-host-tool'], undefined, 'hostMcps=workspace must omit host MCPs');
  assert.equal(strictServers.tevault, undefined, 'vaultDisabled=true must omit tevault');
});

test('live hub REST API updates workspace presets/policy and runs POST /api/workspaces/:id/knowledge/sync', async (t) => {
  const base = makeTmp('teharness-hub-pol-');
  const stateDir = path.join(base, 'state');
  const hostKbDir = path.join(base, 'host-kb');
  const hostCfg = ensureIsolatedWorkspaceKnowledge(hostKbDir, { workspaceName: 'Hub Host KB' });
  const prevEnv = process.env.TEHARNESS_HOST_KNOWLEDGE_CONFIG;
  process.env.TEHARNESS_HOST_KNOWLEDGE_CONFIG = hostCfg;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.TEHARNESS_HOST_KNOWLEDGE_CONFIG;
    else process.env.TEHARNESS_HOST_KNOWLEDGE_CONFIG = prevEnv;
  });

  const hub = createHarnessServer({ stateDir, execMode: 'preview', port: 0, host: '127.0.0.1', probeVersionsOnStart: false, fleetHubEnabled: false });
  const { port } = await hub.listen();
  t.after(async () => {
    await hub.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const authTok = hub.operatorAuth?.tokenForInternalUse?.() || '';
  const req = async (method, p, body) => {
    const r = await fetch(`${baseUrl}${p}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(authTok ? { authorization: `Bearer ${authTok}` } : {}),
        ...workspaceAdminHeaders(stateDir),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  // Upsert workspace with balanced preset + sync projects + microvm cards
  const up = await req('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-custom-test',
    name: 'Controllable Test',
    preset: 'balanced',
    knowledgeSyncProjects: ['proj-a'],
    computerCardIsolation: 'microvm',
    vaultScope: 'shared',
    boardSharing: 'workspace',
  });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal(up.json.workspace.knowledgeMode, 'synced');
  assert.equal(up.json.workspace.vaultScope, 'shared');
  assert.equal(up.json.workspace.isolatedVault, false);
  assert.equal(up.json.workspace.computerCardIsolation, 'microvm');
  assert.equal(up.json.workspace.boardSharing, 'workspace');
  assert.deepEqual(up.json.workspace.knowledgeSyncProjects, ['proj-a']);

  // Trigger on-demand scoped Knowledge sync endpoint
  const syncRes = await req('POST', '/api/workspaces/ws-custom-test/knowledge/sync', {});
  assert.equal(syncRes.status, 200, JSON.stringify(syncRes.json));
  assert.equal(syncRes.json.ok, true);
  assert.equal(syncRes.json.mode, 'synced');

  // Switch to strict isolated -> sync endpoint refuses cleanly with 409
  const upIso = await req('POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-custom-test',
    name: 'Controllable Test',
    preset: 'strict',
  });
  assert.equal(upIso.status, 200);
  const syncIso = await req('POST', '/api/workspaces/ws-custom-test/knowledge/sync', {});
  assert.equal(syncIso.status, 409);
  assert.equal(syncIso.json.error, 'workspace_knowledge_isolated');

  // Isolation-host endpoint exposes computerCardHost probe
  const isoHost = await req('GET', '/api/workspaces/isolation-host');
  assert.equal(isoHost.status, 200);
  assert.ok(isoHost.json.computerCardHost && typeof isoHost.json.computerCardHost.ready === 'boolean');
});

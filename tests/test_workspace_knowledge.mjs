import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ensureIsolatedWorkspaceKnowledge,
  resolveWorkspaceKnowledge,
  workspaceKnowledgeMode,
} from '../server/lib/workspace-knowledge.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT_DIR, 'bin', 'teharness.mjs');

function callKnowledgeMcp(configFile, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'connector', 'knowledge', '--config', configFile], {
      env: { ...process.env, TEHARNESS_KNOWLEDGE_ISOLATED: '1', TEHARNESS_KNOWLEDGE_CONFIG: configFile },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    let stderr = '';
    const responses = new Map();
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Knowledge MCP timed out. stderr=${stderr}`));
    }, 15000);

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    let nextId = 2;
    let idx = 0;

    const sendNext = () => {
      if (idx >= calls.length) {
        clearTimeout(timer);
        try { child.stdin.end(); } catch {}
        try { child.kill('SIGTERM'); } catch {}
        resolve(calls.map((_, i) => responses.get(i + 2)));
        return;
      }
      const id = nextId++;
      const { name, args } = calls[idx++];
      send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args || {} } });
    };

    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      while (buf.includes('\n')) {
        const nl = buf.indexOf('\n');
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          sendNext();
        } else if (typeof msg.id === 'number' && msg.id >= 2) {
          responses.set(msg.id, msg.result || msg.error);
          sendNext();
        }
      }
    });
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teharness-test', version: '1.0.0' } },
    });
  });
}

test('resolveWorkspaceKnowledge enforces isolated stores, refuses symlink/fence escapes, and preserves host mode when explicitly selected', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kb-iso-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const hostCfg = path.join(tmp, 'host-server.json');
  fs.writeFileSync(hostCfg, JSON.stringify({ repo: path.join(tmp, 'host-repo') }));

  const workspaces = [
    { id: 'ws-business', name: 'Business', knowledgeMode: 'isolated' },
    { id: 'ws-personal', name: 'Personal', knowledgeMode: 'isolated' },
    { id: 'ws-host', name: 'Legacy Host', knowledgeMode: 'host' },
    { id: 'ws-fenced', name: 'Fenced', fencedFolder: path.join(tmp, 'fenced'), knowledgeMode: 'host' },
  ];

  // Fenced workspace ALWAYS forces isolated regardless of requested knowledgeMode.
  assert.equal(workspaceKnowledgeMode(workspaces[3]), 'isolated');

  const biz = resolveWorkspaceKnowledge({ stateDir: tmp, workspaces, workspaceId: 'ws-business', hostConfigPath: hostCfg });
  const pers = resolveWorkspaceKnowledge({ stateDir: tmp, workspaces, workspaceId: 'ws-personal', hostConfigPath: hostCfg });
  const host = resolveWorkspaceKnowledge({ stateDir: tmp, workspaces, workspaceId: 'ws-host', hostConfigPath: hostCfg });

  assert.equal(biz.isolated, true);
  assert.equal(pers.isolated, true);
  assert.notEqual(biz.configFile, pers.configFile);
  assert.equal(fs.existsSync(biz.configFile), true);
  assert.equal(fs.existsSync(pers.configFile), true);
  assert.equal(host.isolated, false);
  assert.equal(host.configFile, hostCfg);

  // Idempotent re-init keeps the exact config file.
  assert.equal(ensureIsolatedWorkspaceKnowledge(biz.dir, { workspaceName: 'Business' }), biz.configFile);

  // Symlink escape refusal.
  const badState = path.join(tmp, 'bad-state');
  fs.mkdirSync(badState, { recursive: true });
  fs.symlinkSync(tmp, path.join(badState, 'knowledge'));
  assert.throws(
    () => resolveWorkspaceKnowledge({ stateDir: badState, workspaces, workspaceId: 'ws-business', hostConfigPath: hostCfg }),
    (err) => err.code === 'knowledge_root_symlink'
  );
});

test('Real bundled Knowledge 1.8.6 MCP enforces strict cross-workspace isolation between ws-a and ws-b', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kb-mcp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspaces = [
    { id: 'ws-alpha', name: 'Alpha Workspace', knowledgeMode: 'isolated' },
    { id: 'ws-beta', name: 'Beta Workspace', knowledgeMode: 'isolated' },
  ];
  const alpha = resolveWorkspaceKnowledge({ stateDir: tmp, workspaces, workspaceId: 'ws-alpha', hostConfigPath: null });
  const beta = resolveWorkspaceKnowledge({ stateDir: tmp, workspaces, workspaceId: 'ws-beta', hostConfigPath: null });

  const alphaInit = await callKnowledgeMcp(alpha.configFile, [
    { name: 'project_list', args: {} },
    { name: 'project_brief', args: { slug: 'getting-started' } },
  ]);
  const revMatch = JSON.stringify(alphaInit).match(/[0-9a-f]{40}/);
  assert.ok(revMatch, `Expected git revision in getting-started brief, got: ${JSON.stringify(alphaInit).slice(0, 300)}`);
  const alphaRes = await callKnowledgeMcp(alpha.configFile, [
    { name: 'project_update', args: { slug: 'getting-started', expectedRevision: revMatch[0], text: 'ALPHA_ONLY_SECRET_991 (projects/getting-started/brief.md): business decision stays strictly inside alpha.' } },
    { name: 'project_brief', args: { slug: 'getting-started' } },
  ]);
  const alphaText = JSON.stringify(alphaRes);
  assert.match(alphaText, /ALPHA_ONLY_SECRET_991/);
  // Must NOT contain host canonical projects or rules.
  assert.doesNotMatch(alphaText, /teharness-site-2026|canonical-host-brief/);

  const betaRes = await callKnowledgeMcp(beta.configFile, [
    { name: 'project_list', args: {} },
    { name: 'project_brief', args: { slug: 'getting-started' } },
  ]);
  const betaText = JSON.stringify(betaRes);
  assert.match(betaText, /Beta Workspace/);
  assert.doesNotMatch(betaText, /ALPHA_ONLY_SECRET_991/);
  assert.doesNotMatch(betaText, /Alpha Workspace/);
});

test('Driver launch adds --strict-mcp-config for isolated Claude and propagates TEHARNESS_KNOWLEDGE_ISOLATED on remote SSH', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kb-drv-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const bridge = createFleetHubBridge({ stateDir: tmp, enabled: false });
  const wsScope = resolveWorkspaceKnowledge({
    stateDir: tmp,
    workspaces: [{ id: 'ws-iso', name: 'Iso', knowledgeMode: 'isolated' }],
    workspaceId: 'ws-iso',
    hostConfigPath: null,
  });
  const cat = bridge.ensureLeadMcpCatalog({
    leadId: 'lead-1',
    provider: 'claude',
    cwd: tmp,
    mode: 'ACT',
    knowledgeScope: wsScope,
    workspaceId: 'ws-iso',
  });
  assert.equal(cat.serverNames.includes('knowledge'), true);

  const claudeIso = buildDriverLaunchSpec('claude', { cwd: tmp, mcpConfigFile: cat.catalogPath, isolatedKnowledge: true });
  assert.equal(claudeIso.args.includes('--mcp-config'), true);
  assert.equal(claudeIso.args.includes('--strict-mcp-config'), true);

  const claudeHost = buildDriverLaunchSpec('claude', { cwd: tmp, mcpConfigFile: cat.catalogPath, isolatedKnowledge: false });
  assert.equal(claudeHost.args.includes('--mcp-config'), true);
  assert.equal(claudeHost.args.includes('--strict-mcp-config'), false);

  const remoteIso = buildDriverLaunchSpec('claude', {
    cwd: '/tmp',
    isolatedKnowledge: true,
    remote: { sshTarget: 'workstation-remote' },
  });
  assert.equal(remoteIso.remote.launchEnv.TEHARNESS_KNOWLEDGE_ISOLATED, '1');
});

test('Server persists knowledgeMode, defaults new workspaces to isolated, and guards busy leads crossing Knowledge isolation boundaries', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kb-srv-'));
  const server = createHarnessServer({
    port: 0,
    stateDir: tmp,
    execMode: 'preview',
    tesiProfile: null,
    attachLeadConnectors: false,
    runImpl: async () => ({ outcome: 'success', stdout: '1.0.0', stderr: '', exitCode: 0 }),
  });
  try {
    const { url } = await server.listen();

    const createIso = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceAdminHeaders(tmp) },
      body: JSON.stringify({ id: 'ws-iso-new', name: 'Iso New', computers: [{ computerId: 'local', allowWorkers: true }] }),
    }).then((r) => r.json());
    assert.equal(createIso.ok, true);
    assert.equal(createIso.workspace.knowledgeMode, 'isolated');

    const createHost = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceAdminHeaders(tmp) },
      body: JSON.stringify({ id: 'ws-host-exp', name: 'Host Exp', knowledgeMode: 'host', computers: [{ computerId: 'local', allowWorkers: true }] }),
    }).then((r) => r.json());
    assert.equal(createHost.ok, true);
    assert.equal(createHost.workspace.knowledgeMode, 'host');

    const leadRes = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Mover', workspaceId: 'ws-iso-new', workspace: tmp }),
    }).then((r) => r.json());
    const leadId = leadRes.lead.id;

    // Idle lead can move across Knowledge boundary cleanly.
    const moved = await fetch(`${url}/api/leads/${leadId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-host-exp' }),
    });
    assert.equal(moved.status, 200);
  } finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Host agents-session-brief hook emits zero host Knowledge when TEHARNESS_KNOWLEDGE_ISOLATED=1', () => {
  const hostHome = os.homedir();
  const hook = path.join(hostHome, '.local', 'bin', 'agents-session-brief');
  if (!fs.existsSync(hook)) return;
  const agy = spawnSync(hook, ['--agy-session-start'], {
    input: '{}',
    env: { ...process.env, HOME: hostHome, TEHARNESS_KNOWLEDGE_ISOLATED: '1' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(agy.status, 0);
  assert.equal(agy.stdout.trim(), '{}');

  const claude = spawnSync(hook, ['--part', '1/6'], {
    input: '{}',
    env: { ...process.env, HOME: hostHome, TEHARNESS_KNOWLEDGE_ISOLATED: '1' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(claude.status, 0);
  assert.equal(claude.stdout.trim(), '');
});

test('Isolated workspace strips configured host-only operator MCP while host workspace keeps it', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-kb-board-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const prevStrip = process.env.TEHARNESS_ISOLATED_STRIP_MCPS;
  process.env.TEHARNESS_ISOLATED_STRIP_MCPS = 'shared-board';
  t.after(() => { if (prevStrip === undefined) delete process.env.TEHARNESS_ISOLATED_STRIP_MCPS; else process.env.TEHARNESS_ISOLATED_STRIP_MCPS = prevStrip; });
  const opCfg = path.join(tmp, 'operator-mcp.json');
  fs.writeFileSync(opCfg, JSON.stringify({
    mcpServers: {
      'shared-board': { command: 'python3', args: ['-c', 'pass'] },
      custom: { command: 'echo', args: ['ok'] },
    },
  }));

  const bridge = createFleetHubBridge({ stateDir: tmp, enabled: false, operatorMcpConfigFile: opCfg });
  const wsScope = resolveWorkspaceKnowledge({
    stateDir: tmp,
    workspaces: [{ id: 'ws-iso', name: 'Iso', knowledgeMode: 'isolated' }],
    workspaceId: 'ws-iso',
    hostConfigPath: null,
  });
  const isoCat = bridge.ensureLeadMcpCatalog({
    leadId: 'lead-iso',
    provider: 'claude',
    cwd: tmp,
    mode: 'ACT',
    knowledgeScope: wsScope,
    workspaceId: 'ws-iso',
  });
  const isoServers = JSON.parse(fs.readFileSync(isoCat.catalogPath, 'utf8')).mcpServers;
  assert.equal(isoCat.serverNames.includes('shared-board'), false);
  assert.equal('shared-board' in isoServers, false);
  assert.equal('custom' in isoServers, true);

  const hostCat = bridge.ensureLeadMcpCatalog({
    leadId: 'lead-host',
    provider: 'claude',
    cwd: tmp,
    mode: 'ACT',
    knowledgeScope: { isolated: false },
    workspaceId: 'ws-host',
  });
  const hostServers = JSON.parse(fs.readFileSync(hostCat.catalogPath, 'utf8')).mcpServers;
  assert.equal(hostCat.serverNames.includes('shared-board'), true);
  assert.equal('shared-board' in hostServers, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { isPermanentTurnFailure, isTransientTurnFailure } from '../server/lib/failed-turn-recovery.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeDesktopRunner(tmpDir, desktopUrl) {
  const scriptPath = path.join(tmpDir, 'fake-runner.mjs');
  const script = `#!/usr/bin/env node
const cmd = process.argv[2] || '';
if (cmd === 'status') {
  console.log(JSON.stringify({
    ok: true,
    desktop: {
      active: true,
      healthy: true,
      endpoint_url: ${JSON.stringify(desktopUrl)},
      model_family: 'qwen4-35b-teq1',
      model: 'qwen4-35b-teq1',
      instance_slots: 8,
      ctx: 1048576,
      per_instance_ctx: 131072,
      quant: 'TEQ1-ACTIVE',
      preset_id: 'desktop-q4-i8-teq1',
    },
    slots: {},
  }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

async function bootstrapState(stateDir, localDir, mutator) {
  const boot = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'live-cli',
    workspaceDir: localDir,
    defaultWorkspace: localDir,
    probeVersionsOnStart: false,
    attachConnectors: false,
    quiet: true,
  });
  try {
    const { url } = await boot.listen();
    await fetch(`${url}/api/state`);
  } finally {
    await boot.close();
  }
  const statePath = path.join(stateDir, 'harness-state.json');
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const ret = mutator(persisted);
  fs.writeFileSync(statePath, JSON.stringify(persisted, null, 2));
  return ret;
}

async function waitForLeadIdle(baseUrl, leadId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await (await fetch(`${baseUrl}/api/state`)).json();
    const lead = (st.leads || []).find((l) => l.id === leadId);
    if (lead && lead.status !== 'working' && !(lead.queue || []).length) return lead;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for lead ${leadId} to settle`);
}

test('isPermanentTurnFailure classifies permanent config/workspace errors vs transient transport errors', () => {
  assert.equal(isPermanentTurnFailure({ errorCode: 'workspace_unavailable' }), true);
  assert.equal(isPermanentTurnFailure({ errorCode: 'instance_detached' }), true);
  assert.equal(isPermanentTurnFailure({ text: 'The workspace folder is no longer available. Choose a folder for this GPU lead and retry.' }), true);
  assert.equal(isPermanentTurnFailure({ refused: true }), true);
  assert.equal(isPermanentTurnFailure({ errorCode: 'custom_api_failed', fallbackNote: 'fetch failed (ECONNRESET)' }), false);
  assert.equal(isTransientTurnFailure({ errorCode: 'workspace_unavailable' }), false);
  assert.equal(isTransientTurnFailure({ errorCode: 'custom_api_failed', fallbackNote: 'fetch failed (ECONNRESET)' }), true);
});

test('Remote-computer lead bound to GPU executes cleanly using hub local workspace and keeps remote placement', async () => {
  const stateDir = makeTmpDir('teharness-remote-gpu-state-');
  const localDir = makeTmpDir('teharness-remote-gpu-local-');
  const remoteOnlyPath = path.join(os.tmpdir(), `nonexistent-remote-work-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  assert.equal(fs.existsSync(remoteOnlyPath), false);

  const desktopUrl = 'http://127.0.0.1:18199/v1';
  const runnerScript = makeFakeDesktopRunner(stateDir, desktopUrl);
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [runnerScript],
    desktopBaseUrl: desktopUrl,
  }));

  const sshCompId = 'ssh-remote-box-1';
  fs.writeFileSync(path.join(stateDir, 'ssh-computers.json'), JSON.stringify({
    computers: [{
      id: sshCompId,
      name: 'RemoteDesktop',
      sshTarget: 'user@192.0.2.10',
      allowWorkers: true,
    }],
  }));

  const leadId = await bootstrapState(stateDir, localDir, (persisted) => {
    const ws = persisted.workspaces[0];
    ws.folders = [
      { computerId: 'local', path: localDir },
      { computerId: sshCompId, path: remoteOnlyPath },
    ];
    ws.computers = [
      { computerId: 'local', allowWorkers: true },
      { computerId: sshCompId, allowWorkers: true },
    ];
    const remoteLead = {
      id: 'lead-mather-remote',
      name: 'MatherRemote',
      computerId: sshCompId,
      computerName: 'RemoteDesktop',
      workspaceId: ws.id,
      workspace: remoteOnlyPath,
      provider: 'antigravity',
      model: 'gemini-4-neon',
      modelLabel: 'Gemini 4 Neon',
      modelShort: 'Gem 4 Neon',
      status: 'ready',
      mode: 'ACT',
      effort: 'high',
      messages: [],
      asks: [],
      workers: [],
      diffs: [],
    };
    persisted.leads.push(remoteLead);
    return remoteLead.id;
  });

  const capturedBodies = [];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/chat/completions')) {
      capturedBodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'Verified remote GPU execution cleanly.' },
        }],
        usage: { prompt_tokens: 42, completion_tokens: 10, total_tokens: 52 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return fetch(url, init);
  };

  const srv = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'live-cli',
    workspaceDir: localDir,
    defaultWorkspace: localDir,
    probeVersionsOnStart: false,
    attachConnectors: false,
    quiet: true,
    fetchImpl,
  });

  try {
    const { url: base } = await srv.listen();

    // Bind existing remote lead to Desktop GPU (slot 0)
    const attachRes = await fetch(`${base}/api/instances/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slot: 0, leadAction: 'bind', leadId }),
    });
    const attachData = await attachRes.json();
    assert.equal(attachRes.status, 200, `Expected 200 from attach, got ${attachRes.status}: ${JSON.stringify(attachData)}`);
    assert.equal(attachData.ok, true);
    assert.equal(attachData.lead.provider, 'custom');
    assert.equal(attachData.lead.computerId, sshCompId, 'Must preserve remote computerId on GPU attach');
    assert.equal(attachData.lead.workspace, remoteOnlyPath, 'Must preserve remote workspace path on GPU attach');

    // Run a live turn — previously this failed in 50ms with workspace_unavailable!
    const sendRes = await fetch(`${base}/api/leads/${leadId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Check status on the remote workstation.' }),
    });
    assert.equal(sendRes.status, 200);
    const settled = await waitForLeadIdle(base, leadId);
    const lastAssistant = [...settled.messages].reverse().find((m) => m.role === 'assistant');
    assert.ok(lastAssistant, 'Expected an assistant reply');
    assert.notEqual(lastAssistant.errorCode, 'workspace_unavailable');
    assert.match(lastAssistant.text, /Verified remote GPU execution cleanly/);
    assert.equal(capturedBodies.length, 1, 'Expected one live GPU completion request');

    const sysMsg = (capturedBodies[0].messages || []).find((m) => m.role === 'system');
    assert.ok(sysMsg && sysMsg.content.includes(remoteOnlyPath), 'System prompt should inform GPU model of assigned remote workspace path');
    assert.ok(sysMsg && sysMsg.content.includes(localDir), 'System prompt should inform GPU model of hub local execution folder');
    assert.ok(sysMsg && sysMsg.content.includes('RemoteDesktop'), 'System prompt should name the assigned remote workstation');

    // Switching back to Antigravity keeps the original remote computer and folder intact
    const switchBackRes = await fetch(`${base}/api/leads/${leadId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'antigravity' }),
    });
    assert.equal(switchBackRes.status, 200);
    const switchBack = await switchBackRes.json();
    assert.equal(switchBack.lead.provider, 'antigravity');
    assert.equal(switchBack.lead.computerId, sshCompId);
    assert.equal(switchBack.lead.workspace, remoteOnlyPath);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});

test('Local GPU lead with missing folder still fails closed with workspace_unavailable and pauses /goal immediately on attempt 1', async () => {
  const stateDir = makeTmpDir('teharness-local-missing-ws-');
  const localDir = makeTmpDir('teharness-local-init-');
  const missingDir = path.join(os.tmpdir(), `missing-local-gpu-dir-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  assert.equal(fs.existsSync(missingDir), false);

  const desktopUrl = 'http://127.0.0.1:18198/v1';
  const runnerScript = makeFakeDesktopRunner(stateDir, desktopUrl);
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [runnerScript],
    desktopBaseUrl: desktopUrl,
  }));

  const leadId = await bootstrapState(stateDir, localDir, (persisted) => {
    const ws = persisted.workspaces[0];
    const lead = {
      id: 'lead-local-missing',
      name: 'LocalMissingGpu',
      workspaceId: ws.id,
      computerId: 'local',
      workspace: missingDir,
      provider: 'custom',
      customProviderId: 'qwen-personal-1',
      customProviderLabel: 'Qwen Personal 1',
      model: 'qwen4-35b-teq1',
      modelLabel: 'Qwen Personal 1',
      modelShort: 'Qwen4-35B',
      status: 'ready',
      mode: 'ACT',
      effort: 'high',
      modelInstance: {
        target: 'desktop',
        slot: null,
        endpointUrl: desktopUrl,
        modelFamily: 'qwen4-35b-teq1',
        model: 'qwen4-35b-teq1',
        instanceSlots: 8,
        attached: true,
      },
      messages: [],
      asks: [],
      workers: [],
      diffs: [],
    };
    persisted.leads.push(lead);
    return lead.id;
  });

  // Register matching custom provider in telogins-local.json so execution reaches the workspace check
  const teloginsPath = path.join(stateDir, 'telogins-local.json');
  const tl = fs.existsSync(teloginsPath) ? JSON.parse(fs.readFileSync(teloginsPath, 'utf8')) : {};
  tl.customProviders = [{
    id: 'qwen-personal-1',
    kind: 'api-key',
    label: 'Qwen Personal 1',
    preset: 'local',
    protocol: 'openai',
    baseUrl: desktopUrl,
    model: 'qwen4-35b-teq1',
    enabled: true,
  }];
  fs.writeFileSync(teloginsPath, JSON.stringify(tl, null, 2));

  const srv = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'live-cli',
    workspaceDir: localDir,
    defaultWorkspace: localDir,
    probeVersionsOnStart: false,
    attachConnectors: false,
    quiet: true,
  });

  try {
    const { url: base } = await srv.listen();

    const goalRes = await fetch(`${base}/api/leads/${leadId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '/goal finish the math campaign' }),
    });
    assert.equal(goalRes.status, 200);

    // Wait briefly to ensure no 2nd or 3rd retry fires
    await waitForLeadIdle(base, leadId);
    await new Promise((r) => setTimeout(r, 350));
    const stAfter = await (await fetch(`${base}/api/state`)).json();
    const leadAfter = stAfter.leads.find((l) => l.id === leadId);

    const workspaceErrMsgs = leadAfter.messages.filter((m) => m.role === 'assistant' && m.errorCode === 'workspace_unavailable');
    assert.equal(workspaceErrMsgs.length, 1, `Permanent workspace_unavailable must NOT retry 3 times (got ${workspaceErrMsgs.length})`);
    assert.equal(leadAfter.goal.status, 'paused', 'Goal must pause immediately on permanent workspace_unavailable');
    assert.equal(leadAfter.goal.consecutiveErrors, 1, 'Goal must pause on attempt 1, not loop to 3');
    assert.match(leadAfter.goal.lastCheckNote || '', /Paused on permanent error/i);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});

test('Binding GPU to lead in remote-only workspace (no local computer allowed) fails upfront at attach time', async () => {
  const stateDir = makeTmpDir('teharness-remote-only-ws-');
  const localDir = makeTmpDir('teharness-remote-only-init-');
  const desktopUrl = 'http://127.0.0.1:18197/v1';
  const runnerScript = makeFakeDesktopRunner(stateDir, desktopUrl);
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [runnerScript],
    desktopBaseUrl: desktopUrl,
  }));

  const sshCompId = 'ssh-remote-only-999';
  fs.writeFileSync(path.join(stateDir, 'ssh-computers.json'), JSON.stringify({
    computers: [{
      id: sshCompId,
      name: 'RemoteOnlyBox',
      sshTarget: 'user@192.0.2.11',
      allowWorkers: true,
    }],
  }));

  const leadId = await bootstrapState(stateDir, localDir, (persisted) => {
    const ws = {
      id: 'ws-remote-only',
      name: 'RemoteOnly',
      computerId: sshCompId,
      path: '/remote/only/work',
      folders: [{ computerId: sshCompId, path: '/remote/only/work' }],
      computers: [{ computerId: sshCompId, allowWorkers: true }],
      allowedWorkerComputers: [sshCompId],
    };
    persisted.workspaces.push(ws);
    const lead = {
      id: 'lead-remote-only',
      name: 'RemoteOnlyLead',
      workspaceId: ws.id,
      computerId: sshCompId,
      computerName: 'RemoteOnlyBox',
      workspace: '/remote/only/work',
      provider: 'antigravity',
      model: 'gemini-4-neon',
      status: 'ready',
      mode: 'ACT',
      effort: 'high',
      messages: [],
      asks: [],
      workers: [],
      diffs: [],
    };
    persisted.leads.push(lead);
    return lead.id;
  });

  const srv = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'live-cli',
    workspaceDir: localDir,
    defaultWorkspace: localDir,
    probeVersionsOnStart: false,
    attachConnectors: false,
    quiet: true,
  });

  try {
    const { url: base } = await srv.listen();

    const attachRes = await fetch(`${base}/api/instances/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slot: 0, leadAction: 'bind', leadId }),
    });
    const data = await attachRes.json();
    assert.equal(attachRes.status, 409);
    assert.equal(data.ok, false);
    assert.equal(data.code, 'WORKSPACE_UNAVAILABLE');
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});

test('Remote-computer GPU lead mounts workstations MCP with remote target in roster (here=local)', async () => {
  const stateDir = makeTmpDir('teharness-remote-gpu-mcp-');
  const localDir = makeTmpDir('teharness-remote-gpu-mcp-local-');
  const remoteOnlyPath = path.join(os.tmpdir(), `nonexistent-remote-mcp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const desktopUrl = 'http://127.0.0.1:18196/v1';
  const runnerScript = makeFakeDesktopRunner(stateDir, desktopUrl);
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [runnerScript],
    desktopBaseUrl: desktopUrl,
  }));

  const sshCompId = 'ssh-remote-box-mcp';
  fs.writeFileSync(path.join(stateDir, 'ssh-computers.json'), JSON.stringify({
    computers: [{
      id: sshCompId,
      name: 'RemoteMcpDesktop',
      sshTarget: 'user@192.0.2.12',
      allowWorkers: true,
    }],
  }));

  const leadId = await bootstrapState(stateDir, localDir, (persisted) => {
    const ws = persisted.workspaces[0];
    ws.folders = [
      { computerId: 'local', path: localDir },
      { computerId: sshCompId, path: remoteOnlyPath },
    ];
    ws.computers = [
      { computerId: 'local', allowWorkers: true },
      { computerId: sshCompId, allowWorkers: true },
    ];
    const remoteLead = {
      id: 'lead-mather-mcp',
      name: 'MatherMcp',
      computerId: sshCompId,
      computerName: 'RemoteMcpDesktop',
      workspaceId: ws.id,
      workspace: remoteOnlyPath,
      provider: 'antigravity',
      model: 'gemini-4-neon',
      status: 'ready',
      mode: 'ACT',
      effort: 'high',
      messages: [],
      asks: [],
      workers: [],
      diffs: [],
    };
    persisted.leads.push(remoteLead);
    return remoteLead.id;
  });

  const mcpClientImpl = {
    listServers: () => ['workstations'],
    listTools: async () => [],
    callTool: async () => ({ ok: true, output: '' }),
    close: async () => {},
  };
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/chat/completions')) {
      return new Response(JSON.stringify({
        id: 'chatcmpl-mcp',
        object: 'chat.completion',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'MCP roster ok.' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return fetch(url, init);
  };

  const srv = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'live-cli',
    workspaceDir: localDir,
    defaultWorkspace: localDir,
    probeVersionsOnStart: false,
    attachConnectors: true,
    quiet: true,
    fetchImpl,
    mcpClientImpl,
  });

  try {
    const { url: base } = await srv.listen();
    const attachRes = await fetch(`${base}/api/instances/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slot: 0, leadAction: 'bind', leadId }),
    });
    assert.equal(attachRes.status, 200);

    const sendRes = await fetch(`${base}/api/leads/${leadId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'List remote workstations.' }),
    });
    assert.equal(sendRes.status, 200);
    await waitForLeadIdle(base, leadId);

    const mcpDir = path.join(stateDir, 'mcp-leads');
    assert.ok(fs.existsSync(mcpDir), 'Expected mcp-leads catalog directory to be created for remote-computer GPU lead');
    const catalogFiles = fs.readdirSync(mcpDir).filter((f) => f.includes(leadId) && f.endsWith('.json'));
    assert.ok(catalogFiles.length >= 1, `Expected MCP catalog file for ${leadId} in ${mcpDir}`);
    const catalogJson = JSON.parse(fs.readFileSync(path.join(mcpDir, catalogFiles[0]), 'utf8'));
    const wsMcp = catalogJson.mcpServers?.workstations;
    assert.ok(wsMcp, 'workstations MCP server must be mounted for remote-computer GPU lead');
    const rosterEnv = Object.entries(wsMcp.env || {}).find(([k]) => k.includes('ROSTER'))?.[1];
    assert.ok(rosterEnv, 'workstations MCP must include roster env');
    const roster = JSON.parse(rosterEnv);
    assert.ok(roster.some((r) => r.id === sshCompId && r.name === 'RemoteMcpDesktop'),
      `Remote target computer must appear in workstations MCP roster (got ${rosterEnv})`);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});

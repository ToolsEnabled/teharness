// Generic on/off Compute Servers management for TEHarness (`/compute-servers`).
// Pure public-product module (zero personal data, hostnames, IPs, or accounts).
// User-specific servers & bridge scripts live strictly in `<stateDir>/compute-servers.json` (0600).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

export const COMPUTE_SERVER_PROVIDERS = Object.freeze(['colab', 'ssh', 'cloud', 'local', 'custom']);
export const COMPUTE_SERVER_STATUSES = Object.freeze(['off', 'starting', 'on', 'stopping', 'error']);
export const COMPUTE_SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const DEFAULT_COMPUTE_SERVER_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'local-gpu-node',
    name: 'Local Workstation GPU',
    provider: 'local',
    hardware: 'Local Host GPU (auto-detected)',
    vramGb: 16,
    ramGb: 32,
    diskGb: 256,
    billingHint: '0 CU/hr · Local host',
    idleAutoStopMin: 0,
    alwaysOn: true,
    status: 'off',
    bridgeCommand: null,
    bridgeArgs: Object.freeze([]),
    slot: null,
    target: 'desktop',
    endpointUrl: null,
    sshAlias: null,
    vmWorkspaceCapable: true,
    mirrorSyncEnabled: false,
    previewPorts: Object.freeze([3000, 5173, 8000, 8080]),
    attachedWorkspaces: Object.freeze([]),
    lastSyncAt: null,
    lastError: null,
    isTemplate: true,
  }),
  Object.freeze({
    id: 'ephemeral-cloud-gpu',
    name: 'Ephemeral Cloud GPU',
    provider: 'colab',
    hardware: 'On-Demand Cloud GPU (configure in compute-servers.json)',
    vramGb: 24,
    ramGb: 64,
    diskGb: 120,
    billingHint: 'Pay-as-you-go · auto-stop idle',
    idleAutoStopMin: 45,
    alwaysOn: false,
    status: 'off',
    bridgeCommand: null,
    bridgeArgs: Object.freeze([]),
    slot: 'auto',
    target: 'l4',
    endpointUrl: null,
    sshAlias: null,
    vmWorkspaceCapable: true,
    mirrorSyncEnabled: true,
    previewPorts: Object.freeze([3000, 5173, 8000, 8080]),
    attachedWorkspaces: Object.freeze([]),
    lastSyncAt: null,
    lastError: null,
    isTemplate: true,
  }),
  Object.freeze({
    id: 'remote-ssh-compute',
    name: 'Remote SSH Workstation',
    provider: 'ssh',
    hardware: 'Self-Hosted SSH Compute Node',
    vramGb: 24,
    ramGb: 64,
    diskGb: 500,
    billingHint: 'Self-hosted SSH',
    idleAutoStopMin: 0,
    alwaysOn: false,
    status: 'off',
    bridgeCommand: null,
    bridgeArgs: Object.freeze([]),
    slot: null,
    target: null,
    endpointUrl: null,
    sshAlias: null,
    vmWorkspaceCapable: true,
    mirrorSyncEnabled: true,
    previewPorts: Object.freeze([3000, 8000]),
    attachedWorkspaces: Object.freeze([]),
    lastSyncAt: null,
    lastError: null,
    isTemplate: true,
  }),
]);

export function sanitizeComputeServerId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 48);
  return cleaned && COMPUTE_SERVER_ID_RE.test(cleaned) ? cleaned : '';
}

function normalizePortList(raw) {
  if (!Array.isArray(raw)) return [3000, 5173, 8000, 8080];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const n = Number(item);
    if (!Number.isInteger(n) || n < 1 || n > 65535 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    if (out.length >= 16) break;
  }
  return out;
}

function normalizeWorkspaceIdList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const s = String(item || '').trim();
    if (!s || s.length > 120 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normalizeSlot(raw) {
  if (raw === 1 || raw === '1') return 1;
  if (raw === 2 || raw === '2') return 2;
  if (raw === 'auto') return 'auto';
  return null;
}

function clampNonNegNumber(raw, fallback = 0, max = 100_000) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, Math.round(n * 10) / 10);
}

export function normalizeComputeServer(raw, { defaultBridgeCommand = null } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = sanitizeComputeServerId(src.id || src.name || 'compute-node') || 'compute-node';
  const rawProv = String(src.provider || 'custom').trim().toLowerCase();
  const provider = COMPUTE_SERVER_PROVIDERS.includes(rawProv) ? rawProv : 'custom';
  const rawStatus = String(src.status || 'off').trim().toLowerCase();
  const status = COMPUTE_SERVER_STATUSES.includes(rawStatus) ? rawStatus : 'off';
  const name = typeof src.name === 'string' && src.name.trim() ? src.name.trim().slice(0, 80) : id;
  const hardware = typeof src.hardware === 'string' && src.hardware.trim()
    ? src.hardware.trim().slice(0, 140)
    : 'Configurable compute node';
  const bridgeCommand = typeof src.bridgeCommand === 'string' && src.bridgeCommand.trim()
    ? src.bridgeCommand.trim()
    : (defaultBridgeCommand || null);
  const bridgeArgs = Array.isArray(src.bridgeArgs)
    ? src.bridgeArgs.map((a) => String(a)).filter((a) => a.length <= 256).slice(0, 32)
    : [];
  const endpointUrl = typeof src.endpointUrl === 'string' && src.endpointUrl.trim()
    ? src.endpointUrl.trim().slice(0, 300)
    : null;
  const sshAlias = typeof src.sshAlias === 'string' && src.sshAlias.trim()
    ? src.sshAlias.trim().slice(0, 120)
    : null;
  const target = typeof src.target === 'string' && src.target.trim()
    ? src.target.trim().toLowerCase().slice(0, 48)
    : null;
  const billingHint = typeof src.billingHint === 'string' && src.billingHint.trim()
    ? src.billingHint.trim().slice(0, 120)
    : (provider === 'local' ? '0 CU/hr · Local' : 'On-demand compute');
  const alwaysOn = Boolean(src.alwaysOn ?? (provider === 'local' && src.alwaysOn !== false));
  const idleAutoStopMin = Math.max(0, Math.min(1440, Math.round(Number(src.idleAutoStopMin ?? (provider === 'colab' ? 45 : 0)) || 0)));

  return {
    id,
    name,
    provider,
    hardware,
    vramGb: clampNonNegNumber(src.vramGb, 0, 8192),
    ramGb: clampNonNegNumber(src.ramGb, 0, 65536),
    diskGb: clampNonNegNumber(src.diskGb, 0, 1_000_000),
    billingHint,
    idleAutoStopMin,
    alwaysOn,
    status,
    bridgeCommand,
    bridgeArgs,
    slot: normalizeSlot(src.slot),
    target,
    endpointUrl,
    sshAlias,
    vmWorkspaceCapable: src.vmWorkspaceCapable !== false,
    mirrorSyncEnabled: src.mirrorSyncEnabled !== false,
    previewPorts: normalizePortList(src.previewPorts),
    attachedWorkspaces: normalizeWorkspaceIdList(src.attachedWorkspaces),
    lastSyncAt: typeof src.lastSyncAt === 'string' && src.lastSyncAt.trim() ? src.lastSyncAt.trim() : null,
    lastError: typeof src.lastError === 'string' && src.lastError.trim() ? src.lastError.trim().slice(0, 400) : null,
    ...(src.isTemplate ? { isTemplate: true } : {}),
  };
}

export function computeServersConfigPath(stateDir) {
  if (!stateDir) return null;
  return path.join(stateDir, 'compute-servers.json');
}

export function loadComputeServersConfig(stateDir) {
  const envBridge = String(process.env.TEHARNESS_COMPUTE_BRIDGE || '').trim() || null;
  const cfgPath = computeServersConfigPath(stateDir);
  if (cfgPath && fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        const defaultBridgeCommand = typeof parsed.defaultBridgeCommand === 'string' && parsed.defaultBridgeCommand.trim()
          ? parsed.defaultBridgeCommand.trim()
          : envBridge;
        const rawList = Array.isArray(parsed.servers) ? parsed.servers : [];
        const seen = new Set();
        const servers = [];
        for (const item of rawList) {
          const norm = normalizeComputeServer(item, { defaultBridgeCommand });
          if (seen.has(norm.id)) continue;
          seen.add(norm.id);
          servers.push(norm);
        }
        return {
          version: 1,
          configured: true,
          path: cfgPath,
          defaultBridgeCommand,
          servers,
        };
      }
    } catch {
      // Fall through cleanly to generic starter templates if JSON is unreadable.
    }
  }
  return {
    version: 1,
    configured: false,
    path: cfgPath,
    defaultBridgeCommand: envBridge,
    servers: DEFAULT_COMPUTE_SERVER_TEMPLATES.map((t) => normalizeComputeServer(t, { defaultBridgeCommand: envBridge })),
  };
}

export function saveComputeServersConfig(stateDir, cfg) {
  const cfgPath = computeServersConfigPath(stateDir);
  if (!cfgPath) throw new Error('stateDir is required to save compute-servers.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const defaultBridgeCommand = typeof cfg?.defaultBridgeCommand === 'string' && cfg.defaultBridgeCommand.trim()
    ? cfg.defaultBridgeCommand.trim()
    : null;
  const seen = new Set();
  const servers = [];
  for (const item of (Array.isArray(cfg?.servers) ? cfg.servers : [])) {
    const norm = normalizeComputeServer(item, { defaultBridgeCommand });
    delete norm.isTemplate;
    if (seen.has(norm.id)) continue;
    seen.add(norm.id);
    servers.push(norm);
  }
  const payload = {
    version: 1,
    ...(defaultBridgeCommand ? { defaultBridgeCommand } : {}),
    servers,
  };
  const tmpPath = `${cfgPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, cfgPath);
  try { fs.chmodSync(cfgPath, 0o600); } catch {}
  return {
    version: 1,
    configured: true,
    path: cfgPath,
    defaultBridgeCommand,
    servers,
  };
}

export function upsertComputeServer(stateDir, serverInput) {
  const cur = loadComputeServersConfig(stateDir);
  const baseServers = cur.configured ? [...cur.servers] : cur.servers.map((s) => ({ ...s, isTemplate: undefined }));
  const incoming = normalizeComputeServer(serverInput, { defaultBridgeCommand: cur.defaultBridgeCommand });
  delete incoming.isTemplate;
  const idx = baseServers.findIndex((s) => s.id === incoming.id);
  if (idx >= 0) {
    // Preserve attachedWorkspaces / runtime fields if caller omitted them during edit.
    const prev = baseServers[idx];
    baseServers[idx] = normalizeComputeServer({
      ...prev,
      ...serverInput,
      id: prev.id,
      attachedWorkspaces: Array.isArray(serverInput?.attachedWorkspaces)
        ? serverInput.attachedWorkspaces
        : prev.attachedWorkspaces,
    }, { defaultBridgeCommand: cur.defaultBridgeCommand });
  } else {
    baseServers.push(incoming);
  }
  const saved = saveComputeServersConfig(stateDir, {
    defaultBridgeCommand: cur.defaultBridgeCommand,
    servers: baseServers,
  });
  return {
    config: saved,
    server: saved.servers.find((s) => s.id === incoming.id) || incoming,
  };
}

export function removeComputeServer(stateDir, serverId) {
  const id = sanitizeComputeServerId(serverId);
  if (!id) return { removed: false, error: 'Invalid compute server ID' };
  const cur = loadComputeServersConfig(stateDir);
  const next = cur.servers.filter((s) => s.id !== id);
  if (next.length === cur.servers.length) {
    return { removed: false, config: cur, error: `Compute server "${id}" not found` };
  }
  const saved = saveComputeServersConfig(stateDir, {
    defaultBridgeCommand: cur.defaultBridgeCommand,
    servers: next,
  });
  return { removed: true, config: saved };
}

export function updateComputeServerRuntime(stateDir, serverId, patch = {}) {
  const id = sanitizeComputeServerId(serverId);
  if (!id) return null;
  const cur = loadComputeServersConfig(stateDir);
  const idx = cur.servers.findIndex((s) => s.id === id);
  if (idx < 0) return null;
  const nextServers = [...cur.servers];
  const merged = normalizeComputeServer({ ...nextServers[idx], ...patch, id }, {
    defaultBridgeCommand: cur.defaultBridgeCommand,
  });
  delete merged.isTemplate;
  nextServers[idx] = merged;
  const saved = saveComputeServersConfig(stateDir, {
    defaultBridgeCommand: cur.defaultBridgeCommand,
    servers: nextServers,
  });
  return saved.servers.find((s) => s.id === id) || merged;
}

export function setComputeServerWorkspaceAttachment(stateDir, serverId, workspaceId, attached = true) {
  const id = sanitizeComputeServerId(serverId);
  const wsId = String(workspaceId || '').trim();
  if (!id) return { ok: false, error: 'Invalid compute server ID' };
  if (!wsId) return { ok: false, error: 'workspaceId is required' };
  const cur = loadComputeServersConfig(stateDir);
  const idx = cur.servers.findIndex((s) => s.id === id);
  if (idx < 0) return { ok: false, error: `Compute server "${id}" not found` };
  const nextServers = [...cur.servers];
  const prev = nextServers[idx];
  const set = new Set(prev.attachedWorkspaces || []);
  if (attached) set.add(wsId);
  else set.delete(wsId);
  nextServers[idx] = { ...prev, attachedWorkspaces: [...set] };
  const saved = saveComputeServersConfig(stateDir, {
    defaultBridgeCommand: cur.defaultBridgeCommand,
    servers: nextServers,
  });
  return {
    ok: true,
    config: saved,
    server: saved.servers.find((s) => s.id === id) || nextServers[idx],
  };
}

export function listWorkspaceComputeServers(stateDir, workspaceId, { onlyOn = false } = {}) {
  const wsId = String(workspaceId || '').trim();
  if (!wsId) return [];
  const cfg = loadComputeServersConfig(stateDir);
  return cfg.servers.filter((s) => (
    Array.isArray(s.attachedWorkspaces)
    && s.attachedWorkspaces.includes(wsId)
    && (!onlyOn || s.status === 'on')
  ));
}

export function resolveBridgeCommand(server, cfg = null) {
  if (server && typeof server.bridgeCommand === 'string' && server.bridgeCommand.trim()) {
    return { command: server.bridgeCommand.trim(), argsPrefix: Array.isArray(server.bridgeArgs) ? server.bridgeArgs : [] };
  }
  if (cfg && typeof cfg.defaultBridgeCommand === 'string' && cfg.defaultBridgeCommand.trim()) {
    return { command: cfg.defaultBridgeCommand.trim(), argsPrefix: [] };
  }
  const envBridge = String(process.env.TEHARNESS_COMPUTE_BRIDGE || '').trim();
  if (envBridge) return { command: envBridge, argsPrefix: [] };
  return null;
}

function parseJsonLoose(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
        try {
          return JSON.parse(lines[i]);
        } catch {}
      }
    }
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(s.slice(first, last + 1));
      } catch {}
    }
  }
  return null;
}

export async function invokeComputeServerBridge(server, cfg, subArgs = [], {
  timeoutMs = 45_000,
  execImpl = null,
  env = null,
} = {}) {
  const resolved = resolveBridgeCommand(server, cfg);
  if (!resolved) {
    return {
      ok: false,
      unconfigured: true,
      error: 'Compute server bridge not configured in <stateDir>/compute-servers.json.',
    };
  }
  const argv = [...(resolved.argsPrefix || []), ...(Array.isArray(subArgs) ? subArgs.map(String) : [])];
  const startedAt = Date.now();
  try {
    let rawRes;
    if (typeof execImpl === 'function') {
      rawRes = await execImpl(resolved.command, argv, { timeoutMs, env });
    } else {
      rawRes = await new Promise((resolve) => {
        execFile(
          resolved.command,
          argv,
          {
            timeout: Math.max(2000, Number(timeoutMs) || 45_000),
            maxBuffer: 8 * 1024 * 1024,
            env: env ? { ...process.env, ...env } : process.env,
          },
          (err, stdout, stderr) => {
            const exitCode = err
              ? (Number.isInteger(err.code) ? err.code : 1)
              : 0;
            resolve({
              ok: !err,
              code: exitCode,
              stdout: String(stdout || ''),
              stderr: String(stderr || ''),
              error: err ? String(err.message || err) : null,
            });
          },
        );
      });
    }
    const parsed = parseJsonLoose(rawRes?.stdout || '');
    const durationMs = Date.now() - startedAt;
    if (parsed && typeof parsed === 'object') {
      const okFlag = parsed.ok !== undefined ? Boolean(parsed.ok) : (rawRes?.code === 0);
      return {
        ...parsed,
        ok: okFlag,
        exitCode: parsed.exitCode !== undefined ? parsed.exitCode : (rawRes?.code ?? (okFlag ? 0 : 1)),
        durationMs: parsed.durationMs !== undefined ? parsed.durationMs : durationMs,
      };
    }
    const okFlag = rawRes?.ok === true || rawRes?.code === 0;
    return {
      ok: okFlag,
      exitCode: rawRes?.code ?? (okFlag ? 0 : 1),
      stdout: String(rawRes?.stdout || ''),
      stderr: String(rawRes?.stderr || ''),
      durationMs,
      ...(!okFlag ? { error: String(rawRes?.stderr || rawRes?.error || 'Compute bridge command failed').trim().slice(0, 400) } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      error: String(err?.message || err).slice(0, 400),
    };
  }
}

export function mergeComputeServerBridgeStatus(servers, bridgeStatus) {
  const statusMap = bridgeStatus && typeof bridgeStatus === 'object' && bridgeStatus.servers && typeof bridgeStatus.servers === 'object'
    ? bridgeStatus.servers
    : {};
  return (Array.isArray(servers) ? servers : []).map((srv) => {
    const live = statusMap[srv.id];
    if (!live || typeof live !== 'object') {
      return {
        ...srv,
        healthy: srv.status === 'on',
        gpuLive: null,
        sshReady: false,
        vmReady: false,
        vmWorkdir: null,
        billingRate: srv.billingHint,
        activeSlot: srv.slot === 1 || srv.slot === 2 ? srv.slot : null,
        reusedAllocation: false,
      };
    }
    const rawSt = String(live.status || srv.status || 'off').trim().toLowerCase();
    const status = COMPUTE_SERVER_STATUSES.includes(rawSt) ? rawSt : srv.status;
    return {
      ...srv,
      status,
      healthy: live.healthy !== undefined ? Boolean(live.healthy) : status === 'on',
      gpuLive: typeof live.gpuLive === 'string' && live.gpuLive.trim() ? live.gpuLive.trim() : null,
      vramGb: Number.isFinite(Number(live.vramGb)) && Number(live.vramGb) > 0 ? Number(live.vramGb) : srv.vramGb,
      ramGb: Number.isFinite(Number(live.ramGb)) && Number(live.ramGb) > 0 ? Number(live.ramGb) : srv.ramGb,
      diskGb: Number.isFinite(Number(live.diskGb)) && Number(live.diskGb) > 0 ? Number(live.diskGb) : srv.diskGb,
      endpointUrl: typeof live.endpointUrl === 'string' && live.endpointUrl.trim() ? live.endpointUrl.trim() : srv.endpointUrl,
      sshReady: Boolean(live.sshReady),
      vmReady: Boolean(live.vmReady),
      vmWorkdir: typeof live.vmWorkdir === 'string' && live.vmWorkdir.trim() ? live.vmWorkdir.trim() : null,
      lastSyncAt: typeof live.mirrorSyncedAt === 'string' && live.mirrorSyncedAt.trim() ? live.mirrorSyncedAt.trim() : srv.lastSyncAt,
      billingRate: typeof live.billingRate === 'string' && live.billingRate.trim() ? live.billingRate.trim() : srv.billingHint,
      activeSlot: live.activeSlot === 1 || live.activeSlot === 2 ? live.activeSlot : (srv.slot === 1 || srv.slot === 2 ? srv.slot : null),
      reusedAllocation: Boolean(live.reusedAllocation),
    };
  });
}

export function buildComputeServerAgentInstructions(servers, workspaceId) {
  const active = (Array.isArray(servers) ? servers : []).filter((s) => (
    s
    && s.status === 'on'
    && Array.isArray(s.attachedWorkspaces)
    && s.attachedWorkspaces.includes(workspaceId)
  ));
  if (active.length === 0) return '';
  const lines = [
    'Attached Live Compute Servers for this Workspace (0-token direct execution via workstation_run):',
  ];
  for (const s of active) {
    const specs = [
      s.gpuLive || s.hardware,
      s.vramGb ? `${s.vramGb} GB VRAM` : null,
      s.ramGb ? `${s.ramGb} GB RAM` : null,
      s.diskGb ? `${s.diskGb} GB disk` : null,
    ].filter(Boolean).join(' · ');
    const caps = [
      s.vmReady ? `VM ready${s.vmWorkdir ? ` (${s.vmWorkdir})` : ''}` : (s.vmWorkspaceCapable ? 'VM-capable' : null),
      s.mirrorSyncEnabled ? (s.lastSyncAt ? `mirror synced ${s.lastSyncAt}` : 'mirror sync enabled') : null,
      Array.isArray(s.previewPorts) && s.previewPorts.length ? `preview ports: ${s.previewPorts.join(', ')}` : null,
    ].filter(Boolean).join(' · ');
    lines.push(`- ${s.name} (computerId="${s.id}", provider=${s.provider}, status=ON): ${specs}${caps ? ` | ${caps}` : ''}`);
  }
  lines.push('Use workstation_run(computerId="<id>", command="...", folder="<dir>") to run heavy builds, tests, or GPU workloads directly on an attached ON compute server with zero extra LLM tokens.');
  return lines.join('\n');
}

export function parseComputeServersCommandArgs(rawArg = '') {
  const s = String(rawArg || '').trim();
  if (!s) return { ok: true, action: 'open' };
  const parts = s.split(/\s+/);
  const head = parts[0].toLowerCase();
  if (head === 'status' || head === 'list' || head === 'info') {
    return { ok: true, action: 'status' };
  }
  if (head === 'on' || head === 'start') {
    const id = sanitizeComputeServerId(parts[1] || '');
    if (!id) return { ok: false, error: 'Usage: /compute-servers on <server-id> [--vm]' };
    const launchVm = parts.slice(2).some((p) => p === '--vm' || p === 'vm');
    return { ok: true, action: 'on', id, launchVm };
  }
  if (head === 'off' || head === 'stop') {
    const id = sanitizeComputeServerId(parts[1] || '');
    if (!id) return { ok: false, error: 'Usage: /compute-servers off <server-id>' };
    return { ok: true, action: 'off', id };
  }
  if (head === 'sync') {
    const id = sanitizeComputeServerId(parts[1] || '');
    if (!id) return { ok: false, error: 'Usage: /compute-servers sync <server-id>' };
    return { ok: true, action: 'sync', id };
  }
  if (head === 'attach' || head === 'detach') {
    const id = sanitizeComputeServerId(parts[1] || '');
    if (!id) return { ok: false, error: `Usage: /compute-servers ${head} <server-id>` };
    return { ok: true, action: head, id };
  }
  if (head === 'vm' || head === 'launch') {
    const id = sanitizeComputeServerId(parts[1] || '');
    if (!id) return { ok: false, error: 'Usage: /compute-servers vm <server-id>' };
    return { ok: true, action: 'launch-agent', id };
  }
  return {
    ok: false,
    error: 'Usage: /compute-servers [status|on <id> [--vm]|off <id>|sync <id>|attach <id>|detach <id>|vm <id>]',
  };
}

export function formatComputeServerRow(srv) {
  if (!srv) return '';
  const st = String(srv.status || 'off').toUpperCase();
  const specs = [
    srv.vramGb ? `${srv.vramGb}G VRAM` : null,
    srv.ramGb ? `${srv.ramGb}G RAM` : null,
    srv.diskGb ? `${srv.diskGb}G NVMe` : null,
  ].filter(Boolean).join('/');
  const flags = [
    srv.vmReady ? 'VM✓' : (srv.vmWorkspaceCapable ? 'VM' : null),
    srv.mirrorSyncEnabled ? 'Mirror' : null,
    srv.activeSlot ? `Slot ${srv.activeSlot}` : null,
  ].filter(Boolean).join(' · ');
  return `[${st}] ${srv.name} (${srv.id}) · ${specs || srv.hardware}${flags ? ` · ${flags}` : ''}`;
}

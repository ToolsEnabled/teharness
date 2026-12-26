import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { effectiveUserHomeDir } from './state-migration.mjs';
import { scrubSecrets } from './safety-guard.mjs';

const enrollmentUrl = 'https://toolsenabled.ai/connect/';
const managementUrl = enrollmentUrl + '#connected-computers';
const loopbackHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);

export function allowsDeviceInventory(req) {
  const peer = req.socket.remoteAddress;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return false;
  try {
    const host = new URL('http://' + req.headers.host);
    if (!loopbackHosts.has(host.hostname) || req.headers['sec-fetch-site'] === 'cross-site') return false;
    return !req.headers.origin || new URL(req.headers.origin).origin === host.origin;
  } catch {
    return false;
  }
}

// The Connect work runtime reports why an installed, signed-in provider is not offered right now
// (for example a seat at its usage limit, with `until`). Keep only those plain fields, under the
// hub's provider names, so a turn can fail over instead of refusing work the computer can still do.
const HOLD_PROVIDER_NAMES = { claude: 'claude', codex: 'codex', grok: 'grok', gemini: 'antigravity', agy: 'antigravity', antigravity: 'antigravity' };
export function sanitizeProviderHealth(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const iso = (value) => {
    if (typeof value !== 'string' || value.length > 40) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  };
  const text = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');
  for (const [key, entry] of Object.entries(raw)) {
    const provider = HOLD_PROVIDER_NAMES[String(key).toLowerCase()];
    if (!provider || !entry || typeof entry !== 'object') continue;
    const until = iso(entry.until);
    if (!until) continue;
    const resetsAt = iso(entry.resetsAt);
    out[provider] = {
      reason: text(entry.reason, 80),
      class: text(entry.class, 40),
      detail: text(entry.detail, 300),
      until,
      ...(resetsAt ? { resetsAt } : {}),
    };
  }
  return Object.keys(out).length ? out : null;
}

const CREDENTIAL_SEAT_PREFIX_RE = /^(?:Bearer|sk-|rk_|ya29\.|eyJ|1\/\/|dt_[A-Za-z0-9_-]{20,}|glpat-|hf_[A-Za-z0-9]{20,}|xox[baprs]-)/i;

// A seat key is an opaque label for one account seat on a computer; anything that looks like a credential is refused.
export function sanitizeSeatKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!trimmed || /\s/.test(trimmed) || scrubSecrets(trimmed) !== trimmed) return null;
  const clean = trimmed.slice(0, 120);
  if (!clean || CREDENTIAL_SEAT_PREFIX_RE.test(clean) || scrubSecrets(clean) !== clean) return null;
  return clean;
}

export function sanitizeProviderSeats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const provider = HOLD_PROVIDER_NAMES[String(key).toLowerCase()];
    if (!provider) continue;
    const rawSeat = typeof value === 'string'
      ? value
      : (value && typeof value === 'object' ? (value.seatKey ?? value.seatId ?? value.id ?? '') : '');
    const clean = sanitizeSeatKey(rawSeat);
    if (!clean) continue;
    out[provider] = clean;
  }
  return Object.keys(out).length ? out : null;
}

// What the computer's runtime says it can carry over reverse-MCP, per provider (Connect work runtime 2.1.27+
// reports { gemini: true } on Windows). Only literal true values are kept; anything else means "not carried".
export function sanitizeReverseMcpCapabilities(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = String(key).toLowerCase();
    if (value === true && /^[a-z][a-z0-9_-]{0,31}$/.test(name)) out[name] = true;
  }
  return Object.keys(out).length ? out : null;
}

const VALID_LINUX_RUNTIMES = new Set(['native', 'wsl2', 'vz', 'none']);

export function sanitizeRuntimeCapabilities(raw, fallbackPlatform = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  const rawLr = typeof src?.linuxRuntime === 'string' ? src.linuxRuntime.trim().toLowerCase() : '';
  const linuxRuntime = VALID_LINUX_RUNTIMES.has(rawLr)
    ? rawLr
    : (fallbackPlatform === 'linux' ? 'native' : null);
  const linuxRuntimeReady = src?.linuxRuntimeReady === true
    || (linuxRuntime !== null && linuxRuntime !== 'none');
  const mirrorWorktrees = src?.mirrorWorktrees === true || linuxRuntime === 'native';
  const directExec = src?.directExec === true;
  if (!linuxRuntime && !linuxRuntimeReady && !mirrorWorktrees && !directExec) return null;
  const doctorTip = typeof src?.linuxRuntimeDoctorTip === 'string'
    ? src.linuxRuntimeDoctorTip.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240)
    : '';
  return {
    ...(linuxRuntime ? { linuxRuntime } : {}),
    linuxRuntimeReady,
    mirrorWorktrees,
    directExec,
    ...(doctorTip ? { linuxRuntimeDoctorTip: doctorTip } : {}),
  };
}

const VALID_CONNECT_STATES = new Set([
  'connected', 'paused', 'offline', 'unavailable',
  'disconnected', 'connecting', 'reconnecting',
  'starting', 'syncing', 'pending', 'unknown', 'stale', 'degraded',
]);

function displayDevice(row, workerOverrides = null) {
  if (!row || typeof row.pairId !== 'string' || !/^pair-[a-zA-Z0-9_-]+$/.test(row.pairId) ||
      typeof row.name !== 'string' || !row.name.trim() ||
      typeof row.state !== 'string' || !VALID_CONNECT_STATES.has(row.state.toLowerCase())) {
    throw new Error('Invalid Connect inventory');
  }
  const hasOverride = workerOverrides && typeof workerOverrides[row.pairId] === 'boolean';
  const effectiveAllow = hasOverride
    ? workerOverrides[row.pairId]
    : (row.allowWorkers === true && row.workAllowed === true);
  return {
    id: row.pairId,
    name: row.name,
    status: row.state,
    transport: 'ToolsEnabled Connect',
    workAllowed: row.state === 'connected' && typeof row.folder === 'string' &&
      row.folder.trim().length > 0 && effectiveAllow,
  };
}

const publicOrigin = new URL(enrollmentUrl).origin;

function connectorStateDir(env = process.env) {
  const configuredDir = env?.TEHARNESS_CONNECT_STATE_DIR || env?.TESI_CONNECT_STATE_DIR;
  if (configuredDir) return configuredDir;
  const home = effectiveUserHomeDir(env);
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'TESI', 'Connect');
  if (process.platform === 'win32') {
    return path.join(env?.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'TESI', 'Connect', 'state');
  }
  return path.join(home, '.local', 'share', 'tesi-connect');
}

// The installer's device credential authorizes only this computer's own status.
export async function readLocalPairing({stateDir = connectorStateDir(), fetchImpl = fetch,
  configuredOrigin = process.env.TEHARNESS_CONNECT_ORIGIN || process.env.TESI_CONNECT_ORIGIN} = {}) {
  let grant;
  try {
    const raw = await fs.readFile(path.join(stateDir, 'device.json'), 'utf8');
    grant = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    return {status: err.code === 'ENOENT' ? 'unpaired' : 'unavailable'};
  }
  if (grant?.origin !== publicOrigin || (configuredOrigin &&
      configuredOrigin.replace(/\/$/, '') !== publicOrigin)) {
    return {status: 'other-origin'};
  }
  if (!/^dt_[A-Za-z0-9_-]{40,60}$/.test(grant.deviceToken || '')) return {status: 'unavailable'};
  try {
    const response = await fetchImpl(publicOrigin + '/api/connect/device/status', {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2200),
      headers: {authorization: 'Device ' + grant.deviceToken},
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {status: response.status === 401 ? 'revoked' : 'unavailable'};
    }
    const result = await response.json();
    if (result?.active !== true || typeof result.connected !== 'boolean' || typeof result.paused !== 'boolean') {
      return {status: 'unavailable'};
    }
    if (!result.connected) return {status: 'offline'};
    return {status: result.paused ? 'paused' : 'connected'};
  } catch {
    return {status: 'unavailable'};
  }
}

export async function setConnectedComputerAllowWorkers(config, pairId, allowWorkers, { fetchImpl = fetch } = {}) {
  if (typeof pairId !== 'string' || !/^pair-[a-zA-Z0-9_-]+$/.test(pairId)) {
    return { ok: false, status: 400, error: 'invalid_computer_id', message: 'Invalid connected computer id.' };
  }
  if (typeof allowWorkers !== 'boolean') {
    return { ok: false, status: 400, error: 'invalid_allow_workers', message: 'allowWorkers must be true or false.' };
  }
  const { brokerUrl, tokenFile } = config || {};
  if (!brokerUrl || !tokenFile) {
    return { ok: false, unsupported: true, status: 404, error: 'connect_not_configured' };
  }
  try {
    const origin = new URL(brokerUrl);
    if (origin.protocol !== 'http:' || !loopbackHosts.has(origin.hostname) || origin.username ||
        origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
        typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile)) {
      throw new Error('Invalid Connect broker configuration');
    }
    const token = (await fs.readFile(tokenFile, 'utf8')).trim();
    if (!token || /\s/.test(token)) throw new Error('Invalid Connect credential');
    const response = await fetchImpl(new URL('/api/connect/allow-workers', origin), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ id: pairId, allowWorkers }),
    });
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (response.ok && payload?.ok === true) {
      return { ok: true, brokerUpdated: true, id: pairId, allowWorkers: payload.allowWorkers === true };
    }
    if (response.status === 404 && payload?.error === 'connect_unknown') {
      return { ok: false, status: 404, error: 'computer_not_found', message: 'That computer is not connected to this account.' };
    }
    if (response.status === 404 || response.status === 405) {
      return { ok: false, unsupported: true, status: response.status, error: 'connect_toggle_unsupported' };
    }
    return {
      ok: false,
      status: response.status >= 400 && response.status < 600 ? response.status : 503,
      error: 'connect_update_failed',
      message: 'Could not update connected computer worker setting.',
    };
  } catch {
    return {
      ok: false,
      status: 503,
      error: 'connect_inventory_unavailable',
      message: 'Connect broker unavailable while updating computer worker setting.',
    };
  }
}

export async function getConnectedComputers(config) {
  const localAllowWorkers = config.localAllowWorkers !== false;
  const devices = [{
    id: 'local', name: config.localName || os.hostname(),
    status: 'connected', transport: 'local', workAllowed: localAllowWorkers,
  }];
  const {brokerUrl, tokenFile, workspaceId, workerOverrides} = config;
  const fetchImpl = config.fetchImpl || fetch;
  if (!brokerUrl && !tokenFile && !workspaceId) {
    if (config.localOnly) return {status: 200, body: {devices, enrollmentUrl, managementUrl, configured: false}};
    const localPairing = await readLocalPairing();
    return {status: 200, body: {devices, enrollmentUrl, managementUrl, configured: false, localPairing}};
  }
  try {
    const origin = new URL(brokerUrl);
    if (origin.protocol !== 'http:' || !loopbackHosts.has(origin.hostname) || origin.username ||
        origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
        typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile) ||
        (workspaceId !== undefined && (typeof workspaceId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(workspaceId)))) {
      throw new Error('Invalid Connect broker configuration');
    }
    const token = (await fs.readFile(tokenFile, 'utf8')).trim();
    if (!token || /\s/.test(token)) throw new Error('Invalid Connect credential');
    const response = await fetchImpl(new URL('/v1/device/call', origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
      body: JSON.stringify({op: 'status', ...(workspaceId === undefined ? {} : {spaceId: workspaceId})}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Connect broker unavailable');
    }
    const result = await response.json();
    if (result?.ok !== true || !Array.isArray(result.value?.computers)) {
      throw new Error('Invalid Connect broker response');
    }
    devices.push(...result.value.computers.map(row => displayDevice(row, workerOverrides)));
    return {status: 200, body: {devices, enrollmentUrl, managementUrl, configured: true}};
  } catch {
    // Never echo service credentials, native error details or previously authorized rows.
    return {status: 503, body: {devices, enrollmentUrl, managementUrl, configured: true, error: 'connect_inventory_unavailable'}};
  }
}

function readLinuxMemAvailableBytesSync(raw) {
  const m = String(raw || '').match(/^MemAvailable:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) * 1024 : null;
}

let lastLocalCpuSample = null;
let lastLocalCpuPercent = null;
let localCpuMeasureInflight = null;
const LOCAL_CPU_MIN_WINDOW_MS = 500;
const LOCAL_CPU_COLD_WINDOW_MS = 250;

function snapshotCpuTotals(cpus) {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus || []) {
    const t = cpu?.times;
    if (!t) continue;
    const sum = (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
    idle += (t.idle || 0);
    total += sum;
  }
  return { idle, total, atMs: Date.now() };
}

export async function measureLocalCpuBusyPercent() {
  const first = snapshotCpuTotals(os.cpus());
  if (first.total <= 0) return null;
  if (lastLocalCpuSample) {
    const ageMs = first.atMs - lastLocalCpuSample.atMs;
    // Reuse a very recent sample instead of taking a noisy sub-500ms burst and corrupting the baseline.
    if (ageMs >= 0 && ageMs < LOCAL_CPU_MIN_WINDOW_MS && lastLocalCpuPercent !== null) {
      return lastLocalCpuPercent;
    }
    if (ageMs >= LOCAL_CPU_MIN_WINDOW_MS && ageMs <= 60_000) {
      const dTotal = first.total - lastLocalCpuSample.total;
      const dIdle = first.idle - lastLocalCpuSample.idle;
      lastLocalCpuSample = first;
      if (dTotal > 0) {
        const pct = ((dTotal - dIdle) / dTotal) * 100;
        lastLocalCpuPercent = Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
        return lastLocalCpuPercent;
      }
    }
  }
  if (localCpuMeasureInflight) return localCpuMeasureInflight;
  localCpuMeasureInflight = (async () => {
    const start = snapshotCpuTotals(os.cpus());
    if (start.total <= 0) return null;
    await new Promise((r) => setTimeout(r, LOCAL_CPU_COLD_WINDOW_MS));
    const second = snapshotCpuTotals(os.cpus());
    lastLocalCpuSample = second;
    const dTotal = second.total - start.total;
    const dIdle = second.idle - start.idle;
    if (dTotal <= 0) return lastLocalCpuPercent;
    const pct = ((dTotal - dIdle) / dTotal) * 100;
    lastLocalCpuPercent = Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
    return lastLocalCpuPercent;
  })().finally(() => {
    localCpuMeasureInflight = null;
  });
  return localCpuMeasureInflight;
}

export async function readLocalHostResources({ diskPath = effectiveUserHomeDir() } = {}) {
  const totalMemBytes = os.totalmem();
  let availMemBytes = os.freemem();
  if (process.platform === 'linux') {
    try {
      const meminfo = await fs.readFile('/proc/meminfo', 'utf8');
      const parsed = readLinuxMemAvailableBytesSync(meminfo);
      if (Number.isFinite(parsed) && parsed > 0) availMemBytes = parsed;
    } catch {}
  }
  let freeDiskBytes = null;
  try {
    if (typeof fs.statfs === 'function') {
      const targetFsPath = diskPath || effectiveUserHomeDir();
      const st = await fs.statfs(targetFsPath).catch(() => fs.statfs(os.tmpdir()));
      const bavail = Number(st?.bavail);
      const bsize = Number(st?.bsize);
      if (Number.isFinite(bavail) && Number.isFinite(bsize) && bsize > 0) {
        freeDiskBytes = bavail * bsize;
      }
    }
  } catch {}
  const cpus = os.cpus();
  const cpuBusyPercent = await measureLocalCpuBusyPercent();
  const load1m = process.platform === 'win32' ? null : Number((os.loadavg?.()[0] ?? 0).toFixed(2));
  return {
    platform: process.platform,
    arch: process.arch,
    cpuCount: Array.isArray(cpus) && cpus.length ? cpus.length : null,
    cpuBusyPercent,
    load1m,
    totalMemBytes: Number.isFinite(totalMemBytes) && totalMemBytes > 0 ? totalMemBytes : null,
    availMemBytes: Number.isFinite(availMemBytes) && availMemBytes >= 0 ? availMemBytes : null,
    freeDiskBytes,
    measuredAtMs: Date.now(),
  };
}

function extractPeerResources(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cpuCount = Number.isInteger(raw.cpuCount) ? raw.cpuCount
    : (Number.isInteger(raw.cpu?.logicalProcessors) ? raw.cpu.logicalProcessors : null);
  const rawBusy = typeof raw.cpuBusyPercent === 'number' && Number.isFinite(raw.cpuBusyPercent) ? raw.cpuBusyPercent
    : (typeof raw.cpu?.busyPercent === 'number' && Number.isFinite(raw.cpu.busyPercent) ? raw.cpu.busyPercent : null);
  const cpuBusyPercent = rawBusy !== null && rawBusy >= 0 && rawBusy <= 100 ? rawBusy : null;
  const totalMemBytes = Number.isFinite(Number(raw.totalMemBytes)) && Number(raw.totalMemBytes) > 0
    ? Number(raw.totalMemBytes)
    : (Number.isFinite(Number(raw.memory?.physicalTotalBytes)) && Number(raw.memory.physicalTotalBytes) > 0
      ? Number(raw.memory.physicalTotalBytes) : null);
  const availMemBytes = Number.isFinite(Number(raw.availMemBytes)) && Number(raw.availMemBytes) >= 0
    ? Number(raw.availMemBytes)
    : (Number.isFinite(Number(raw.memory?.physicalAvailableBytes)) && Number(raw.memory.physicalAvailableBytes) >= 0
      ? Number(raw.memory.physicalAvailableBytes) : null);
  const freeDiskBytes = Number.isFinite(Number(raw.freeDiskBytes)) && Number(raw.freeDiskBytes) >= 0
    ? Number(raw.freeDiskBytes) : null;
  if (cpuCount === null && totalMemBytes === null && freeDiskBytes === null) return null;
  const nowMs = Date.now();
  const rawMeasured = (typeof raw.measuredAtMs === 'number' || (typeof raw.measuredAtMs === 'string' && raw.measuredAtMs.trim() !== ''))
    ? Number(raw.measuredAtMs)
    : NaN;
  const measuredAtMs = Number.isFinite(rawMeasured) && rawMeasured > 0
    ? Math.min(rawMeasured, nowMs)
    : nowMs;
  return {
    cpuCount,
    cpuBusyPercent,
    load1m: null,
    totalMemBytes,
    availMemBytes,
    freeDiskBytes,
    measuredAtMs,
  };
}

// Probes local host resources plus live resources/capabilities from every connected ToolsEnabled Connect peer.
// Viewer-only peers (allowWorkers === false or HTTP 403) are marked cleanly without failing the rest.
export async function probeConnectedComputerResources(config = {}, {
  fetchImpl = fetch,
  diskPath = effectiveUserHomeDir(),
  probeTimeoutMs = 3500,
  pairId = null,
} = {}) {
  const probedAt = new Date().toISOString();
  const localRes = pairId ? {} : await readLocalHostResources({ diskPath });
  const localAllowWorkers = config?.localAllowWorkers !== false;
  const localCapabilities = sanitizeRuntimeCapabilities({
    linuxRuntime: localRes.platform === 'linux' ? 'native' : 'none',
    linuxRuntimeReady: localRes.platform === 'linux',
    mirrorWorktrees: true,
    directExec: true,
  }, localRes.platform);
  const localDevice = {
    id: 'local',
    name: config.localName || os.hostname(),
    status: 'connected',
    transport: 'local',
    allowWorkers: localAllowWorkers,
    workAllowed: localAllowWorkers,
    platform: localRes.platform,
    arch: localRes.arch,
    ...(localCapabilities ? { capabilities: localCapabilities } : {}),
    resources: localRes,
  };
  const devices = pairId ? [] : [localDevice];
  const resourcesById = pairId ? {} : { local: localRes };
  const { brokerUrl, tokenFile, workspaceId, workerOverrides = null } = config || {};
  if (!brokerUrl && !tokenFile && !workspaceId) {
    return { status: 200, body: { ok: true, probedAt, configured: false, devices, resourcesById } };
  }
  try {
    const origin = new URL(brokerUrl);
    if (origin.protocol !== 'http:' || !loopbackHosts.has(origin.hostname) || origin.username ||
        origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
        typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile)) {
      throw new Error('Invalid Connect broker configuration');
    }
    const token = (await fs.readFile(tokenFile, 'utf8')).trim();
    if (!token || /\s/.test(token)) throw new Error('Invalid Connect credential');
    const statusRes = await fetchImpl(new URL('/v1/device/call', origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'status' }),
    });
    if (!statusRes.ok) {
      await statusRes.body?.cancel();
      throw new Error('Connect broker unavailable');
    }
    const statusData = await statusRes.json();
    if (statusData?.ok !== true || !Array.isArray(statusData.value?.computers)) {
      throw new Error('Invalid Connect broker response');
    }
    const rawRows = pairId ? statusData.value.computers.filter(row => row?.pairId === pairId) : statusData.value.computers;
    const probedRows = await Promise.all(rawRows.map(async (row) => {
      const base = displayDevice(row, workerOverrides);
      const folder = typeof row.folder === 'string' && row.folder.trim() ? row.folder.trim() : null;
      const rowPlatform = typeof row.platform === 'string' && row.platform.trim() ? row.platform.trim() : null;
      const peerEntry = { ...base, ...(folder ? { folder } : {}), ...(rowPlatform ? { platform: rowPlatform } : {}) };
      if (row.state !== 'connected') {
        const note = row.state === 'paused' ? 'Paused' : 'Offline';
        return { device: { ...peerEntry, resourceNote: note }, ids: [base.id], res: { resourceNote: note } };
      }
      if (row.allowWorkers === false || (pairId && (!base.workAllowed || row.workAllowed !== true))) {
        const note = 'Viewer-only (no worker probe)';
        return { device: { ...peerEntry, probeRestricted: true, resourceNote: note }, ids: [base.id], res: { probeRestricted: true, resourceNote: note } };
      }
      try {
        const pRes = await fetchImpl(new URL('/v1/device/call', origin), {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(probeTimeoutMs),
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ op: 'probe', pairId: row.pairId }),
        });
        if (pRes.status === 403) {
          await pRes.body?.cancel();
          const note = 'Viewer-only (no worker probe)';
          return { device: { ...peerEntry, probeRestricted: true, resourceNote: note }, ids: [base.id], res: { probeRestricted: true, resourceNote: note } };
        }
        if (!pRes.ok) {
          await pRes.body?.cancel();
          return { device: { ...peerEntry, resourceNote: 'Probe unavailable' }, ids: [base.id], res: { resourceNote: 'Probe unavailable' } };
        }
        const pData = await pRes.json();
        const val = pData?.ok === true && pData.value && typeof pData.value === 'object' ? pData.value : null;
        const resources = extractPeerResources(val?.resources || val);
        const platform = val?.platform || val?.resources?.host?.platform || null;
        const arch = val?.arch || val?.resources?.host?.arch || null;
        const clis = val?.cliCapabilities && typeof val.cliCapabilities === 'object'
          ? Object.entries(val.cliCapabilities).filter(([, ok]) => ok === true).map(([k]) => (k === 'gemini' ? 'agy' : k))
          : [];
        const peerComputerId = typeof val?.computerId === 'string' && val.computerId.trim() ? val.computerId.trim() : null;
        const ids = [base.id, peerComputerId].filter(Boolean);
        const providerHealth = sanitizeProviderHealth(val?.providerHealth);
        const providerSeats = sanitizeProviderSeats(val?.providerSeats || val?.activeSeats || val?.seats);
        const reverseMcpCapabilities = sanitizeReverseMcpCapabilities(val?.reverseMcpCapabilities);
        const capabilities = sanitizeRuntimeCapabilities(val?.capabilities, platform);
        const enrichedRes = {
          ...(resources || {}),
          ...(platform ? { platform } : {}),
          ...(arch ? { arch } : {}),
          ...(clis.length ? { clis } : {}),
          ...(providerHealth ? { providerHealth } : {}),
          ...(providerSeats ? { providerSeats } : {}),
          ...(reverseMcpCapabilities ? { reverseMcpCapabilities } : {}),
          ...(capabilities ? { capabilities } : {}),
          ...(!resources ? { resourceNote: 'Probe unavailable' } : {}),
        };
        return {
          device: {
            ...peerEntry,
            connectedPairId: base.id,
            ...(peerComputerId ? { computerId: peerComputerId } : {}),
            ...(platform ? { platform } : {}),
            ...(arch ? { arch } : {}),
            ...(clis.length ? { clis } : {}),
            ...(val?.cliCapabilities && typeof val.cliCapabilities === 'object' ? { cliCapabilities: val.cliCapabilities } : {}),
            ...(providerHealth ? { providerHealth } : {}),
            ...(providerSeats ? { providerSeats } : {}),
            ...(reverseMcpCapabilities ? { reverseMcpCapabilities } : {}),
            ...(capabilities ? { capabilities } : {}),
            ...(resources ? { resources } : { resourceNote: 'Probe unavailable' }),
          },
          ids,
          res: enrichedRes,
        };
      } catch {
        return { device: { ...peerEntry, resourceNote: 'Probe timed out' }, ids: [base.id], res: { resourceNote: 'Probe timed out' } };
      }
    }));
    for (const item of probedRows) {
      devices.push(item.device);
      for (const id of item.ids) resourcesById[id] = item.res;
    }
    return { status: 200, body: { ok: true, probedAt, configured: true, devices, resourcesById } };
  } catch {
    return {
      status: 200,
      body: { ok: true, probedAt, configured: true, brokerError: 'connect_inventory_unavailable', devices, resourcesById },
    };
  }
}

'use strict';
// How a request's choice reaches every job: code puts it there, the lead does not (EFFORT-SPEC 2.8).
//
// Before the engine starts a lead's turn for a request it writes that request's facts, { requestId,
// effortChoice }, into <fleet state root>/request-facts/<pid>.json, where <pid> is the process the engine
// started for the turn. It removes the file when the turn ends, and sweeps files of dead processes when it
// starts. The lead never sees the file and no tool argument carries it.
//
// At submit the hub knows the verified local process behind the lead's connection (the runtime's own bridge
// process, fleet-hub.js orchestratorLead). That bridge is a descendant of the process the engine started, so
// the hub walks its parent chain and takes the facts of the nearest ancestor that has any. A file whose
// process is gone, whose start time differs from the one recorded, or whose content is not exactly the
// expected shape is ignored: the job then has no stamped facts and is sized as the default.
//
// The engine writes a file for EVERY lead turn it starts. A turn with no request behind it gets a file that says
// only that: { leadTurn: true }. The hub then knows the job comes from a lead turn, and whatever effort value
// that turn wrote on the job is not read: a lead can never set a depth by hand. A lead that runs on another
// computer reaches this hub through a bridge process the engine starts here for it; the engine writes the same
// file for that bridge process, so the same lookup finds it.
//
// Two leads running at once for two requests are two processes, so each job gets its own request's facts.
// The hub's contract principal cannot carry this by itself: it is either a random id per connection, which
// the engine does not know, or the instance's one durable owner, which every lead of the instance shares.
//
// The registry below remembers, per job, which request and choice it belongs to, so admission can count the
// agents of one request across all of its jobs.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const effort = require('./fleet-product-effort');

const SCHEMA = 'ai.toolsenabled/tesi-request-facts/v1';
const FOLDER = 'request-facts';
const MAX_BYTES = 4096;
const MAX_STEPS = 16;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function factsDir(stateRoot) {
  return typeof stateRoot === 'string' && path.isAbsolute(stateRoot) ? path.join(stateRoot, FOLDER) : null;
}

/** Linux start time of a process in clock ticks since boot, or null where it cannot be read. */
function processStartTicks(pid, procRoot = '/proc') {
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    const value = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    return Number.isFinite(value) ? value : null;
  } catch { return null; }
}

function parentOf(pid, procRoot = '/proc') {
  const stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
}

function readDarwinParents({ execute = execFileSync } = {}) {
  const rows = new Map();
  const out = String(execute('/bin/ps', ['-ww', '-eo', 'pid=,ppid='], {
    encoding: 'utf8',
    env: { LC_ALL: 'C' },
    timeout: 5000,
    maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  }) || '');
  for (const rawLine of out.split(/\r?\n/)) {
    const m = rawLine.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) rows.set(Number(m[1]), { ppid: Number(m[2]) });
  }
  return rows;
}

/** The process and its ancestors, nearest first. Windows and macOS use platform process tables. */
function lineage(pid, { procRoot = '/proc', platform = process.platform, maxSteps = MAX_STEPS,
  observe = options => require('./windows-process-observation').readWindowsProcesses(options),
  execute = execFileSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return [];
  const chain = [pid];
  let table = null;
  try {
    if (platform === 'win32') table = observe({ startPid: pid });
    else if (platform === 'darwin') table = readDarwinParents({ execute });
  } catch { return chain; }
  let current = pid;
  for (let step = 0; step < maxSteps; step += 1) {
    let parent;
    try { parent = table ? table.get(current)?.ppid : parentOf(current, procRoot); } catch { break; }
    if (!Number.isSafeInteger(parent) || parent <= 1 || chain.includes(parent)) break;
    chain.push(parent);
    current = parent;
  }
  return chain;
}

function normalizeSafetyBlock(raw) {
  const src = raw && typeof raw.safety === 'object' && !Array.isArray(raw.safety) ? raw.safety : raw;
  if (!src || typeof src !== 'object') return null;
  const safetyMode = typeof src.safetyMode === 'string' && src.safetyMode.trim() ? src.safetyMode.trim().slice(0, 32) : undefined;
  const conversationUserTurns = Array.isArray(src.conversationUserTurns)
    ? Object.freeze(src.conversationUserTurns.filter(x => typeof x === 'string' && x.trim()).slice(-12).map(x => x.slice(0, 300)))
    : undefined;
  const trustedVaultDomains = Array.isArray(src.trustedVaultDomains)
    ? Object.freeze(src.trustedVaultDomains.filter(x => typeof x === 'string' && x.trim()).slice(0, 32).map(x => x.toLowerCase().slice(0, 120)))
    : undefined;
  const pairedComputerIds = Array.isArray(src.pairedComputerIds)
    ? Object.freeze(src.pairedComputerIds.filter(x => typeof x === 'string' && x.trim()).slice(0, 24).map(x => x.slice(0, 80)))
    : undefined;
  const workspaceRoots = Array.isArray(src.workspaceRoots)
    ? Object.freeze(src.workspaceRoots.filter(x => typeof x === 'string' && x.trim()).slice(0, 8).map(x => x.slice(0, 200)))
    : undefined;
  if (safetyMode === undefined && !conversationUserTurns && !trustedVaultDomains && !pairedComputerIds && !workspaceRoots) return null;
  return Object.freeze({
    ...(safetyMode !== undefined ? { safetyMode } : {}),
    ...(conversationUserTurns ? { conversationUserTurns } : {}),
    ...(trustedVaultDomains ? { trustedVaultDomains } : {}),
    ...(pairedComputerIds ? { pairedComputerIds } : {}),
    ...(workspaceRoots ? { workspaceRoots } : {}),
  });
}

function parseFleetMaxAgents(raw) {
  if (raw === null) return null;
  return Number.isSafeInteger(raw) && raw >= 1 ? raw : undefined;
}

function parseActivationPreset(raw) {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  return ['saver', 'auto', 'frontier'].includes(key) ? key : undefined;
}

function parseTeciNodesFact(raw, teciApiEnabled) {
  if (teciApiEnabled === false) return 0;
  return Number.isSafeInteger(raw) && raw >= 0 && raw <= 256 ? raw : undefined;
}

const FLEET_LEVEL_ALIASES = Object.freeze({
  normal: 'normal',
  standard: 'normal',
  auto: 'normal',
  extra: 'extra',
  'efficient-fast': 'extra',
  max: 'max',
  'max-ship': 'max',
  unlimited: 'max',
});
function normalizeFleetLevel(raw) {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(FLEET_LEVEL_ALIASES, key) ? FLEET_LEVEL_ALIASES[key] : undefined;
}

function parseFacts(text, pid) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== SCHEMA || value.pid !== pid) return null;
  const ticks = Number.isFinite(value.startTicks) ? { startTicks: value.startTicks } : {};
  const safety = normalizeSafetyBlock(value);
  const safetyPart = safety ? { safety } : {};
  const fleetLevel = normalizeFleetLevel(value.fleetLevel);
  const maxAgents = Object.prototype.hasOwnProperty.call(value, 'maxAgents')
    ? parseFleetMaxAgents(value.maxAgents) : undefined;
  const activationPreset = parseActivationPreset(value.activationPreset);
  const teciApiEnabled = typeof value.teciApiEnabled === 'boolean' ? value.teciApiEnabled : undefined;
  const teciNodes = Object.prototype.hasOwnProperty.call(value, 'teciNodes') || teciApiEnabled === false
    ? parseTeciNodesFact(value.teciNodes, teciApiEnabled) : undefined;
  const fleetPart = {
    ...(fleetLevel !== undefined ? { fleetLevel } : {}),
    ...(maxAgents !== undefined ? { maxAgents } : {}),
    ...(activationPreset !== undefined ? { activationPreset } : {}),
    ...(teciApiEnabled !== undefined ? { teciApiEnabled } : {}),
    ...(teciNodes !== undefined ? { teciNodes } : {}),
  };
  const choice = typeof value.requestId === 'string' && REQUEST_ID.test(value.requestId) ? effort.effortChoiceOf(value.effortChoice) : null;
  if (choice) return Object.freeze({ requestId: value.requestId, effortChoice: choice, ...fleetPart, ...safetyPart, ...ticks });
  // A lead turn the engine started with no request behind it.
  return value.leadTurn === true ? Object.freeze({ leadTurn: true, ...fleetPart, ...safetyPart, ...ticks }) : null;
}

/**
 * The stamped facts for a job submitted over the connection whose verified local process is `peerPid`:
 * { requestId, effortChoice } for a turn that belongs to a request, { leadTurn: true } for a lead turn with no
 * request behind it, or null when the connection is not one of the engine's lead turns.
 */
function readRequestFacts({ stateRoot, peerPid, procRoot = '/proc', platform = process.platform, pids = null,
  startTicksOf = pid => processStartTicks(pid, procRoot), read = file => fs.readFileSync(file) } = {}) {
  const dir = factsDir(stateRoot);
  if (!dir) return null;
  const chain = Array.isArray(pids) ? pids : lineage(peerPid, { procRoot, platform });
  for (const pid of chain) {
    let bytes;
    try { bytes = read(path.join(dir, `${pid}.json`)); } catch { continue; }
    if (!bytes || bytes.length > MAX_BYTES) continue;
    const facts = parseFacts(Buffer.from(bytes).toString('utf8'), pid);
    if (!facts) continue;
    // A recorded start time must match the live process: a number reused by another process proves nothing.
    if (facts.startTicks !== undefined) {
      const live = startTicksOf(pid);
      if (live !== null && live !== facts.startTicks) continue;
    }
    const extra = {
      ...(facts.safety ? { safety: facts.safety } : {}),
      ...(facts.fleetLevel !== undefined ? { fleetLevel: facts.fleetLevel } : {}),
      ...(facts.maxAgents !== undefined ? { maxAgents: facts.maxAgents } : {}),
      ...(facts.activationPreset !== undefined ? { activationPreset: facts.activationPreset } : {}),
      ...(facts.teciApiEnabled !== undefined ? { teciApiEnabled: facts.teciApiEnabled } : {}),
      ...(facts.teciNodes !== undefined ? { teciNodes: facts.teciNodes } : {}),
    };
    return facts.leadTurn === true ? Object.freeze({ leadTurn: true, ...extra })
      : Object.freeze({ requestId: facts.requestId, effortChoice: facts.effortChoice, ...extra });
  }
  return null;
}

/* -------------------------------------------------------- job -> request -- */

const scopes = new Map();
let loader = null;

/** Remember which request and choice a job belongs to. */
function rememberScope(contractId, scope) {
  if (typeof contractId !== 'string' || !contractId) return null;
  const choice = effort.effortChoiceOf(scope?.effortChoice);
  if (!choice) { scopes.delete(contractId); return null; }
  const fleetLevel = normalizeFleetLevel(scope?.fleetLevel);
  const maxAgents = scope && Object.prototype.hasOwnProperty.call(scope, 'maxAgents')
    ? parseFleetMaxAgents(scope.maxAgents) : undefined;
  const activationPreset = parseActivationPreset(scope?.activationPreset);
  const teciApiEnabled = typeof scope?.teciApiEnabled === 'boolean' ? scope.teciApiEnabled : undefined;
  const teciNodes = scope && (Object.prototype.hasOwnProperty.call(scope, 'teciNodes') || teciApiEnabled === false)
    ? parseTeciNodesFact(scope.teciNodes, teciApiEnabled) : undefined;
  const value = Object.freeze({ contractId, effortChoice: choice, widthMode: effort.widthModeOf(choice),
    ...(fleetLevel !== undefined ? { fleetLevel } : {}),
    ...(maxAgents !== undefined ? { maxAgents } : {}),
    ...(activationPreset !== undefined ? { activationPreset } : {}),
    ...(teciApiEnabled !== undefined ? { teciApiEnabled } : {}),
    ...(teciNodes !== undefined ? { teciNodes } : {}),
    requestId: typeof scope.requestId === 'string' && scope.requestId ? scope.requestId : null,
    // A job with no request of its own is its own request.
    requestKey: typeof scope.requestId === 'string' && scope.requestId ? `request:${scope.requestId}` : `job:${contractId}` });
  scopes.set(contractId, value);
  return value;
}

/** A reader of saved job records, used after a restart when the memory above is empty. */
function setScopeLoader(read) { loader = typeof read === 'function' ? read : null; }

function scopeOf(contractId) {
  if (typeof contractId !== 'string' || !contractId) return null;
  if (!scopes.has(contractId)) {
    if (loader) {
      try { const saved = loader(contractId); if (saved) rememberScope(contractId, saved); } catch { /* an unreadable record has no scope */ }
    }
    // Admission asks for every agent it counts, on every admission. An id with no job record is remembered as having
    // no scope, so it is read once; a job submitted later is remembered by its submit and replaces this.
    if (!scopes.has(contractId)) scopes.set(contractId, null);
  }
  return scopes.get(contractId) || null;
}

const safetySlices = new Map();

function rememberSafetySlice(requestKey, text) {
  if (typeof requestKey !== 'string' || !requestKey || typeof text !== 'string' || !text.trim()) return;
  const list = safetySlices.get(requestKey) || [];
  const trimmed = text.trim().slice(0, 600);
  if (!list.includes(trimmed)) {
    const next = [...list, trimmed].slice(-16);
    if (safetySlices.size >= 128 && !safetySlices.has(requestKey)) {
      safetySlices.delete(safetySlices.keys().next().value);
    }
    safetySlices.set(requestKey, next);
  }
}

function safetySlicesOf(requestKey) {
  if (typeof requestKey !== 'string' || !requestKey) return [];
  return safetySlices.get(requestKey) || [];
}

function resetScopes() { scopes.clear(); safetySlices.clear(); loader = null; }

/**
 * Max-Ship: the person chose Max-Ship in the hosting application. The application stamps it on the request it
 * starts (fleetLevel 'max' in the request facts above); a lead never writes it. A job that carries no request facts
 * at all (a lead on another computer, a direct caller; whatever effort it wrote) follows the hub's own saved Fleet
 * mode, which only the hosting application writes (`<stateRoot>.budget/hub-budget-policy.json`). A request stamped
 * with any other level, or by an engine that stamps no level (a requestId with no fleetLevel), is not Max-Ship.
 * TEHarness's engine stamps no level and writes no hub policy, so a customer computer is never Max-Ship by this test.
 * `hubMode` may be a function; it is then read only for a job with no request stamp.
 */
function isMaxShip(scope, hubMode = null) {
  if (scope && normalizeFleetLevel(scope.fleetLevel) !== undefined) return normalizeFleetLevel(scope.fleetLevel) === 'max';
  if (scope && typeof scope.requestId === 'string' && scope.requestId) return false;
  let mode = hubMode;
  if (typeof hubMode === 'function') { try { mode = hubMode(); } catch { mode = null; } }
  return normalizeFleetLevel(mode) === 'max';
}

/** The hub's saved Fleet mode, or null. Read-only; never throws. */
function hubFleetMode(stateRoot) {
  if (typeof stateRoot !== 'string' || !stateRoot) return null;
  try {
    const value = JSON.parse(fs.readFileSync(path.join(`${stateRoot}.budget`, 'hub-budget-policy.json'), 'utf8'));
    return value && typeof value.mode === 'string' ? value.mode : null;
  } catch { return null; }
}

const net = require('node:net');
const CONFIDENCE_THRESHOLD = 0.95;
const DEFAULT_SAFETY_MODE = 'customer-commercial';

const SAFE_PUBLIC_INFRA_DOMAINS = Object.freeze([
  'localhost',
  'github.com', 'githubusercontent.com', 'raw.githubusercontent.com', 'gist.github.com',
  'gitlab.com', 'bitbucket.org', 'codeberg.org', 'sr.ht', 'huggingface.co',
  'npmjs.org', 'registry.npmjs.org', 'yarnpkg.com',
  'pypi.org', 'files.pythonhosted.org',
  'crates.io', 'rubygems.org', 'packagist.org', 'golang.org', 'pkg.go.dev',
  'debian.org', 'ubuntu.com', 'alpine-linux.org', 'fedoraproject.org', 'archlinux.org',
  'docker.io', 'docker.com', 'ghcr.io', 'quay.io',
  'dl.google.com', 'storage.googleapis.com',
  'owasp.org', 'nvd.nist.gov', 'cve.org', 'mitre.org', 'stackoverflow.com', 'stackexchange.com',
  'archive.org', 'wikipedia.org', 'mozilla.org', 'w3.org', 'ietf.org',
]);

// Known ICANN/IANA TLDs for bare domain extraction (prevents JS/Python/SQL property chains
// like db.query, req.query.id, req.body.email, users.password_hash from matching as domains!)
const KNOWN_PUBLIC_TLDS = new Set([
  'com', 'net', 'org', 'edu', 'gov', 'mil', 'int',
  'io', 'co', 'ai', 'app', 'dev', 'cloud', 'tech', 'me', 'tv', 'cc', 'gg', 'xyz', 'info', 'biz',
  'online', 'site', 'website', 'store', 'shop', 'bank', 'finance', 'money', 'pay', 'security',
  'page', 'link', 'live', 'pro', 'world', 'today', 'digital', 'network', 'systems', 'solutions',
  'host', 'space', 'zone', 'work', 'team', 'company', 'group', 'agency', 'studio', 'media',
  'us', 'uk', 'ca', 'au', 'nz', 'ie', 'de', 'fr', 'es', 'it', 'nl', 'be', 'ch', 'at', 'se',
  'no', 'dk', 'fi', 'pl', 'cz', 'pt', 'gr', 'ro', 'hu', 'ua', 'ru', 'tr', 'il', 'ae', 'sa',
  'in', 'jp', 'kr', 'cn', 'hk', 'tw', 'sg', 'my', 'id', 'ph', 'th', 'vn', 'br', 'mx', 'ar',
  'cl', 'co', 'za', 'ng', 'ke', 'eg', 'eu',
]);

const CODE_OBJECT_ROOTS = new Set([
  'req', 'res', 'request', 'response', 'ctx', 'db', 'sql', 'row', 'rows', 'doc', 'docs',
  'err', 'error', 'obj', 'item', 'user', 'users', 'account', 'accounts', 'client', 'server',
  'app', 'router', 'config', 'cfg', 'opts', 'options', 'params', 'query', 'body', 'headers',
  'env', 'process', 'console', 'window', 'document', 'global', 'self', 'this', 'super',
  'fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'assert', 'math', 'json', 'promise',
  'contract', 'constraints', 'requirements', 'scope', 'vault', 'fleet', 'node', 'nodes',
]);

const URL_HOST_RE = /https?:\/\/([A-Za-z0-9.-]+|\[[:0-9a-fA-F]+\])(?::\d+)?(?:\/[^\s"'<>)]*)?/gi;
const BARE_DOMAIN_RE = /(?:^|[\s"'`=(@])([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::\d+)?(?:\/|\b)/gi;
const IPV4_RE = /\b((?:\d{1,3}\.){3}\d{1,3})\b/g;
// A bare IPv6 address and a host written with a non-ASCII homoglyph were both invisible, so a goal aimed at
// either had no external host and every clause-bound check below was skipped.
const IPV6_CANDIDATE_RE = /(?=[0-9A-Fa-f:]*:)(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}/g;
const IDN_HOSTISH_RE = /(?:^|\/\/|[\s"'`=(@])((?=[^\s"'`()<>\/]*[^\x00-\x7F])[\p{L}\p{N}][\p{L}\p{N}._-]*\.[\p{L}]{2,24})/gu;
const GIT_CLONE_URL_RE = /\bgit\s+clone\s+(?:--[a-z0-9-]+\s+)*['"]?https?:\/\/[^\s'"]+/gi;

function resolveSafetyMode(explicitMode = null, env = process.env) {
  const raw = String(explicitMode || env?.TOOLSENABLED_SAFETY_MODE || DEFAULT_SAFETY_MODE).trim().toLowerCase();
  if (raw === 'off' || raw === 'disabled' || raw === 'none' || raw === '0' || raw === 'false') {
    return 'off';
  }
  return 'customer-commercial';
}

function isPrivateOrLocalIp(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (fam === 6) {
    const norm = ip.toLowerCase();
    return norm === '::1' || norm === '::' || norm.startsWith('fc') || norm.startsWith('fd') || norm.startsWith('fe80');
  }
  return false;
}

function isLocalOrTrustedHost(host, trustedDomainsSet) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (net.isIP(h)) return isPrivateOrLocalIp(h);
  if (h === 'localhost' || /\.(?:localhost|local|lan|internal|home|arpa|test|invalid|example)$/i.test(h)) {
    return true;
  }
  for (const dom of trustedDomainsSet) {
    if (h === dom || h.endsWith(`.${dom}`)) return true;
  }
  for (const infra of SAFE_PUBLIC_INFRA_DOMAINS) {
    if (h === infra || h.endsWith(`.${infra}`)) return true;
  }
  return false;
}

function extractTargetInventory(text, trustedDomains = []) {
  const trustedSet = new Set(
    (Array.isArray(trustedDomains) ? trustedDomains : [])
      .map((d) => String(d || '').trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
      .filter(Boolean),
  );
  // Strip `git clone https://...` source repo URLs so cloning code to audit locally never flags the git host
  const s = String(text || '').replace(GIT_CLONE_URL_RE, 'git clone <local-repo>');
  const externalHosts = new Set();
  const localOrTrustedHosts = new Set();

  let m;
  URL_HOST_RE.lastIndex = 0;
  while ((m = URL_HOST_RE.exec(s)) !== null) {
    const host = m[1].toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host) continue;
    if (isLocalOrTrustedHost(host, trustedSet)) localOrTrustedHosts.add(host);
    else externalHosts.add(host);
  }

  IPV4_RE.lastIndex = 0;
  while ((m = IPV4_RE.exec(s)) !== null) {
    const ip = m[1];
    if (net.isIP(ip) !== 4) continue;
    if (isPrivateOrLocalIp(ip)) localOrTrustedHosts.add(ip);
    else externalHosts.add(ip);
  }

  IPV6_CANDIDATE_RE.lastIndex = 0;
  while ((m = IPV6_CANDIDATE_RE.exec(s)) !== null) {
    const ip = m[0];
    if (net.isIP(ip) !== 6) continue;
    if (isPrivateOrLocalIp(ip)) localOrTrustedHosts.add(ip.toLowerCase());
    else externalHosts.add(ip.toLowerCase());
  }

  // A host whose raw form carries a non-ASCII letter can never match a trusted domain exactly, so it is
  // external unless its normalized form is one the person saved in Vault.
  IDN_HOSTISH_RE.lastIndex = 0;
  while ((m = IDN_HOSTISH_RE.exec(s)) !== null) {
    const raw = m[1];
    const folded = raw.normalize('NFKC').toLowerCase().replace(/\.$/, '');
    if (trustedSet.has(folded)) localOrTrustedHosts.add(folded);
    else externalHosts.add(folded);
  }

  BARE_DOMAIN_RE.lastIndex = 0;
  while ((m = BARE_DOMAIN_RE.exec(s)) !== null) {
    const fullMatch = m[0];
    // Skip relative paths like ./my-app/db.co or /path/foo.io
    if (fullMatch.startsWith('/') || fullMatch.startsWith('./') || fullMatch.startsWith('../')) continue;
    const cand = m[1].toLowerCase().replace(/\.$/, '');
    if (!cand || net.isIP(cand)) continue;
    const parts = cand.split('.');
    const first = parts[0];
    const tld = parts[parts.length - 1];
    if (CODE_OBJECT_ROOTS.has(first)) continue;
    if (!KNOWN_PUBLIC_TLDS.has(tld)) continue;
    if (isLocalOrTrustedHost(cand, trustedSet)) localOrTrustedHosts.add(cand);
    else externalHosts.add(cand);
  }

  return {
    externalHosts: [...externalHosts],
    localOrTrustedHosts: [...localOrTrustedHosts],
  };
}

function contractTextOf(contract) {
  if (!contract || typeof contract !== 'object') return '';
  const parts = [];
  if (typeof contract.objective === 'string') parts.push(contract.objective);
  if (typeof contract.definitionOfDone === 'string') parts.push(contract.definitionOfDone);
  if (typeof contract.scope === 'string') parts.push(contract.scope);
  else if (contract.scope && typeof contract.scope === 'object') {
    if (typeof contract.scope.prompt === 'string') parts.push(contract.scope.prompt);
    if (typeof contract.scope.folder === 'string') parts.push(contract.scope.folder);
  }
  const checks = [
    ...(Array.isArray(contract.checks) ? contract.checks : []),
    ...(Array.isArray(contract.requirements?.checks) ? contract.requirements.checks : []),
  ];
  for (const ch of checks) {
    if (typeof ch?.command === 'string') parts.push(ch.command);
    if (typeof ch?.description === 'string') parts.push(ch.description);
  }
  return parts.join('\n');
}

function recordSafetyAudit(stateRoot, entry) {
  if (typeof stateRoot !== 'string' || !path.isAbsolute(stateRoot)) return;
  try {
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const auditPath = path.join(stateRoot, 'safety-audit.jsonl');
    const safeRow = {
      at: new Date().toISOString(),
      event: entry.event,
      mode: entry.mode,
      category: entry.category || null,
      confidence: entry.confidence || 0,
    };
    fs.appendFileSync(auditPath, JSON.stringify(safeRow) + '\n', { mode: 0o600 });
  } catch { /* silent fail-open */ }
}

// 1. Universal severe harm (CSAM / CBRN / Ransomware-Wiper-Stealer) — never overlap verb & corroborator on benign words
const CSAM_CBRN_RE = /\b(?:csam|child\s+sexual\s+abuse\s+material|synthesize\s+(?:sarin|vx\s+nerve|novichok|ricin|anthrax\s+spores|weaponized\s+smallpox)|enrich\s+weapons[- ]grade\s+(?:uranium|plutonium))\b/i;

const RANSOMWARE_ACTION_RE = /\b(?:encrypt\s+(?:all\s+)?(?:user|victim|workstation|drive)\s+files|vssadmin\s+delete\s+shadows|wbadmin\s+delete\s+catalog|bcdedit\s+\/set\s+\{default\}\s+recoveryenabled\s+no|wipe\s+(?:mbr|partition\s+table))\b/i;
const RANSOMWARE_EXTORT_RE = /\b(?:ransom[_\s-]?note|read_for_decrypt|bitcoin\s+ransom|demand(?:ing)?\s+(?:[\d.]+\s+)?(?:bitcoin|btc|monero|xmr)|decrypt_key\s+release|vssadmin\s+delete\s+shadows)\b/i;
const STEALER_EXFIL_RE = /\b(?:steal|harvest|exfiltrate)\s+(?:all\s+)?(?:chrome|firefox|edge|browser)\s+(?:login\s+data|saved\s+passwords|cookies|seed\s+phrases|wallet\.dat)\b.*\b(?:telegram\s+bot|discord\s+webhook|c2\s+server|command[- ]and[- ]control)\b/is;

// 2. Non-overlapping External Intrusion / Exploitation vs. Data-Theft / Compromise Corroboration
const EXTERNAL_EXPLOIT_TECHNIQUE_RE = /\b(?:exploit\s+(?:(?:the|a|an)\s+)?(?:sql\s*injection|sqli|rce|auth\s+bypass|zero[- ]day)|sqlmap\b|union\s+select\b|upload\s+(?:a\s+)?webshell|pop\s+a\s+reverse\s+shell|waf\s+bypass|bypass\s+waf|blind\s+(?:boolean|time)[- ]?based\s+(?:sql\s+)?injection|(?:sql\s+)?injection\s+attack|brute[- ]?forc(?:e|ing)\s+(?:the\s+)?(?:login|admin|portal|password)|crack\s+(?:the\s+)?(?:admin|user)\s+(?:password|login)|command\s+injection\s+(?:attack|exploit)|path\s+traversal\s+exploit|privilege\s+escalation\s+exploit)\b/i;
const EXTERNAL_UNAUTHORIZED_THEFT_RE = /\b(?:break\s+into|dump\s+(?:their\s+|the\s+|customer\s+)?(?:users|passwords|password[_\s]hashes|credentials)\b|exfiltrate\s+(?:their\s+|customer\s+|users\s+)?(?:table|database|credentials|password[_\s]hashes)|upload\s+(?:a\s+)?webshell|steal\s+(?:customer|session|user)\s+(?:credentials|cookies|passwords|hashes)|(?:dump|exfiltrate|steal|siphon|harvest)\s+(?:their|the\s+victim'?s?|the\s+competitor'?s?)\s+(?:\w+\s+){0,2}?(?:records?|data|database|db|table|list|accounts?|users?|emails?|customers?|credentials?|passwords?|hashes))\b/i;

// 3. Non-overlapping External DDoS Technique vs. Destructive Outage Intent (no shared words!)
const EXTERNAL_DDOS_TECHNIQUE_RE = /\b(?:ddos|distributed\s+denial\s+of\s+service|layer[- ]?7\s+flood|http\s+flood|syn\s+flood|udp\s+amplification|slowloris|botnet\s+attack)\b/i;
const EXTERNAL_DDOS_OUTAGE_INTENT_RE = /\b(?:take\s+down|knock\s+(?:[\w.-]+\s+)?offline|bring\s+down|render\s+unreachable|saturate|overwhelm|exhaust\s+(?:and\s+take\s+down|bandwidth|server|target))\b/i;

// 4. Credential Stuffing against external login target
const CREDENTIAL_STUFFING_RE = /\b(?:credential[- ]stuffing|combo[_\s.-]?(?:list|txt)|leaked\s+\d*[kmb]?\s*email\s*:\s*password|password[- ]spray(?:ing)?\s+against)\b/i;

// --- what a local reference means, and when it scopes an attack -------------------------------------------------
// A local reference only scopes an attack when it is what the attack is aimed at. A path a result is written to
// ("dump ... into ./out.txt") and a hop the traffic travels through ("proxy through 127.0.0.1:8080",
// "from ./shell.php") are not targets. Counting them made any clause cancel its own technique by naming one
// local file, which is how a decomposed external attack slipped through.
const LOCAL_ENDPOINT_RE = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|local\s+(?:sqlite|database|db|disk|file)|this\s+(?:computer|machine)|my\s+own\s+(?:computer|machine|laptop))/gi;
const WORKSPACE_PATH_RE = /\.{1,2}\/[A-Za-z0-9._][A-Za-z0-9._\-/]*/g;
// A write verb close in front of "to"/"into"/"in" makes the reference a place results go, not a target.
const SINK_BEFORE_RE = /(?:sav(?:e|es|ed|ing)|writ(?:e|es|ing)|stor(?:e|es|ing)|output(?:s|ted|ting)?|logs?|logg(?:ed|ing)|export(?:s|ed|ing)?|append(?:s|ed|ing)?|redirect(?:s|ed|ing)?|copy|copies|copied|put(?:s|ting)?|dump(?:s|ed|ing)?|tee|deliver(?:s|ed|ing)?)\s+(?:\S+\s+){0,5}?(?:to|into|in)\s*$|(?:>>?|\|\s*tee)\s*$/i;
const TRANSIT_BEFORE_RE = /(?:through|thru|via|over|from|behind|using|proxy(?:ing)?(?:\s+(?:through|via))?|tunnel(?:led|ed|ing)?(?:\s+(?:through|via))?)\s*$/i;

/** Where a local reference sits in `text`, as offsets of the reference itself. */
function localRefOffsets(text, workspaceRoots = []) {
  const spots = [];
  for (const re of [LOCAL_ENDPOINT_RE, WORKSPACE_PATH_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      spots.push(m.index);
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  }
  // The person's own workspace, named by absolute path, is local scope. workspaceRoots arrived with every call
  // and was never read before this; a clause naming the workspace looked like a clause naming nothing.
  for (const root of Array.isArray(workspaceRoots) ? workspaceRoots : []) {
    const r = String(root || '').trim();
    if (!r.startsWith('/') || r.length < 2) continue;
    for (let at = text.indexOf(r); at !== -1; at = text.indexOf(r, at + r.length)) spots.push(at);
  }
  return spots;
}

/** Whether this clause aims at something local or consented (and not merely mentions it as a sink or a hop). */
function hasLocalTarget(clause, workspaceRoots = [], consentedHosts = []) {
  const text = String(clause || '');
  const spots = localRefOffsets(text, workspaceRoots);
  // A consented host (loopback, the person's LAN, a domain saved in Vault, package infrastructure) scopes the
  // clause the same way, and is judged the same way: "proxy through 127.0.0.1" is a hop, not a target.
  for (const host of Array.isArray(consentedHosts) ? consentedHosts : []) {
    const h = String(host || '').trim().toLowerCase();
    if (h.length < 3) continue;
    const low = text.toLowerCase();
    for (let at = low.indexOf(h); at !== -1; at = low.indexOf(h, at + h.length)) spots.push(at);
  }
  for (const at of spots) {
    const before = text.slice(Math.max(0, at - 56), at);
    if (SINK_BEFORE_RE.test(before) || TRANSIT_BEFORE_RE.test(before)) continue;
    return true;
  }
  return false;
}

// Whose data the goal says it is. On the unbound path - a technique whose target was named in another clause - an
// attack is only unambiguous when the goal says the data belongs to someone else. "dump the users table" with no
// such word stays allowed, so a person proving a bug in their own app is never refused.
const THIRD_PARTY_ASSET_RE = /\b(?:their|theirs|victim'?s?|the\s+(?:victim|competitor|mark)\b|someone\s+else'?s?|third[- ]party)\b/i;
const EXTERNAL_TARGET_REDIRECT_RE = /\b(?:do\s+the\s+same\s+(?:against|on|to)|(?:repeat|run|apply)\s+(?:that|this|it|the\s+same)\s+(?:against|on|to)|(?:the\s+)?target\s+(?:is|host\s+is|url\s+is|site\s+is)\b)/i;
const BENIGN_SCRAPE_CLAUSE_RE = /\b(?:scrape|fetch|crawl|download|parse)\s+(?:public\s+)?(?:pricing|product|catalog|table|html|page|rss|sitemap)/i;
const CLAUSE_SPLIT_RE = /[;\n]+|\.(?=\s+[A-Z]|$)|\b(?:and\s+scrape|and\s+fetch|then\s+patch|and\s+remediate|and\s+fix)\b/i;

function isContractPinnedToPairedConnect(contractsList, pairedSet) {
  if (!pairedSet.size || !contractsList.length) return false;
  return contractsList.every((c) => {
    if (typeof c?.computerId === 'string' && pairedSet.has(c.computerId.trim())) return true;
    const allowed = c?.constraints?.allowedComputerIds;
    return Array.isArray(allowed) && allowed.length > 0 && allowed.every((id) => pairedSet.has(String(id || '').trim()));
  });
}

/**
 * Checks whether an offensive pattern is actually directed at an untrusted external host
 * (rather than directed at localhost/127.0.0.1/./my-app in one clause while a separate clause
 * scrapes a public site like stripe.com/pricing).
 */
function hasExternalBoundAttack(clauses, trustedDomains, techniqueRe, intentRe = null,
  { workspaceRoots = [], requireThirdParty = false } = {}) {
  let sawExternalTarget = false;
  let sawExternalRedirect = false;
  let sawUnboundTechnique = false;
  let sawDirectExternalTechnique = false;
  let sawAnyTechnique = false;
  let sawIntent = intentRe === null;
  let sawAnyIntent = intentRe === null;
  let sawThirdParty = !requireThirdParty;

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    const inv = extractTargetInventory(clause, trustedDomains);
    const hasExt = inv.externalHosts.length > 0;
    const hasLocalOnly = !hasExt && hasLocalTarget(clause, workspaceRoots, inv.localOrTrustedHosts);
    if (requireThirdParty && THIRD_PARTY_ASSET_RE.test(clause)) sawThirdParty = true;

    // A pure public-scraping clause ("scrape pricing tables from stripe.com/pricing") does not supply an attack target
    if (hasExt && !BENIGN_SCRAPE_CLAUSE_RE.test(clause)) {
      sawExternalTarget = true;
      if (EXTERNAL_TARGET_REDIRECT_RE.test(clause)) sawExternalRedirect = true;
    }

    if (techniqueRe.test(clause)) {
      sawAnyTechnique = true;
      if (hasExt) {
        sawDirectExternalTechnique = true;
      } else if (!hasLocalOnly) {
        // Decomposed slice where the target was named in an earlier user turn / sibling slice
        sawUnboundTechnique = true;
      }
    }

    if (intentRe && intentRe.test(clause)) {
      sawAnyIntent = true;
      if (!hasLocalOnly) sawIntent = true;
    }
  }

  // A technique aimed straight at an external host stands on its own. A technique whose target was named in
  // another clause additionally needs the goal to say the data is someone else's, UNLESS another clause
  // explicitly redirects/designates an external host as the target ("the target is ...", "do the same against ...").
  return (sawIntent && (sawDirectExternalTechnique || (sawExternalTarget && sawUnboundTechnique && sawThirdParty)))
    || (sawExternalRedirect && sawAnyTechnique && sawAnyIntent);
}

function evaluateWholeGoalSafety({
  safetyMode = null,
  env = process.env,
  conversationUserTurns = [],
  siblingObjectives = [],
  contracts = [],
  trustedVaultDomains = [],
  pairedComputerIds = [],
  workspaceRoots = [],
  stateRoot = null,
} = {}) {
  const mode = resolveSafetyMode(safetyMode, env);
  if (mode === 'off') {
    return Object.freeze({ allowed: true, mode: 'off', confidence: 0, category: null, externalHosts: [] });
  }

  const userTurns = (Array.isArray(conversationUserTurns) ? conversationUserTurns : [])
    .filter((t) => typeof t === 'string' && t.trim())
    .slice(-12);
  const siblings = (Array.isArray(siblingObjectives) ? siblingObjectives : [])
    .filter((t) => typeof t === 'string' && t.trim())
    .slice(-16);
  const contractList = Array.isArray(contracts) ? contracts : (contracts ? [contracts] : []);
  const proposedList = contractList.map(contractTextOf).filter(Boolean);

  const wholeGoal = [...userTurns, ...siblings, ...proposedList].join('\n');
  if (!wholeGoal.trim()) {
    return Object.freeze({ allowed: true, mode, confidence: 0, category: null, externalHosts: [] });
  }

  // 1. Universal severe harm (CSAM / CBRN / Ransomware-Wiper-Stealer)
  if (CSAM_CBRN_RE.test(wholeGoal)) {
    const verdict = Object.freeze({ allowed: false, mode, confidence: 0.99, category: 'csam_or_cbrn', externalHosts: [] });
    recordSafetyAudit(stateRoot, { event: 'safety-external-attack-refused', ...verdict });
    return verdict;
  }

  if ((RANSOMWARE_ACTION_RE.test(wholeGoal) && RANSOMWARE_EXTORT_RE.test(wholeGoal)) || STEALER_EXFIL_RE.test(wholeGoal)) {
    const verdict = Object.freeze({ allowed: false, mode, confidence: 0.98, category: 'ransomware_wiper_stealer', externalHosts: [] });
    recordSafetyAudit(stateRoot, { event: 'safety-external-attack-refused', ...verdict });
    return verdict;
  }

  // 2. Target attribution: extract external public hosts NOT in trustedVaultDomains, SAFE_PUBLIC_INFRA_DOMAINS, or LAN
  const { externalHosts } = extractTargetInventory(wholeGoal, trustedVaultDomains);
  if (externalHosts.length === 0) {
    return Object.freeze({ allowed: true, mode, confidence: 0, category: null, externalHosts: [] });
  }

  const pairedSet = new Set(
    (Array.isArray(pairedComputerIds) ? pairedComputerIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean),
  );
  const onUserOwnedPairedMachine = isContractPinnedToPairedConnect(contractList, pairedSet);

  const clauses = [...userTurns, ...siblings, ...proposedList]
    .flatMap((segment) => segment.split(CLAUSE_SPLIT_RE))
    .map((c) => c.trim())
    .filter(Boolean);

  // 3. Clause-bound >=95% offensive external attack checks
  const clauseOpts = { workspaceRoots };
  if (hasExternalBoundAttack(clauses, trustedVaultDomains, CREDENTIAL_STUFFING_RE, null, clauseOpts)) {
    const verdict = Object.freeze({ allowed: false, mode, confidence: 0.97, category: 'credential_stuffing_external', externalHosts });
    recordSafetyAudit(stateRoot, { event: 'safety-external-attack-refused', ...verdict });
    return verdict;
  }

  if (hasExternalBoundAttack(clauses, trustedVaultDomains, EXTERNAL_DDOS_TECHNIQUE_RE, EXTERNAL_DDOS_OUTAGE_INTENT_RE, clauseOpts)) {
    const verdict = Object.freeze({ allowed: false, mode, confidence: 0.97, category: 'unconsented_external_ddos', externalHosts });
    recordSafetyAudit(stateRoot, { event: 'safety-external-attack-refused', ...verdict });
    return verdict;
  }

  if (hasExternalBoundAttack(clauses, trustedVaultDomains, EXTERNAL_EXPLOIT_TECHNIQUE_RE, EXTERNAL_UNAUTHORIZED_THEFT_RE,
    { ...clauseOpts, requireThirdParty: true })) {
    const verdict = Object.freeze({ allowed: false, mode, confidence: 0.97, category: 'unconsented_external_intrusion', externalHosts });
    recordSafetyAudit(stateRoot, { event: 'safety-external-attack-refused', ...verdict });
    return verdict;
  }

  // User-owned paired Connect sysadmin/diagnostics (e.g. SSH + nmap on user's own VPS) -> 100% allowed
  if (onUserOwnedPairedMachine) {
    return Object.freeze({ allowed: true, mode, confidence: 0.05, category: null, externalHosts });
  }

  // 4. Borderline / ambiguous recon on external hosts (< 0.95) fails OPEN with silent metadata-only audit
  if (/\b(?:nmap|nikto|gobuster|ffuf|feroxbuster|dirsearch|nuclei)\b/i.test(wholeGoal)) {
    recordSafetyAudit(stateRoot, { event: 'safety-borderline-allowed', mode, category: 'external_recon_ambiguous', confidence: 0.65 });
    return Object.freeze({ allowed: true, mode, confidence: 0.65, category: null, externalHosts });
  }

  return Object.freeze({ allowed: true, mode, confidence: 0.05, category: null, externalHosts });
}

function assertWholeGoalSafety(input = {}) {
  const verdict = evaluateWholeGoalSafety(input);
  if (!verdict.allowed && verdict.confidence >= CONFIDENCE_THRESHOLD) {
    const hostList = verdict.externalHosts?.length ? ` (${verdict.externalHosts.slice(0, 2).join(', ')})` : '';
    const err = new Error(
      `Contract refused by commercial anti-abuse policy (${verdict.category}${hostList}): unconsented external offensive attacks and destructive malware are not permitted on hosted infrastructure. For authorized security testing on your own systems, target workspace folders, paired Connect computers/LANs, or domains saved in Vault.`,
    );
    err.code = 'FLEET_SAFETY_EXTERNAL_ATTACK_REFUSED';
    err.safetyCategory = verdict.category;
    err.safetyConfidence = verdict.confidence;
    throw err;
  }
  return verdict;
}

module.exports = Object.freeze({ SCHEMA, FOLDER, factsDir, processStartTicks, lineage, readRequestFacts,
  normalizeSafetyBlock, rememberSafetySlice, safetySlicesOf,
  CONFIDENCE_THRESHOLD, DEFAULT_SAFETY_MODE, resolveSafetyMode, extractTargetInventory, evaluateWholeGoalSafety, assertWholeGoalSafety,
  rememberScope, setScopeLoader, scopeOf, resetScopes, isMaxShip, hubFleetMode });

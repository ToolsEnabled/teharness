'use strict';

// The hosting app opts its Fleet hub into one shared budget by writing a policy
// here. Local launches hold process-bound slots. Routed jobs hold durable slots
// until their destination supplies a terminal receipt.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { acquireLock, processStartIdentity } = require('./process-claim-lock');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

const LOCK_RETRY_WINDOW_MS = 3000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  if (ms > 0) Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
}

function createHubBudget(root) {
  const policyFile = path.join(root, 'hub-budget-policy.json');
  const claimsFile = path.join(root, 'hub-budget-claims.json');
  const teciClaimsFile = path.join(root, 'teci-budget-claims.json');
  const lockFile = path.join(root, 'hub-budget.lock');
  const policy = () => readJson(policyFile, null);
  function transaction(fn) {
    const deadline = Date.now() + LOCK_RETRY_WINDOW_MS;
    let attempt = 0;
    let lock = null;
    for (;;) {
      try {
        lock = acquireLock(lockFile);
        break;
      } catch (error) {
        if (error && error.code === 'AGENT_DIGEST_ALREADY_RUNNING' && Date.now() < deadline) {
          attempt += 1;
          sleepMs(Math.min(25, 5 * attempt));
          continue;
        }
        throw error;
      }
    }
    try { return fn(); }
    finally { lock.release(); }
  }
  const MAX_CLAIM_SLOTS = 10000;
  function sanitizeCount(raw, fallback = 1) {
    if (!Number.isSafeInteger(raw) || raw < 0) return fallback;
    if (raw === 0) return 0;
    return raw > MAX_CLAIM_SLOTS ? fallback : raw;
  }
  function readClaimsFrom(file) {
    const identities = new Map();
    return readJson(file, []).filter(claim => {
      if (!claim || typeof claim.key !== 'string') return false;
      if (!claim.pid) return true;
      if (!identities.has(claim.pid)) {
        let started;
        try { started = processStartIdentity(claim.pid); }
        catch { return true; } // An unreadable process might still own the slot.
        identities.set(claim.pid, started);
      }
      return identities.get(claim.pid) === claim.started;
    }).map(claim => {
      const normalized = sanitizeCount(claim.count, 1);
      return normalized === claim.count ? claim : { ...claim, count: normalized };
    });
  }
  const readClaims = () => readClaimsFrom(claimsFile);
  const readTeciClaims = () => readClaimsFrom(teciClaimsFile);
  function resolveTeciPolicy(settings) {
    if (!settings || typeof settings !== 'object') {
      return { savedNodes: 8, effectiveNodes: 0, apiActive: false };
    }
    const saved = Number.isSafeInteger(settings.teciNodesSaved) && settings.teciNodesSaved >= 1 && settings.teciNodesSaved <= 256
      ? settings.teciNodesSaved
      : (Number.isSafeInteger(settings.teciNodes) && settings.teciNodes >= 1 && settings.teciNodes <= 256 ? settings.teciNodes : 8);
    const apiActive = settings.teciApiActive === true
      || (settings.teciApiActive !== false && Number.isSafeInteger(settings.teciNodes) && settings.teciNodes > 0);
    const effective = apiActive
      ? (Number.isSafeInteger(settings.teciNodes) && settings.teciNodes >= 1 && settings.teciNodes <= 256 ? settings.teciNodes : saved)
      : 0;
    return { savedNodes: saved, effectiveNodes: effective, apiActive };
  }
  function teciDecision(settings, claims, count = 1) {
    const used = Math.min(Number.MAX_SAFE_INTEGER, claims.reduce((sum, claim) => sum + claim.count, 0));
    const { savedNodes, effectiveNodes: limit, apiActive } = resolveTeciPolicy(settings);
    const admit = apiActive && limit > 0 && count <= limit - used;
    const summary = !apiActive || limit <= 0
      ? 'TECI API is off (0n)'
      : `TECI has ${used}/${limit}n nodes in use across this hub`;
    return {
      admit,
      used,
      limit,
      savedNodes,
      apiActive,
      capacity: { used, limit, limitedBy: ['hub-teci'], summary },
    };
  }
  function decision(settings, claims, count = 1, nativeFallback = false) {
    const used = Math.min(Number.MAX_SAFE_INTEGER, claims.reduce((sum, claim) => sum + claim.count, 0));
    const limit = settings.mode === 'native' && !nativeFallback ? 0 : settings.maxAgents;
    const admit = limit === null || count <= limit - used;
    return { admit, used, limit, capacity: { used, limit, limitedBy: ['hub-fleet'],
      summary: limit === 0 ? `Fleet is ${settings.mode} on this hub` : `Fleet has ${used}/${limit} agents in use across this hub` } };
  }
  return {
    policy,
    teciPolicy() {
      return resolveTeciPolicy(policy());
    },
    configure(settings, { initialize = false } = {}) {
      return transaction(() => {
        if (!initialize || !policy()) writeJson(policyFile, settings);
      });
    },
    preview() {
      const settings = policy();
      return settings ? decision(settings, readClaims()) : null;
    },
    previewTeci() {
      const settings = policy();
      return teciDecision(settings, readTeciClaims(), 1);
    },
    claim(key, { count = 1, durable = false, nativeFallback = false, existingWork = false } = {}) {
      if (!policy()) return { admit: true };
      const safeCount = sanitizeCount(count, 1);
      return transaction(() => {
        const settings = policy();
        const claims = readClaims();
        const existing = claims.find(claim => claim.key === key);
        if (existing) return { ...decision(settings, claims, 0, nativeFallback), admit: true, count: existing.count };
        const result = decision(settings, claims, safeCount, nativeFallback);
        if (!result.admit && !existingWork) return result;
        const owner = durable ? {} : { pid: process.pid, started: processStartIdentity(process.pid) };
        writeJson(claimsFile, [...claims, { key, count: safeCount, ...owner }]);
        return { ...result, admit: true, count: safeCount };
      });
    },
    claimTeci(key, { count = 1, durable = false } = {}) {
      return transaction(() => {
        const settings = policy();
        const claims = readTeciClaims();
        const existing = claims.find(claim => claim.key === key);
        if (existing) return { ...teciDecision(settings, claims, 0), admit: true, count: existing.count };
        const result = teciDecision(settings, claims, count);
        if (!result.admit) return result;
        const owner = durable ? {} : { pid: process.pid, started: processStartIdentity(process.pid) };
        writeJson(teciClaimsFile, [...claims, { key, count, ...owner }]);
        return { ...result, used: result.used + count, admit: true, count };
      });
    },
    resize(key, count) {
      if (!policy()) return;
      transaction(() => {
        const claims = readClaims();
        const claim = claims.find(entry => entry.key === key);
        if (claim && count < claim.count) writeJson(claimsFile,
          claims.map(entry => entry === claim ? { ...claim, count } : entry));
      });
    },
    release(key) {
      if (!policy()) return;
      transaction(() => {
        const claims = readClaims();
        const remaining = claims.filter(claim => claim.key !== key);
        if (remaining.length !== claims.length) writeJson(claimsFile, remaining);
      });
    },
    releaseTeci(key) {
      transaction(() => {
        const claims = readTeciClaims();
        const remaining = claims.filter(claim => claim.key !== key);
        if (remaining.length !== claims.length) writeJson(teciClaimsFile, remaining);
      });
    },
  };
}

module.exports = { createHubBudget };

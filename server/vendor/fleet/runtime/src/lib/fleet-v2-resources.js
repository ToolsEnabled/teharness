'use strict';
// Admission core ported from pinned 1.0.50. These are start reservations,
// never a process-count ceiling or a change to provider/folder authority.
const path = require('node:path');
const admission = require('./agent-resource-admission');
const nativeAdmission = require('./customer-resource-admission');
const nativeSampler = require('./customer-resource-sampler');
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function validatePolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('FLEET_RESOURCE_POLICY_INVALID', 'Resource policy must be an object.');
  const legacyInput = { ...value };
  delete legacyInput.nativeResources;
  const normalized = { ...admission.normalizeSettings(legacyInput) };
  for (const [key, raw] of Object.entries(value)) {
    if (key === 'nativeResources') {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('FLEET_RESOURCE_POLICY_INVALID', 'Native resource policy must be an object.');
      const native = nativeAdmission.normalizePolicy(raw);
      for (const [nativeKey, nativeValue] of Object.entries(raw)) {
        if (!Object.hasOwn(native, nativeKey) || native[nativeKey] !== nativeValue)
          fail('FLEET_RESOURCE_POLICY_INVALID', `Invalid native resource control ${nativeKey}.`);
      }
      normalized.nativeResources = native;
      continue;
    }
    if (!Object.hasOwn(normalized, key)) fail('FLEET_RESOURCE_POLICY_INVALID', `Unknown resource control ${key}.`);
    if (key === 'providerBytes') {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('FLEET_RESOURCE_POLICY_INVALID', 'Provider estimates must be an object.');
      for (const [provider, bytes] of Object.entries(raw))
        if (!Object.hasOwn(normalized.providerBytes, provider) || normalized.providerBytes[provider] !== bytes)
          fail('FLEET_RESOURCE_POLICY_INVALID', `Invalid reservation estimate for ${provider}.`);
    } else if (normalized[key] !== raw) fail('FLEET_RESOURCE_POLICY_INVALID', `Invalid resource control ${key}; preserve the CPU and interval relationships.`);
  }
  return normalized;
}
function createLegacyResourceGate({ settings, rootSessionId, now = Date.now, sample, intervalMs = 1000 } = {}) {
  let closed = false, lastTick = now();
  const governor = admission.createResourceAdmission({ now, settings,
    authorizeAdvice: value => !closed && value.controllerId === rootSessionId });
  let sawCpuSample = false;
  let lastRecordedAt = -Infinity;
  const minSampleGapMs = intervalMs > 0 ? Math.max(800, Math.min(intervalMs, 850)) : 0;
  function tick({ loopLagOverride = null } = {}) {
    if (closed) return;
    const current = now();
    if (intervalMs > 0 && current - lastRecordedAt < minSampleGapMs) return;
    if (settings().mode !== 'off') {
      const lag = loopLagOverride !== null ? loopLagOverride : Math.max(0, current - lastTick - intervalMs);
      const reading = sample({ loopLagMs: lag });
      if (!sawCpuSample && reading && reading.cpuPercent === null && Number.isFinite(reading.freeBytes)) {
        lastTick = current;
        return;
      }
      if (reading && Number.isFinite(reading.cpuPercent)) sawCpuSample = true;
      if (governor.recordSample(reading)) lastRecordedAt = current;
    }
    lastTick = current;
  }
  const warmupTimers = [];
  if (intervalMs > 0) {
    try { sample({ loopLagMs: 0 }); } catch {}
    for (const delay of [300, 1150, 2000]) {
      const wt = setTimeout(() => { if (!closed) tick({ loopLagOverride: 0 }); }, delay);
      wt?.unref?.();
      warmupTimers.push(wt);
    }
  }
  const timer = intervalMs > 0 ? setInterval(() => tick(), intervalMs) : null;
  timer?.unref?.();
  function checked(result) {
    if (!result.ok) fail(result.code, result.reason);
    return result;
  }
  async function start(spec, operation) {
    if (closed) fail('FLEET_RESOURCE_GATE_CLOSED', 'The resource gate is closed.');
    const waitable = new Set(['AGENT_RESOURCE_UNKNOWN', 'AGENT_RESOURCE_WARMING', 'AGENT_RESOURCE_PACING', 'AGENT_RESOURCE_STARTS_BUSY']);
    let attempt = governor.reserve({ provider: spec.provider });
    if (intervalMs > 0 && !attempt.ok && waitable.has(attempt.code)) {
      const deadline = Date.now() + 8000;
      while (!closed && !attempt.ok && waitable.has(attempt.code) && Date.now() < deadline) {
        const waitMs = Math.max(250, Math.min(attempt.retryAfterMs || 350, 1000, Math.max(50, deadline - Date.now())));
        await new Promise(r => setTimeout(r, waitMs));
        if (!closed) tick({ loopLagOverride: 0 });
        attempt = governor.reserve({ provider: spec.provider });
      }
    }
    const reservation = checked(attempt);
    try {
      let rev = governor.revalidate(reservation.token);
      if (intervalMs > 0 && !rev.ok && rev.code === 'AGENT_RESOURCE_PACING') {
        const deadline = Date.now() + 6500;
        while (!closed && !rev.ok && rev.code === 'AGENT_RESOURCE_PACING' && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, Math.min(rev.retryAfterMs || 500, 1000)));
          rev = governor.revalidate(reservation.token);
        }
      }
      checked(rev);
      const session = await operation();
      governor.ready(reservation.token);
      return session;
    } catch (error) { governor.release(reservation.token); throw error; }
  }
  function advise(input) {
    const value = { ...input, controllerId: rootSessionId };
    if (!governor.setAdvice(value)) fail('FLEET_RESOURCE_ADVICE_INVALID', 'Advice needs a stable id, supported provider, allow/hold decision, valid launch allowance and expiry within sixty seconds.');
    return { accepted: true, id: input.id, provider: input.provider };
  }
  return { start, advise, snapshot: governor.snapshot, tick,
    close: () => { closed = true; clearInterval(timer); for (const wt of warmupTimers) clearTimeout(wt); } };
}

function createResourceGate({ settings = () => ({}), rootSessionId, now = Date.now,
  sample = null, sampleLocal = null, samplePlacement = null, intervalMs = 1000,
  stateRoot = null, queueFile = null, maintenanceHoldFile = stateRoot ? path.join(stateRoot, 'admission-hold.json') : null,
  fsImpl, ownedFootprint = null } = {}) {
  // Explicit legacy monitor injection is kept for the original resource
  // contract tests. Production host callers omit `sample` and therefore use
  // the guest-local native sampler below; this branch is not a launch path for
  // the new runtime.
  if (!sampleLocal && typeof sample === 'function') return createLegacyResourceGate({ settings, rootSessionId, now, sample, intervalMs });
  // The old controller advice API remains a compatibility surface for callers,
  // but native admission never trusts provider/account advice as capacity.
  const local = sampleLocal || (typeof sample === 'function' ? async () => {
    const value = await sample();
    return value?.schemaVersion === 2 ? value : nativeSampler.unknownResources('legacy-sample-not-admitted');
  } : nativeSampler.createGuestResourceSampler({ now, ...(stateRoot ? { folder: stateRoot } : {}), ...(ownedFootprint && typeof ownedFootprint === 'object' ? { ownedFootprint } : {}) }));
  const durableQueueFile = queueFile || (stateRoot ? path.join(stateRoot, 'customer-resource-admission.jsonl') : null);
  const gate = nativeAdmission.createNativeResourceGate({ stateRoot, queueFile: durableQueueFile, maintenanceHoldFile,
    sampleLocal: local, samplePlacement, settings: () => {
      const value = typeof settings === 'function' ? settings() : settings;
      return value?.nativeResources && typeof value.nativeResources === 'object' ? value.nativeResources : {};
    }, now, fsImpl, intervalMs });
  function advise(input = {}) {
    if (!input || typeof input.id !== 'string' || !input.id || typeof input.provider !== 'string')
      fail('FLEET_RESOURCE_ADVICE_INVALID', 'Advice needs a stable operational id and provider label.');
    return { accepted: true, id: input.id, provider: input.provider };
  }
  return { ...gate, advise };
}
module.exports = { ...admission, ...nativeAdmission, validatePolicy, createResourceGate };

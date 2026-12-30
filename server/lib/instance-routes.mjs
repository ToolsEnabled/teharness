// Route state is private to a single hub. In particular, concurrent hubs must
// not share launch cancellation, cloud account snapshots or pricing.
import { createHash } from 'node:crypto';
import { extendedToolMode, instanceToolMode, validToolMode } from './instance-tools.mjs';
import { readFileSync as readMeasuredFile, writeFileSync as writeMeasuredFile, renameSync as renameMeasuredFile, statSync as statMeasuredFile } from 'node:fs';
import { gzipSync as gzipPoolSync } from 'node:zlib';
import { scrubWorkerRunTokens } from './safety-guard.mjs';
import { join as joinMeasuredPath } from 'node:path';
import { recordMeasuredRates } from './model-instances.mjs';
import { launchCheckKey, launchCheckFor, setLaunchChecks, preflightItem, withLaunchCheck, INSTANCE_MANAGER_PRESETS as LAUNCH_CHECK_PRESETS, QUICK_PRESETS as LAUNCH_CHECK_CARDS } from './model-instances.mjs';
import {
  RENTAL_ROOF_LABEL, RENTAL_VENDORS, hasForbiddenVastRelaxation, inferRentalCardId,
  applyReadingToManaged, buildHpccSlots, evictHpccJob, launchHpccInstance, listManagedInstances, listManagedModels, listPendingRentals, listRentalOffers, managedLeads, stopHpccInstance,
  normalizeRentalRegion, normalizeRentalTier, normalizeRentalVendor,
  quoteRental, rentalOffersFresh, rentalRequestError, rentalStopQuestion, resolveManagedInstance,
  startRental, stopManagedRental, withoutALead,
} from './managed-instances.mjs';
import {
  UNKNOWN_MODEL_LABEL,
  QWEN4_MODEL_FAMILY,
  CATALOG_DEFAULT_MODEL_FAMILY,
  DEFAULT_DESKTOP_URL,
  FLASH_NEXT_MODEL_FAMILY,
  knownModelFamily,
  DEEPSEEK41_MODEL_FAMILY,
  MODEL_FAMILIES,
  FLASH_NEXT_PLE_QUANTS,
  VALID_INSTANCE_SLOTS,
  EXTENDED_CTX_OPTIONS,
  MODEL_INSTANCE_QUANTS,
  QWEN4_BASE_MODEL_FAMILY,
  FLASH_NEXT_QUANTS,
  DEEPSEEK41_QUANTS,
  INSTANCE_MANAGER_PRESETS,
  INSTANCE_MANAGER_PRESETS_BY_KEY,
  TARGET_BY_ID,
  CTX_CHOICES,
  KV_TYPES,
  COMP_CHOICES,
  DEPTH_CHOICES,
  IDLE_CHOICES,
  COLAB_SLOTS,
  COLAB_SLOT_NUMS,
  COLAB_SLOT_COUNT,
  colabSlotUrl,
  normalizeColabSlot,
  normalizeModelFamily,
  resolveModelIdForFamily,
  resolveAnyPreset,
  defaultInstancePresetFor,
  presetToLockedConfig,
  normalizeInstanceState,
  instanceLaunchConfig,
  instanceSettingsError,
  parseInstanceTokens,
  INSTANCE_OUTPUT_LIMIT,
  instancePricingFresh,
  normalizeLeadModelInstance,
  normalizeRunnerSlots,
  mergeBoundLeadsIntoPool,
  extractLivePricing,
  pricingFromActiveAccount,
  resolveInstanceCatalog,
  computeCompactThresholdChars,
  estimateInstanceResources,
  loadInstanceRunnerConfig,
  invokeInstanceRunner,
  formatInstanceSummary,
  isValidCloudProfileKey,
  isValidCloudSessionName,
  extractCloudAccountSummary,
  canonicalPresetToCompat,
  getCanonicalPresetsForCardModel,
} from './model-instances.mjs';
import { UNKNOWN_MODEL } from './model-server.mjs';

export function parseAttachSubagents(raw) {
  let n;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
    n = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(16, Math.round(n)));
}

export function createInstanceRoutes({
  getState, stateDir, activeRuns, changingBindings,
  sendJson, readJsonBody, nowIso, saveState, fullSnapshot, publicLead, broadcast,
  gpuLeadWorkspace, commitGpuLead, bindLeadToInstance, boundInstanceLeads, instanceTools,
  colabBinding, detachArgs, releaseBlocked, instanceBindingError, leaveRental,
  getCustomProviders = null,
  onDesktopLeasesChanged = null,
  runningGpus,
}) {
  let activeInstanceLaunch = null;
  let latestCloudAccount = null;
  // Every configured Colab account as the runner last reported it (key, email, sign-in, CU, GPUs on).
  let latestCloudAccountsList = null;
  let latestAccountStatus = null;
  let latestAccountStatusAt = 0;
  let accountStatusInflight = null;
  const ACCOUNT_STATUS_FRESH_MS = 60_000;
  const ACCOUNT_STATUS_MAX_AGE_MS = 15 * 60_000;
  let latestLivePricing = null;
  let latestRentalOffers = null;
  // Colab reports CU/h only for an assigned GPU. Keep the last measured rate per GPU on disk so
  // every price view can still show what a GPU costs while nothing is assigned.
  let measuredRates = null;
  function measuredPath() { return joinMeasuredPath(stateDir, 'colab-measured-rates.json'); }
  function withMeasured(pricing) {
    if (measuredRates == null) {
      try {
        const raw = JSON.parse(readMeasuredFile(measuredPath(), 'utf8'));
        measuredRates = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      } catch { measuredRates = {}; }
    }
    if (pricing) {
      const { store, changed } = recordMeasuredRates(pricing, measuredRates);
      if (changed) {
        measuredRates = store;
        try {
          const tmp = measuredPath() + '.' + process.pid + '.tmp';
          writeMeasuredFile(tmp, JSON.stringify(measuredRates), { mode: 0o600 });
          renameMeasuredFile(tmp, measuredPath());
        } catch {}
      }
    }
    return pricing ? { ...pricing, measured: { ...measuredRates } } : pricing;
  }
  // Memory verdicts from the runner's read-only `preflight` (the GPU manager's own launch check).
  const PRESET_CHECK_TTL_MS = 10 * 60_000;
  let presetChecksAt = 0;
  let presetChecksPending = null;
  let preflightUnsupported = false;
  async function runPreflight(cfgs, { timeoutMs = 60_000 } = {}) {
    if (preflightUnsupported || !loadInstanceRunnerConfig(stateDir).configured) return 0;
    const items = [];
    const seen = new Set();
    for (const cfg of cfgs) {
      if (!cfg?.target) continue;
      const key = launchCheckKey(cfg);
      if (!seen.has(key)) { seen.add(key); items.push(preflightItem(cfg, key)); }
    }
    let n = 0;
    for (let i = 0; i < items.length; i += 400) {
      const res = await invokeInstanceRunner(stateDir, ['preflight'], {
        stdinText: JSON.stringify({ items: items.slice(i, i + 400) }), timeoutMs,
      });
      if (!res?.ok || !res.results) {
        if (/invalid choice|unknown command/i.test(String(res?.error || ''))) preflightUnsupported = true;
        break;
      }
      n += setLaunchChecks(res.results);
    }
    return n;
  }
  async function ensurePresetChecks(extraCfgs = [], { waitMs = 20_000 } = {}) {
    if (preflightUnsupported || !loadInstanceRunnerConfig(stateDir).configured) return;
    if (Date.now() - presetChecksAt > PRESET_CHECK_TTL_MS && !presetChecksPending) {
      const cfgs = [...LAUNCH_CHECK_PRESETS, ...LAUNCH_CHECK_CARDS].map((p) => normalizeInstanceState(p.config)).concat(extraCfgs);
      presetChecksPending = runPreflight(cfgs)
        .then((n) => {
          presetChecksAt = n > 0 ? Date.now() : Date.now() - PRESET_CHECK_TTL_MS + 60_000;
          if (n > 0) bumpInstancesRev('preflight');
        })
        .catch(() => { presetChecksAt = Date.now() - PRESET_CHECK_TTL_MS + 60_000; })
        .finally(() => { presetChecksPending = null; });
    }
    if (presetChecksPending && waitMs > 0 && !launchCheckFor(LAUNCH_CHECK_PRESETS[0]?.config)) {
      let waitTimer = null;
      try {
        await Promise.race([
          presetChecksPending,
          new Promise((r) => { waitTimer = setTimeout(r, waitMs); waitTimer.unref?.(); }),
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
    }
  }
  async function checkLaunchConfig(cfg) {
    if (!launchCheckFor(cfg)) await runPreflight([cfg], { timeoutMs: 30_000 });
    return launchCheckFor(cfg);
  }
  function publicLaunchChecks() {
    const out = {};
    for (const p of [...LAUNCH_CHECK_PRESETS, ...LAUNCH_CHECK_CARDS]) {
      const cfg = normalizeInstanceState(p.config);
      const c = launchCheckFor(cfg);
      if (c) out[launchCheckKey(cfg)] = { verdict: c.verdict, est_vram_gib: c.estVramGib, cap_gib: c.capGib,
        headroom_gib: c.headroomGib, min_headroom_gib: c.minHeadroomGib, note: c.note };
    }
    return out;
  }
  function checkedPresetLists(catalog) {
    const byKey = {};
    for (const [k, list] of Object.entries(catalog.catalogPresetsByKey || {})) byKey[k] = list.map(withLaunchCheck);
    const byTarget = {};
    for (const [k, list] of Object.entries(catalog.presetsByTarget || {})) byTarget[k] = Array.isArray(list) ? list.map(withLaunchCheck) : list;
    const byCardModel = {};
    for (const [cardId, modelMap] of Object.entries(catalog.presetsByCardModel || {})) {
      if (Array.isArray(modelMap)) {
        byCardModel[cardId] = modelMap.map(withLaunchCheck);
      } else if (modelMap && typeof modelMap === 'object') {
        byCardModel[cardId] = {};
        for (const [mid, list] of Object.entries(modelMap)) {
          byCardModel[cardId][mid] = Array.isArray(list) ? list.map(withLaunchCheck) : list;
        }
      }
    }
    return {
      presets: Array.isArray(catalog.presets) ? catalog.presets.map(withLaunchCheck) : catalog.presets,
      presetsByTarget: catalog.presetsByTarget ? byTarget : catalog.presetsByTarget,
      presetsByCardModel: byCardModel,
      catalogPresets: (catalog.catalogPresets || LAUNCH_CHECK_PRESETS).map(withLaunchCheck),
      ...(catalog.catalogPresetsByKey ? { catalogPresetsByKey: byKey } : {}),
    };
  }

  const VOLATILE_INSTANCE_KEYS = new Set([
    'tokPerSec', 'aggregateTokPerSec', 'measuredAt', 'checkedAt', 'checked_at',
    'sampledAt', 'updated_at', 'timestamp', 'latencyMs', 'uptimeSec', 'lastProbeAt',
    'last_probe_at', 'elapsedSec', 'idleSec', 'tps',
  ]);
  function stableInstanceSig(val) {
    return JSON.stringify(val, (k, v) => (VOLATILE_INSTANCE_KEYS.has(k) ? undefined : v));
  }

  let catalogBundleCache = null;
  function getCachedCatalogBundle(runnerStatus) {
    let cfgMtime = 0;
    if (stateDir) {
      try { cfgMtime = statMeasuredFile(joinMeasuredPath(stateDir, 'instance-runner.json')).mtimeMs; } catch { cfgMtime = 0; }
    }
    const detectedGpu = typeof runnerStatus?.desktop?.gpu?.name === 'string'
      ? runnerStatus.desktop.gpu.name.trim()
      : (typeof runnerStatus?.desktop?.gpu_name === 'string' ? runnerStatus.desktop.gpu_name.trim() : '');
    const key = `${cfgMtime}|${detectedGpu}|${presetChecksAt}`;
    if (catalogBundleCache && catalogBundleCache.key === key) return catalogBundleCache;
    const catalog = resolveInstanceCatalog(stateDir, runnerStatus);
    const checkedLists = checkedPresetLists(catalog);
    const launchChecks = publicLaunchChecks();
    catalogBundleCache = { key, catalog, checkedLists, launchChecks };
    return catalogBundleCache;
  }

  let poolQuickCache = null;

  // Stale-while-revalidate (SWR) coordinator for live instance/GPU/rental/HPCC probes.
  // Instant cached reads (< 15 ms) trigger deduplicated parallel background refreshes and push
  // `event: instances` + incremented `state.instancesRev` over SSE as soon as fresh data lands.
  let instancesRev = 1;
  let instancesUpdatedAt = null;
  const RUNNER_FRESH_MS = 15_000;
  const MANAGED_FRESH_MS = 10_000;
  const PENDING_FRESH_MS = 10_000;
  const runnerCache = { value: null, at: 0, inflight: null, key: '' };
  const managedCache = { value: null, raw: null, at: 0, inflight: null, error: '', key: '' };
  const pendingCache = { value: [], at: 0, inflight: null, key: '' };
  let rentalOffersInflight = null;
  let gpuProbeInflight = null;
  let lastGpuProbeSig = '';

  function bumpInstancesRev(reason = 'refresh') {
    instancesRev += 1;
    instancesUpdatedAt = nowIso();
    try { broadcast('instances', { rev: instancesRev, reason, updatedAt: instancesUpdatedAt }); } catch {}
    try { broadcast('state'); } catch {}
    return instancesRev;
  }

  function isInstancesRefreshing() {
    return Boolean(runnerCache.inflight || managedCache.inflight || pendingCache.inflight || rentalOffersInflight || gpuProbeInflight || presetChecksPending);
  }

  function refreshRentalOffersSWR({ force = false } = {}) {
    if (rentalOffersInflight) return rentalOffersInflight;
    if (!force && rentalOffersFresh(latestRentalOffers)) return Promise.resolve(latestRentalOffers);
    rentalOffersInflight = listRentalOffers({})
      .then((snapshot) => {
        const prevAt = latestRentalOffers?.checkedAt || null;
        const hadOffers = Boolean(latestRentalOffers);
        latestRentalOffers = snapshot;
        if ((hadOffers && snapshot?.checkedAt !== prevAt) || (!hadOffers && (snapshot?.offers?.length || 0) > 0) || force) bumpInstancesRev('offers');
        return snapshot;
      })
      .catch(() => latestRentalOffers)
      .finally(() => { rentalOffersInflight = null; });
    return rentalOffersInflight;
  }

  function waitAtMost(promise, waitMs) {
    if (!promise || waitMs <= 0) return Promise.resolve();
    let timer = null;
    return Promise.race([
      promise.catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
  }

  async function refreshRunnerStatusSWR({ force = false, waitMs = 0, runner = null } = {}) {
    const cfg = runner || loadInstanceRunnerConfig(stateDir);
    if (!cfg.configured) return null;
    const now = Date.now();
    if (!runnerCache.inflight && (force || !runnerCache.at || (now - runnerCache.at) > RUNNER_FRESH_MS)) {
      const sampledAt = now;
      runnerCache.inflight = invokeInstanceRunner(stateDir, ['status'], { timeoutMs: 14_000 })
        .then((status) => {
          if (status && typeof status === 'object') {
            if (status.colab_auth && status.colab_pricing?.source !== 'colab_ccu') {
              status.colab_pricing = pricingFromActiveAccount(status, sampledAt);
            }
            const nextKey = stableInstanceSig(status);
            const changed = !runnerCache.at || nextKey !== runnerCache.key;
            runnerCache.value = status;
            runnerCache.key = nextKey;
            runnerCache.at = Date.now();
            updateLatestCloudAccount(status, { broadcastChange: false });
            if (changed || force) bumpInstancesRev('runner');
          } else {
            runnerCache.at = Date.now();
          }
          return runnerCache.value;
        })
        .catch(() => {
          runnerCache.at = Date.now();
          return runnerCache.value;
        })
        .finally(() => { runnerCache.inflight = null; });
    }
    if (waitMs > 0 && runnerCache.inflight && (force || !runnerCache.at)) {
      await waitAtMost(runnerCache.inflight, waitMs);
    }
    return runnerCache.value;
  }

  async function enrichManagedReadings(rawInstances, { waitMs = 900 } = {}) {
    return Promise.all((rawInstances || []).map(async (rec) => {
      const { endpointUrl, ...pub } = rec;
      if (!rec.ready || !endpointUrl || !runningGpus?.read) return pub;
      try {
        const reading = await runningGpus.read(endpointUrl, { waitMs, maxAgeMs: 3000 });
        return applyReadingToManaged(pub, reading);
      } catch { return pub; }
    }));
  }

  async function refreshManagedInstancesSWR({ force = false, waitMs = 0 } = {}) {
    const now = Date.now();
    if (!managedCache.inflight && (force || !managedCache.at || (now - managedCache.at) > MANAGED_FRESH_MS)) {
      managedCache.inflight = listManagedInstances(getState().leads, {
        includeEndpointUrl: true,
        onReconciled: () => { saveState(); },
      })
        .then(async (raw) => {
          const enriched = await enrichManagedReadings(raw, { waitMs: 900 });
          const nextKey = stableInstanceSig(enriched);
          const changed = (managedCache.at > 0 && (nextKey !== managedCache.key || Boolean(managedCache.error))) || (managedCache.at === 0 && enriched.length > 0);
          managedCache.raw = raw;
          managedCache.value = enriched;
          managedCache.key = nextKey;
          managedCache.error = '';
          managedCache.at = Date.now();
          if (changed || force) bumpInstancesRev('managed');
          return enriched;
        })
        .catch((err) => {
          managedCache.error = err?.message || 'Agent Launcher unavailable.';
          managedCache.at = Date.now();
          return managedCache.value || [];
        })
        .finally(() => { managedCache.inflight = null; });
    }
    if (waitMs > 0 && managedCache.inflight && (force || !managedCache.at)) {
      await waitAtMost(managedCache.inflight, waitMs);
    }
    return {
      instances: managedCache.value || [],
      raw: managedCache.raw || [],
      error: managedCache.error || '',
      hasValue: managedCache.at > 0,
    };
  }

  async function refreshPendingRentalsSWR({ force = false, waitMs = 0 } = {}) {
    const now = Date.now();
    if (!pendingCache.inflight && (force || !pendingCache.at || (now - pendingCache.at) > PENDING_FRESH_MS)) {
      pendingCache.inflight = listPendingRentals({ stateDir })
        .then((list) => {
          const next = Array.isArray(list) ? list : [];
          const nextKey = JSON.stringify(next);
          const changed = (pendingCache.at > 0 && nextKey !== pendingCache.key) || (pendingCache.at === 0 && next.length > 0);
          pendingCache.value = next;
          pendingCache.key = nextKey;
          pendingCache.at = Date.now();
          if (changed || force) bumpInstancesRev('pending');
          return next;
        })
        .catch(() => {
          pendingCache.at = Date.now();
          return pendingCache.value;
        })
        .finally(() => { pendingCache.inflight = null; });
    }
    if (waitMs > 0 && pendingCache.inflight && (force || !pendingCache.at)) {
      await waitAtMost(pendingCache.inflight, waitMs);
    }
    return pendingCache.value || [];
  }

  function kickBackgroundGpuAsk(poolSpec) {
    if (gpuProbeInflight || !runningGpus?.ask) return;
    gpuProbeInflight = runningGpus.ask(poolSpec, { waitMs: 1200, maxAgeMs: 3000 })
      .then((asked) => {
        const sig = JSON.stringify({
          d: [asked?.desktop?.active, asked?.desktop?.healthy, asked?.desktop?.model, asked?.desktop?.busySlots, asked?.desktop?.presetId || null],
          s: Object.values(asked?.slots || {}).map((x) => [x?.slot, x?.active, x?.model, x?.busySlots, x?.presetId || null]),
        });
        if (sig !== lastGpuProbeSig) {
          lastGpuProbeSig = sig;
          bumpInstancesRev('gpus');
        }
      })
      .catch(() => {})
      .finally(() => { gpuProbeInflight = null; });
  }

  function invalidateInstancesCache(reason = 'mutation', { kick = true } = {}) {
    runnerCache.at = 0;
    managedCache.at = 0;
    pendingCache.at = 0;
    bumpInstancesRev(reason);
    if (kick && !process.env.NODE_TEST_CONTEXT) {
      const runner = loadInstanceRunnerConfig(stateDir);
      void refreshRunnerStatusSWR({ force: true, waitMs: 0, runner });
      void refreshManagedInstancesSWR({ force: true, waitMs: 0 });
      void refreshPendingRentalsSWR({ force: true, waitMs: 0 });
      try {
        buildHpccSlots(managedCache.value || [], pendingCache.value || [], {
          leads: getState().leads, stateDir, forceProbe: true, onHpccUpdated: () => bumpInstancesRev('hpcc'),
        });
      } catch {}
    }
  }

  function warmCache() {
    if (process.env.NODE_TEST_CONTEXT) return;
    const runner = loadInstanceRunnerConfig(stateDir);
    void refreshRunnerStatusSWR({ force: false, waitMs: 0, runner });
    if (runner.configured && !latestAccountStatus) void refreshAccountStatus().catch(() => {});
    void refreshManagedInstancesSWR({ force: false, waitMs: 0 });
    void refreshPendingRentalsSWR({ force: false, waitMs: 0 });
    void refreshRentalOffersSWR({ force: false }).catch(() => {});
    try {
      buildHpccSlots(managedCache.value || [], pendingCache.value || [], {
        leads: getState().leads, stateDir, forceProbe: false, onHpccUpdated: () => bumpInstancesRev('hpcc'),
      });
    } catch {}
  }

  // The runner and Agent Launcher take seconds to answer. The list of models shows what they said last, and asks again
  // while it is open.
  const said = {};
  async function lately(who, ask, waitMs = 1500) {
    const row = said[who] ||= { at: 0, value: null, asking: null };
    if (!row.asking && Date.now() - row.at > 20_000) {
      row.asking = ask().catch(() => null).then((value) => Object.assign(row, { value, at: Date.now(), asking: null }));
    }
    if (!row.at) await Promise.race([row.asking, new Promise((resolve) => { setTimeout(resolve, waitMs).unref(); })]);
    return row.value;
  }

  function buildPoolDigest({ desktop, slots, activeRentals, pendingRentals, pricing, launchProgress }) {
    const key = JSON.stringify({
      d: [desktop?.active, desktop?.healthy, desktop?.model, desktop?.presetId, desktop?.boundCount, desktop?.instanceSlots, desktop?.busySlots, desktop?.cachedSessionCount, Math.round(desktop?.aggregateTokPerSec || 0)],
      s1: [slots?.[1]?.active, slots?.[1]?.target, slots?.[1]?.presetId, slots?.[1]?.boundCount, slots?.[1]?.model, slots?.[1]?.busySlots, Math.round(slots?.[1]?.aggregateTokPerSec || 0)],
      s2: [slots?.[2]?.active, slots?.[2]?.target, slots?.[2]?.presetId, slots?.[2]?.boundCount, slots?.[2]?.model, slots?.[2]?.busySlots, Math.round(slots?.[2]?.aggregateTokPerSec || 0)],
      r: (activeRentals || []).map((x) => [x.id, x.status, x.ready, x.holderCount, x.boundCount, x.busySlots, Math.round(x.aggregateTokPerSec || 0), x.remainingSeconds != null ? Math.floor(x.remainingSeconds / 60) : null]),
      p: (pendingRentals || []).map((x) => [x.unit, x.state, x.result]),
      pr: pricing?.fetchedAt || null,
      lp: launchProgress ? [launchProgress.stage, launchProgress.attempt, launchProgress.target] : null,
    });
    return createHash('sha256').update(key).digest('hex').slice(0, 16);
  }

  function filterOffersSnapshot(snapshot, { vendor = 'all', tier = 'all', region = '' } = {}) {
    const filtered = (Array.isArray(snapshot?.offers) ? snapshot.offers : []).filter((o) => {
      if (vendor !== 'all' && (o.vendor || o.provider) !== vendor) return false;
      if (tier !== 'all' && (o.tier || 'on_demand') !== tier) return false;
      if (region && o.region !== region) return false;
      return true;
    });
    return { ...snapshot, offers: filtered };
  }

  function rentalEstimatePayload(body, quote = null) {
    const s = body?.settings && typeof body.settings === 'object' ? body.settings : {};
    const vramGb = Number(quote?.vramGb ?? body?.vramGb) || null;
    const ramGb = Number(quote?.ramGb ?? body?.ramGb) || null;
    const cardId = quote?.cardId || body?.cardId || inferRentalCardId(quote?.gpu || body?.gpuLabel || body?.platform, vramGb, body?.platform);
    return {
      cardId,
      target: cardId,
      vendor: quote?.vendor || (body?.platform === 'vast' ? 'vast' : 'nebius'),
      ...(vramGb ? { vramGb } : {}),
      ...(ramGb ? { ramGb } : {}),
      model: quote?.model || body?.model,
      ...(body?.modelFamily ? { modelFamily: body.modelFamily } : {}),
      ...(body?.presetId || s.presetId ? { presetId: body?.presetId || s.presetId } : {}),
      ...(body?.engine || s.engine ? { engine: body?.engine || s.engine } : {}),
      ...(body?.quant || s.quant ? { quant: body?.quant || s.quant } : {}),
      ...(body?.ctx ?? body?.context ?? s.ctx ?? s.context ? { ctx: body?.ctx ?? body?.context ?? s.ctx ?? s.context } : {}),
      ...(body?.slots ?? s.slots ? { slots: body?.slots ?? s.slots } : {}),
      ...(body?.instanceSlots ?? s.instanceSlots ? { instanceSlots: body?.instanceSlots ?? s.instanceSlots } : {}),
      ...(body?.kvType ?? s.kvType ? { kvType: body?.kvType ?? s.kvType } : {}),
      ...(body?.kvPool ?? s.kvPool ? { kvPool: body?.kvPool ?? s.kvPool } : {}),
      ...(body?.engram ?? s.engram ? { engram: body?.engram ?? s.engram } : {}),
      ...(body?.outputLimit ?? s.outputLimit ? { outputLimit: body?.outputLimit ?? s.outputLimit } : {}),
      ...(body?.idleTimeout ?? s.idleTimeout ?? body?.minutes != null ? { idleTimeout: body?.idleTimeout ?? s.idleTimeout ?? 15 } : {}),
      ...(body?.subagents ?? s.subagents != null ? { subagents: body?.subagents ?? s.subagents } : {}),
      ...(body?.depth ?? s.depth != null ? { depth: body?.depth ?? s.depth } : {}),
    };
  }

  function captureCloudAccountsList(raw) {
    const list = Array.isArray(raw?.accounts) ? raw.accounts
      : (Array.isArray(raw?.colab_auth?.accounts) ? raw.colab_auth.accounts : null);
    if (!list || !list.length) return false;
    const slim = list.filter((a) => a && typeof a === 'object' && a.key).map((a) => ({
      key: String(a.key),
      ...(a.account ? { account: String(a.account) } : {}),
      authenticated: a.authenticated !== false,
      ...(typeof a.balance_cu === 'number' ? { balance_cu: a.balance_cu } : {}),
      active_assignments: Number.isFinite(Number(a.active_assignments)) ? Number(a.active_assignments) : 0,
      ...(Array.isArray(a.eligible_gpus) ? { eligible_gpus: a.eligible_gpus.map(String) } : {}),
      active: a.active === true,
      ...(a.is_default ? { is_default: true } : {}),
      ...(a.error ? { error: String(a.error).slice(0, 200) } : {}),
    }));
    const mode = raw?.mode ?? raw?.profile_mode ?? raw?.colab_auth?.profile_mode ?? latestCloudAccountsList?.mode ?? null;
    const next = { mode, accounts: slim, updatedAt: new Date().toISOString() };
    const changed = JSON.stringify(next.accounts) !== JSON.stringify(latestCloudAccountsList?.accounts) || mode !== latestCloudAccountsList?.mode;
    latestCloudAccountsList = next;
    return changed;
  }

  // Account status from the runner, cached: a fresh copy answers at once, an older one answers at once
  // and refreshes in the background; only one runner call runs at a time.
  function refreshAccountStatus() {
    if (accountStatusInflight) return accountStatusInflight;
    accountStatusInflight = (async () => {
      try {
        const out = await invokeInstanceRunner(stateDir, ['account-status'], { timeoutMs: 35_000 });
        if (out?.ok) {
          const prevKey = stableInstanceSig(latestAccountStatus);
          const nextKey = stableInstanceSig(out);
          latestAccountStatus = out;
          latestAccountStatusAt = Date.now();
          updateLatestCloudAccount(out, { broadcastChange: true });
          if (nextKey !== prevKey) bumpInstancesRev('accounts');
        }
        return out;
      } finally {
        accountStatusInflight = null;
      }
    })();
    return accountStatusInflight;
  }

  function updateLatestCloudAccount(raw, { broadcastChange = false, forceBroadcast = false } = {}) {
    const next = extractCloudAccountSummary(raw, latestCloudAccount);
    const listChanged = captureCloudAccountsList(raw);
    const changed = JSON.stringify(next) !== JSON.stringify(latestCloudAccount) || listChanged;
    if (changed) latestCloudAccount = next;
    const nextPricing = extractLivePricing(raw, latestLivePricing);
    if (nextPricing) latestLivePricing = withMeasured(nextPricing);
    if ((changed && broadcastChange) || forceBroadcast) {
      try { broadcast('state'); } catch {}
    }
    return latestCloudAccount;
  }

  function buildInstanceRunnerLaunchArgs(nextCfg, { requestedSlot, body, hotSwap = false, allocationId = '', forceMemory = false } = {}) {
    const rArgs = [
      hotSwap ? 'hot-swap' : 'launch',
      '--target', nextCfg.target,
      ...(nextCfg.modelFamily ? ['--model-family', nextCfg.modelFamily] : []),
      '--quant', nextCfg.quant,
      '--engram', nextCfg.engram,
      '--ctx', String(nextCfg.ctx),
      '--slots', String(nextCfg.slots),
      '--kv-type', nextCfg.kvType,
      '--instance-slots', String(nextCfg.instanceSlots || 1),
    ];
    if (!hotSwap) {
      rArgs.push('--idle-timeout', String(nextCfg.idleTimeout));
    }
    if (nextCfg.outputLimit) {
      rArgs.push('--output-limit', String(nextCfg.outputLimit));
    }
    if (nextCfg.pleQuant && nextCfg.modelFamily === FLASH_NEXT_MODEL_FAMILY) {
      rArgs.push('--ple-quant', nextCfg.pleQuant);
    }
    if (nextCfg.extraOt) {
      rArgs.push('--extra-ot', nextCfg.extraOt);
    }
    if (nextCfg.useMtp === false) {
      rArgs.push('--no-mtp');
    }
    if (nextCfg.presetId) {
      rArgs.push('--preset-id', nextCfg.presetId);
    }
    const reqChannel = String(body?.binaryChannel || '').trim().toLowerCase();
    if (reqChannel && reqChannel !== 'auto' && ['custom-5arch', 'custom-sm80', 'custom-fast', 'multiarch', 'stock'].includes(reqChannel)) {
      rArgs.push('--binary-channel', reqChannel);
    }
    const lockedCfg = presetToLockedConfig({ id: nextCfg.presetId || null, config: nextCfg });
    rArgs.push('--locked-preset-config', JSON.stringify(lockedCfg));
    if (nextCfg.target === 'desktop') {
      if (hotSwap) rArgs.push('--slot', '0');
      if (!hotSwap && body?.stopColab === true) rArgs.push('--stop-colab');
      const desktopControlEnabled = process.env?.TEHARNESS_DESKTOP_BACKEND_CONTROL === '1';
      if (desktopControlEnabled && (body?.applyDesktopBackend === true || hotSwap)) rArgs.push('--apply-desktop-backend');
    } else {
      rArgs.push('--slot', String(requestedSlot || 'auto'));
      if (COLAB_SLOT_NUMS.includes(requestedSlot)) {
        const bound = boundInstanceLeads(requestedSlot).find((l) => l.modelInstance?.allocationId && l.modelInstance.target === nextCfg.target);
        const expected = allocationId || body?.allocationId || bound?.modelInstance?.allocationId;
        if (expected) rArgs.push('--expected-allocation-id', String(expected));
      }
      if (!hotSwap && body?.replace === true) rArgs.push('--replace');
      if (!hotSwap && body?.reuseSameGpu === false) rArgs.push('--no-reuse-same-gpu');
      if (!hotSwap && body?.hotSwapServer === true) rArgs.push('--hot-swap-server');
    }
    if (body?.force === true || body?.forceMemory === true || forceMemory === true) rArgs.push('--force');
    return rArgs;
  }
  function publicLaunchProgress(runnerStatus = null) {
    if (activeInstanceLaunch) {
      return {
        active: true,
        target: activeInstanceLaunch.target,
        presetId: activeInstanceLaunch.presetId || null,
        stage: activeInstanceLaunch.stage || 'assigning',
        attempt: activeInstanceLaunch.attempt ?? null,
        waitSec: activeInstanceLaunch.waitSec ?? null,
        message: activeInstanceLaunch.message || 'Launching instance…',
        startedAt: activeInstanceLaunch.startedAt,
        updatedAt: activeInstanceLaunch.updatedAt,
      };
    }
    const remoteActive = runnerStatus && typeof runnerStatus === 'object' ? runnerStatus.launch_active : null;
    if (remoteActive && typeof remoteActive === 'object') {
      return {
        active: true,
        target: remoteActive.target || null,
        presetId: null,
        stage: remoteActive.stage || 'assigning',
        attempt: Number.isFinite(Number(remoteActive.attempt)) ? Number(remoteActive.attempt) : null,
        waitSec: Number.isFinite(Number(remoteActive.wait_sec)) ? Number(remoteActive.wait_sec) : null,
        message: remoteActive.message || `Launching ${remoteActive.target || 'Colab'}…`,
        startedAt: remoteActive.started_at || null,
        updatedAt: remoteActive.updated_at || nowIso(),
      };
    }
    return null;
  }

  const MUTATING_INSTANCE_ROUTES = new Set([
    '/api/instances/rentals/rent', '/api/instances/nebius/rent',
    '/api/instances/rentals/stop', '/api/instances/managed/stop',
    '/api/instances/rentals/join', '/api/instances/managed/join',
    '/api/instances/hpcc/launch', '/api/instances/hpcc/stop', '/api/instances/hpcc/evict',
    '/api/instances/accounts/use', '/api/instances/accounts/free',
    '/api/instances/launch', '/api/instances/race',
    '/api/instances/attach', '/api/instances/detach',
    '/api/instances/hot-swap', '/api/instances/cancel', '/api/instances/stop',
  ]);

  async function handle(req, res, url) {
    const out = await handleInner(req, res, url);
    if (req.method === 'POST' && MUTATING_INSTANCE_ROUTES.has(url.pathname) && res.statusCode >= 200 && res.statusCode < 300) {
      invalidateInstancesCache(url.pathname.slice('/api/instances/'.length) || 'mutation', { kick: true });
    }
    return out;
  }

  async function handleInner(req, res, url) {
    const { pathname } = url;
    if (req.method === 'GET' && pathname === '/api/instances/managed') {
      const isQuick = url.searchParams.get('quick') === '1';
      const isRefresh = url.searchParams.get('refresh') === '1';
      if (!process.env.NODE_TEST_CONTEXT && (isQuick || (!isRefresh && managedCache.at > 0))) {
        const resSwr = await refreshManagedInstancesSWR({ force: isRefresh, waitMs: 0 });
        if (resSwr.error && !resSwr.instances.length) {
          return instanceBindingError(res, { error: resSwr.error, code: 'MANAGER_UNAVAILABLE' }, '', 503);
        }
        return sendJson(res, 200, { ok: true, instances: resSwr.instances, instancesRev, refreshing: Boolean(managedCache.inflight) });
      }
      try {
        const instances = await listManagedInstances(getState().leads, { onReconciled: () => { saveState(); } });
        managedCache.value = instances;
        managedCache.error = '';
        managedCache.at = Date.now();
        return sendJson(res, 200, { ok: true, instances });
      } catch (e) {
        return instanceBindingError(res, { error: e.message, code: 'MANAGER_UNAVAILABLE' }, '', 503);
      }
    }

    if (req.method === 'GET' && pathname === '/api/instances/rentals/active') {
      const isQuick = url.searchParams.get('quick') === '1';
      const isRefresh = url.searchParams.get('refresh') === '1';
      let instances = [];
      let pending = [];
      let managerErr = '';
      if (!process.env.NODE_TEST_CONTEXT && (isQuick || (!isRefresh && managedCache.at > 0))) {
        const [mRes, pRes] = await Promise.all([
          refreshManagedInstancesSWR({ force: isRefresh, waitMs: 0 }),
          refreshPendingRentalsSWR({ force: isRefresh, waitMs: 0 }),
        ]);
        instances = mRes.instances;
        managerErr = mRes.error;
        pending = pRes;
      } else {
        const [mOut, pOut] = await Promise.all([
          listManagedInstances(getState().leads, { includeEndpointUrl: true, onReconciled: () => { saveState(); } })
            .then((raw) => enrichManagedReadings(raw, { waitMs: 1000 }))
            .then((list) => {
              managedCache.value = list;
              managedCache.error = '';
              managedCache.at = Date.now();
              return { instances: list, error: '' };
            })
            .catch((e) => ({ instances: [], error: e.message })),
          listPendingRentals({ stateDir })
            .then((list) => { pendingCache.value = list; pendingCache.at = Date.now(); return list; })
            .catch(() => []),
        ]);
        instances = mOut.instances;
        managerErr = mOut.error;
        pending = pOut;
      }
      if (managerErr && !pending.length && !instances.length) {
        return instanceBindingError(res, { error: managerErr, code: 'MANAGER_UNAVAILABLE' }, '', 503);
      }
      return sendJson(res, 200, {
        ok: true,
        roofLabel: RENTAL_ROOF_LABEL,
        vendors: [...RENTAL_VENDORS],
        instances,
        rentals: pending,
        pending,
        hpccSlots: buildHpccSlots(instances, pending, {
          leads: getState().leads,
          stateDir,
          forceProbe: isRefresh,
          onHpccUpdated: () => bumpInstancesRev('hpcc'),
        }),
        instancesRev,
        refreshedAt: instancesUpdatedAt,
        refreshing: isInstancesRefreshing(),
        ...(managerErr ? { warning: managerErr } : {}),
      });
    }

    if ((req.method === 'GET' && pathname === '/api/instances/rentals/offers') || (req.method === 'GET' && pathname === '/api/instances/nebius')) {
      const qpObj = Object.fromEntries(url.searchParams.entries());
      if (hasForbiddenVastRelaxation(qpObj)) {
        return instanceBindingError(res, { code: 'SECURE_CLOUD_REQUIRED' },
          'Vast.ai offers strictly require Secure Cloud datacenter hosts (hosting_type == 1).', 400);
      }
      const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      const vendor = normalizeRentalVendor(url.searchParams.get('vendor') ?? url.searchParams.get('provider') ?? 'all', { allowAll: true });
      if (!vendor) {
        return instanceBindingError(res, { code: 'INVALID_VENDOR' }, 'Choose vendor all, nebius, or vast.', 400);
      }
      const tier = normalizeRentalTier(url.searchParams.get('tier') ?? 'all', { allowAll: true });
      if (!tier) {
        return instanceBindingError(res, { code: 'INVALID_TIER' }, 'Choose tier all, on_demand, or preemptible.', 400);
      }
      const region = normalizeRentalRegion(url.searchParams.get('region') || '', vendor);
      if (region === null) {
        return instanceBindingError(res, { code: 'INVALID_REGION' }, 'Choose a valid Nebius or Vast Secure Cloud region.', 400);
      }
      const isQuick = url.searchParams.get('quick') === '1';
      if (!refresh && rentalOffersFresh(latestRentalOffers)) {
        return sendJson(res, 200, { ...filterOffersSnapshot(latestRentalOffers, { vendor, tier, region }), instancesRev, refreshing: Boolean(rentalOffersInflight) });
      }
      // Stale-while-revalidate: serve last known offers immediately when warm (or ?quick=1) and refresh in background.
      if (!process.env.NODE_TEST_CONTEXT && (isQuick || (!refresh && latestRentalOffers))) {
        void refreshRentalOffersSWR({ force: refresh });
        if (latestRentalOffers) {
          return sendJson(res, 200, {
            ...filterOffersSnapshot(latestRentalOffers, { vendor, tier, region }),
            stale: !rentalOffersFresh(latestRentalOffers),
            instancesRev,
            refreshing: Boolean(rentalOffersInflight),
          });
        }
        return sendJson(res, 200, {
          ok: true,
          roofLabel: RENTAL_ROOF_LABEL,
          vendors: [...RENTAL_VENDORS],
          source: 'loading',
          checkedAt: null,
          partial: true,
          refreshSeconds: 30,
          displayRefreshSeconds: 120,
          vendorStatus: {
            nebius: { ok: null, count: 0 },
            vast: { ok: null, count: 0, secureCloudOnly: true },
          },
          offers: [],
          instancesRev,
          refreshing: true,
        });
      }
      try {
        // Fetch unfiltered when possible so subsequent vendor/tier tab switches hit the 120s live cache with zero extra calls.
        const fetchFull = !region && vendor === 'all' && tier === 'all';
        const snapshot = await listRentalOffers(fetchFull ? {} : { vendor, tier, region });
        if (fetchFull) latestRentalOffers = snapshot;
        return sendJson(res, 200, snapshot);
      } catch (e) {
        return sendJson(res, 200, {
          ok: true,
          roofLabel: RENTAL_ROOF_LABEL,
          vendors: [...RENTAL_VENDORS],
          source: 'unavailable',
          checkedAt: null,
          partial: false,
          refreshSeconds: 30,
          displayRefreshSeconds: 120,
          vendorStatus: {
            nebius: { ok: false, count: 0, reason: e.message },
            vast: { ok: false, count: 0, secureCloudOnly: true, reason: e.message },
          },
          offers: [],
          error: e.message,
        });
      }
    }

    if ((req.method === 'GET' && pathname === '/api/instances/rentals/models') || (req.method === 'GET' && pathname === '/api/instances/managed/models')) {
      const vram = Number(url.searchParams.get('vram'));
      const ram = Number(url.searchParams.get('ram'));
      const vendorRaw = url.searchParams.get('vendor') ?? url.searchParams.get('provider') ?? 'nebius';
      const vendor = normalizeRentalVendor(vendorRaw, { allowAll: false }) || 'nebius';
      const cardIdParam = String(url.searchParams.get('cardId') || '').trim().toLowerCase();
      const gpuLabel = String(url.searchParams.get('gpuLabel') || '').trim();
      try {
        const models = await listManagedModels(Number.isInteger(vram) ? vram : null, {
          vendor,
          ...(Number.isInteger(ram) && ram > 0 ? { ramGb: ram } : {}),
          ...(gpuLabel ? { gpuLabel } : {}),
        });
        const catalog = resolveInstanceCatalog(stateDir);
        const cardId = cardIdParam || inferRentalCardId(gpuLabel, Number.isInteger(vram) ? vram : null, vendor === 'vast' ? 'vast' : '', vendor);
        const enriched = models.map((m) => {
          const matchedPresets = (Array.isArray(m.presets) && m.presets.length)
            ? m.presets.map((p) => (p.config ? p : canonicalPresetToCompat(p)))
            : getCanonicalPresetsForCardModel(cardId, m.tag, {
                vramGb: Number.isInteger(vram) ? vram : null,
                ramGb: Number.isInteger(ram) && ram > 0 ? ram : null,
                gpuLabel,
                vendor,
              }).map(canonicalPresetToCompat);
          return { ...m, cardId, presets: matchedPresets };
        });
        return sendJson(res, 200, { ok: true, roofLabel: RENTAL_ROOF_LABEL, vendor, cardId, models: enriched });
      } catch (e) {
        return instanceBindingError(res, { code: 'MANAGER_UNAVAILABLE' }, e.message, 503);
      }
    }

    if ((req.method === 'POST' && pathname === '/api/instances/rentals/quote') || (req.method === 'POST' && pathname === '/api/instances/nebius/quote')) {
      const body = await readJsonBody(req);
      if (hasForbiddenVastRelaxation(body)) {
        return instanceBindingError(res, { code: 'SECURE_CLOUD_REQUIRED' },
          'Vast.ai rentals strictly require Secure Cloud datacenter hosts (hosting_type == 1).', 400);
      }
      const invalid = rentalRequestError(body, { quote: true });
      if (invalid) return instanceBindingError(res, null, invalid, 400);
      try {
        const quote = await quoteRental(body);
        const catalog = resolveInstanceCatalog(stateDir);
        const est = estimateInstanceResources(rentalEstimatePayload(body, quote), catalog);
        return sendJson(res, 200, { ok: true, quote: { ...quote, estimate: est } });
      } catch (e) {
        return instanceBindingError(res, { code: 'QUOTE_UNAVAILABLE' }, e.message, 503);
      }
    }

    // Starts a paid rental. Only an explicit confirmation from the person
    // (typed word plus the live quoted rate they saw) reaches this route.
    if ((req.method === 'POST' && pathname === '/api/instances/rentals/rent') || (req.method === 'POST' && pathname === '/api/instances/nebius/rent')) {
      const body = await readJsonBody(req);
      if (hasForbiddenVastRelaxation(body)) {
        return instanceBindingError(res, { code: 'SECURE_CLOUD_REQUIRED' },
          'Vast.ai rentals strictly require Secure Cloud datacenter hosts (hosting_type == 1).', 400);
      }
      const invalid = rentalRequestError(body);
      if (invalid) return instanceBindingError(res, null, invalid, 400);
      try {
        return sendJson(res, 200, await startRental(body, { stateDir }));
      } catch (e) {
        return instanceBindingError(res, { code: 'RENT_FAILED' }, e.message, 503);
      }
    }

    if (req.method === 'GET' && pathname === '/api/instances/nebius/rentals') {
      try {
        return sendJson(res, 200, { ok: true, roofLabel: RENTAL_ROOF_LABEL, rentals: await listPendingRentals({ stateDir }) });
      } catch (e) {
        return instanceBindingError(res, { code: 'RENTALS_UNAVAILABLE' }, e.message, 503);
      }
    }

    // What to say before a rental is turned off. Reading it stops nothing.
    if (req.method === 'GET' && pathname === '/api/instances/rentals/stop') {
      try {
        return sendJson(res, 200, await rentalStopQuestion({ id: url.searchParams.get('id'), unit: url.searchParams.get('unit') }, { stateDir }));
      } catch (e) {
        return instanceBindingError(res, { code: 'STOP_FAILED' }, e.message, 409);
      }
    }

    // `deleteFiles: true` is the yes to that question. Without it nothing is stopped while files or money are at stake.
    if ((req.method === 'POST' && pathname === '/api/instances/rentals/stop') || (req.method === 'POST' && pathname === '/api/instances/managed/stop')) {
      const body = await readJsonBody(req);
      try {
        return sendJson(res, 200, await stopManagedRental({ id: body?.id, unit: body?.unit, deleteFiles: body?.deleteFiles }, { stateDir }));
      } catch (e) {
        return instanceBindingError(res, { code: e.code === 'CONFIRM_DELETE' ? e.code : 'STOP_FAILED' }, e.message, 409);
      }
    }

    if ((req.method === 'POST' && pathname === '/api/instances/rentals/join') || (req.method === 'POST' && pathname === '/api/instances/managed/join')) {
      const body = await readJsonBody(req);
      const invalid = instanceSettingsError(body);
      if (invalid) return instanceBindingError(res, null, invalid, 400);
      const leadAction = body?.leadId || body?.leadAction === 'bind' ? 'bind' : 'spawn';
      const location = gpuLeadWorkspace(body, leadAction);
      if (location?.error) return instanceBindingError(res, location, location.error);
      const targetLead = leadAction === 'bind' ? getState().leads.find((l) => l.id === body.leadId) : null;
      if (leadAction === 'bind' && !targetLead) return instanceBindingError(res, null, 'Choose a lead to connect.', 404);
      let record;
      try {
        record = await resolveManagedInstance(body?.id, body?.model);
      } catch (e) {
        return instanceBindingError(res, null, e.message);
      }
      const existingManaged = managedLeads(getState().leads, record.id).filter((l) => l.id !== targetLead?.id);
      if (body?.replace !== true && existingManaged.some((l) => l.te?.kind === 'orch' && l.te.gpu)) {
        return instanceBindingError(res, { code: 'INSTANCE_SLOTS_FULL' }, 'This GPU runs TE Orch (1 attached window max; agents share its slots inside that window). Choose another GPU.', 409);
      }
      if (body?.replace !== true && body?.teOrch === true && existingManaged.length > 0) {
        return instanceBindingError(res, { code: 'INSTANCE_SLOTS_FULL' }, 'TE Orch needs the whole GPU to itself. Disconnect other leads first or choose another GPU.', 409);
      }
      const leaving = await leaveRental(res, targetLead, body, record.id);
      if (leaving.error) return instanceBindingError(res, leaving);
      const leadInstance = normalizeLeadModelInstance({
        target: 'managed',
        managedId: record.id,
        vendor: record.vendor,
        provider: record.provider,
        secureCloud: record.secureCloud,
        region: record.region,
        tier: record.tier,
        presetId: record.presetId,
        engine: record.engine,
        model: record.model,
        gpu: record.gpu,
        endpointUrl: record.endpointUrl,
        tools: record.tools,
        instanceSlots: body?.teOrch === true ? 1 : (body.instanceSlots ?? record.instanceSlots ?? 1),
        ctx: body.ctx ?? record.ctx,
        outputLimit: body.outputLimit ?? record.outputLimit,
        maxConcurrentSubagents: body.subagents ?? record.settings?.subagents,
        depth: body.depth ?? record.settings?.depth,
        updatedAt: nowIso(),
      });
      const result = await commitGpuLead({
        body, leadAction, targetLead, leadInstance,
        summaryLine: withoutALead(record),
        runner: loadInstanceRunnerConfig(stateDir),
      });
      if (!result.ok) return instanceBindingError(res, result, 'Could not connect this lead.');
      saveState();
      const snap = fullSnapshot();
      broadcast('state', snap);
      return sendJson(res, 200, {
        ok: true, attached: true, leadAction, lead: publicLead(result.lead),
        leadId: result.lead.id, leadInstance, managedId: record.id, vendor: record.vendor, state: snap,
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/hpcc/launch') {
      const body = await readJsonBody(req);
      const invalid = instanceSettingsError(body);
      if (invalid) return instanceBindingError(res, null, invalid, 400);
      const rawAction = String(body?.leadAction || '').trim().toLowerCase();
      const leadAction = ['spawn', 'bind', 'warm'].includes(rawAction)
        ? rawAction
        : (body?.spawnLead === true || body?.newLead === true ? 'spawn' : (body?.warmOnly === true ? 'warm' : 'spawn'));
      const location = gpuLeadWorkspace(body, leadAction);
      if (location?.error) return instanceBindingError(res, location, location.error);
      const targetLead = leadAction === 'bind' ? getState().leads.find((l) => l.id === body.leadId) : null;
      if (leadAction === 'bind' && !targetLead) return instanceBindingError(res, null, 'Choose a lead to connect.', 404);
      const requestedSlot = Math.max(1, Number(body?.slot || 1));
      let activeRentals = [];
      let pendingRentals = [];
      try { activeRentals = await listManagedInstances(getState().leads); } catch {}
      try { pendingRentals = await listPendingRentals({ stateDir }); } catch {}
      const hpccSlots = buildHpccSlots(activeRentals, pendingRentals);
      const existingSlot = hpccSlots.find((s) => s.slot === requestedSlot) || null;
      if (existingSlot?.active && existingSlot.managedId && body?.replace !== true) {
        if (existingSlot.teOrch && existingSlot.boundCount >= 1) {
          return instanceBindingError(res, { code: 'INSTANCE_SLOTS_FULL' }, 'This HPCC GPU runs TE Orch (1 attached window max). Choose another HPCC slot or pass replace=true.', 409);
        }
        if (body?.teOrch === true && existingSlot.boundCount > 0) {
          return instanceBindingError(res, { code: 'INSTANCE_SLOTS_FULL' }, 'TE Orch needs the whole GPU to itself. Disconnect other leads first or choose another GPU.', 409);
        }
        if (!existingSlot.ready && body?.launchNew !== true) {
          return sendJson(res, 202, { ok: true, starting: true, slot: requestedSlot, managedId: existingSlot.managedId, summary: `HPCC ${requestedSlot} is already starting.` });
        }
        if (existingSlot.ready && body?.launchNew !== true) {
          const record = await resolveManagedInstance(existingSlot.managedId, body?.model || '');
          const leadInstance = normalizeLeadModelInstance({
            target: 'managed', managedId: record.id, vendor: 'hpcc', provider: 'hpcc',
            region: record.region, engine: record.engine, model: record.model, gpu: record.gpu,
            endpointUrl: record.endpointUrl, tools: true,
            instanceSlots: body?.teOrch === true ? 1 : (body.instanceSlots ?? record.instanceSlots ?? 1),
            ctx: body.ctx ?? record.ctx, updatedAt: nowIso(),
          });
          const result = await commitGpuLead({ body, leadAction, targetLead, leadInstance, summaryLine: withoutALead(record), runner: loadInstanceRunnerConfig(stateDir) });
          if (!result.ok) return instanceBindingError(res, result, 'Could not connect this lead to HPCC.');
          saveState();
          const snap = fullSnapshot();
          broadcast('state', snap);
          return sendJson(res, 200, { ok: true, attached: true, reused: true, slot: requestedSlot, leadAction, lead: publicLead(result.lead), leadId: result.lead.id, leadInstance, managedId: record.id, vendor: 'hpcc', state: snap });
        }
      }
      let started;
      try {
        started = await launchHpccInstance(body);
      } catch (e) {
        return instanceBindingError(res, { code: 'HPCC_LAUNCH_FAILED' }, e.message || 'Could not launch HPCC GPU.', 409);
      }
      if (leadAction === 'warm') {
        return sendJson(res, 200, { ok: true, launched: true, warming: true, slot: requestedSlot, managedId: started.id, slurmJobId: started.slurm_job_id || null, hpcc: started });
      }
      const deadline = Date.now() + Math.min(300_000, Math.max(15_000, Number(body?.waitTimeoutMs) || 180_000));
      let record = null;
      while (Date.now() < deadline) {
        try {
          record = await resolveManagedInstance(started.id, '');
          if (record?.ready) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 3000));
      }
      if (!record?.ready) {
        return sendJson(res, 202, { ok: true, launched: true, starting: true, slot: requestedSlot, managedId: started.id, slurmJobId: started.slurm_job_id || null, summary: `HPCC ${requestedSlot} submitted (SLURM ${started.slurm_job_id || started.id}); still starting in Agent Launcher.` });
      }
      const leadInstance = normalizeLeadModelInstance({
        target: 'managed', managedId: record.id, vendor: 'hpcc', provider: 'hpcc',
        region: record.region, engine: record.engine, model: record.model, gpu: record.gpu,
        endpointUrl: record.endpointUrl, tools: true,
        instanceSlots: body?.teOrch === true ? 1 : (body.instanceSlots ?? record.instanceSlots ?? 1),
        ctx: body.ctx ?? record.ctx, updatedAt: nowIso(),
      });
      const result = await commitGpuLead({ body, leadAction, targetLead, leadInstance, summaryLine: withoutALead(record), runner: loadInstanceRunnerConfig(stateDir) });
      if (!result.ok) return instanceBindingError(res, result, 'HPCC GPU started, but could not attach lead.');
      saveState();
      const snap = fullSnapshot();
      broadcast('state', snap);
      return sendJson(res, 200, { ok: true, launched: true, attached: true, slot: requestedSlot, leadAction, lead: publicLead(result.lead), leadId: result.lead.id, leadInstance, managedId: record.id, vendor: 'hpcc', state: snap });
    }

    if (req.method === 'POST' && pathname === '/api/instances/hpcc/stop') {
      const body = await readJsonBody(req);
      try {
        const stopped = await stopHpccInstance(body?.id);
        return sendJson(res, 200, { ok: true, stopped: true, ...stopped });
      } catch (e) {
        return instanceBindingError(res, null, e.message || 'Could not stop HPCC GPU.', 400);
      }
    }

    if (req.method === 'POST' && pathname === '/api/instances/hpcc/evict') {
      const body = await readJsonBody(req);
      try {
        const evicted = await evictHpccJob({ slurmJobId: body?.slurmJobId || body?.jobId || null, id: body?.id || body?.managedId || null });
        return sendJson(res, 200, { ok: true, evicted: true, ...evicted });
      } catch (e) {
        return instanceBindingError(res, null, e.message || 'Could not evict HPCC GPU job.', 400);
      }
    }

    if (req.method === 'POST' && pathname === '/api/instances/tools') {
      const body = await readJsonBody(req);
      const lead = getState().leads.find((l) => l.id === body?.leadId && !l.twinOf && !l.archived);
      const binding = lead?.modelInstance;
      if (!binding || binding.detached) return instanceBindingError(res, null, 'First connect this lead to a GPU in Agent Launcher.');
      const edit = Object.hasOwn(body, 'mode');
      if (edit && !validToolMode(body.mode)) {
        return instanceBindingError(res, { code: 'INVALID_TOOL_MODE' }, 'Choose off, on, full or an installed tool set.', 400);
      }
      const workspace = lead.workspace, workspaceId = lead.workspaceId;
      const choice = await instanceTools(lead, edit ? body.mode : undefined);
      if (lead.modelInstance !== binding || lead.workspace !== workspace || lead.workspaceId !== workspaceId
          || !getState().leads.includes(lead) || changingBindings.has(lead.id)) {
        return instanceBindingError(res, { code: 'INSTANCE_BINDING_CHANGED' }, 'The GPU lead changed. Check /tools again.');
      }
      if (edit && (!choice.modes.includes(body.mode) || (extendedToolMode(body.mode) && !choice.spec))) {
        return instanceBindingError(res, { code: 'TOOL_MODE_UNAVAILABLE' },
          choice.notice || 'This tool set is unavailable. Use /tools to view installed choices.');
      }
      if (edit) {
        lead.modelInstance = normalizeLeadModelInstance({ ...binding, toolsMode: body.mode, updatedAt: nowIso() });
        saveState();
        broadcast('state');
      }
      const mode = instanceToolMode(lead.modelInstance);
      const effective = extendedToolMode(mode) && !choice.spec ? 'on' : mode;
      return sendJson(res, 200, {
        ok: true, leadId: lead.id, mode, effective, modes: choice.modes, nextTurn: edit && activeRuns.has(lead.id),
        ...(choice.notice ? { notice: choice.notice } : {}),
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/limit') {
      const body = await readJsonBody(req);
      const lead = getState().leads.find((l) => l.id === body?.leadId);
      const current = normalizeLeadModelInstance(lead?.modelInstance);
      if (!current || current.detached) return instanceBindingError(res, null, 'First connect this lead to a GPU in Agent Launcher.');
      const preset = resolveAnyPreset(current.presetId, resolveInstanceCatalog(stateDir));
      const auto = body.outputLimit === 'auto';
      const limit = auto ? (preset?.config?.outputLimit || INSTANCE_OUTPUT_LIMIT) : parseInstanceTokens(body.outputLimit);
      if (!limit) return instanceBindingError(res, null, 'Use a whole token count such as 16K, or auto.', 400);
      lead.modelInstance = normalizeLeadModelInstance({ ...current, outputLimit: limit, outputOverride: !auto, updatedAt: nowIso() });
      saveState();
      const snap = fullSnapshot();
      broadcast('state', snap);
      return sendJson(res, 200, { ok: true, leadId: lead.id, outputLimit: limit, state: snap });
    }

    if (req.method === 'GET' && pathname === '/api/instances/presets') {
      const cardId = String(url.searchParams.get('cardId') || url.searchParams.get('card') || 'desktop').trim().toLowerCase();
      const modelId = String(url.searchParams.get('model') || url.searchParams.get('modelFamily') || CATALOG_DEFAULT_MODEL_FAMILY).trim();
      const vram = Number(url.searchParams.get('vram'));
      const ram = Number(url.searchParams.get('ram'));
      const vendor = String(url.searchParams.get('vendor') || '').trim().toLowerCase();
      const gpuLabel = String(url.searchParams.get('gpuLabel') || '').trim();
      const list = getCanonicalPresetsForCardModel(cardId, modelId, {
        ...(Number.isFinite(vram) && vram > 0 ? { vramGb: vram } : {}),
        ...(Number.isFinite(ram) && ram > 0 ? { ramGb: ram } : {}),
        ...(vendor ? { vendor } : {}),
        ...(gpuLabel ? { gpuLabel } : {}),
      }).map(canonicalPresetToCompat).map(withLaunchCheck);
      return sendJson(res, 200, { ok: true, cardId, modelId, count: list.length, presets: list });
    }

    // What the GPUs run now and how many slots are taken, for the list of models. The servers say it themselves.
    if (req.method === 'GET' && pathname === '/api/instances/running') {
      const isQuick = url.searchParams.get('quick') === '1';
      const isRefresh = url.searchParams.get('refresh') === '1';
      const runner = loadInstanceRunnerConfig(stateDir);
      const waitMs = isQuick ? 0 : (process.env.NODE_TEST_CONTEXT ? 1500 : (runnerCache.at && managedCache.at && !isRefresh ? 0 : 1200));
      const [runnerStatus, managedRes] = await Promise.all([
        runner.configured ? refreshRunnerStatusSWR({ force: isRefresh, waitMs, runner }) : null,
        refreshManagedInstancesSWR({ force: isRefresh, waitMs }),
      ]);
      const pool = mergeBoundLeadsIntoPool(normalizeRunnerSlots(runnerStatus, runner), getState().leads, {
        customProviders: getCustomProviders(), desktopEndpointUrl: runner.desktopBaseUrl,
      });
      const running = await runningGpus.list({
        pool,
        rentals: managedRes.raw?.length ? managedRes.raw : (managedRes.instances || []),
        waitMs: isQuick ? 0 : 1500,
      });
      return sendJson(res, 200, { ok: true, running, instancesRev, refreshing: isInstancesRefreshing() });
    }

    if ((req.method === 'GET' && pathname === '/api/instances/pool') || (req.method === 'GET' && pathname === '/api/instances/catalog')) {
      const isPool = pathname === '/api/instances/pool';
      const isCompact = url.searchParams.get('compact') === '1';
      const isSlim = url.searchParams.get('slim') === '1';
      const isQuick = url.searchParams.get('quick') === '1';
      const isRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      const reqLeadId = String(url.searchParams.get('leadId') || '').trim();
      const leadRow = reqLeadId ? getState().leads.find((l) => l.id === reqLeadId) : null;
      const leadInstance = normalizeLeadModelInstance(leadRow?.modelInstance);
      const runner = loadInstanceRunnerConfig(stateDir);
      const includeRentals = (isPool || isQuick)
        ? url.searchParams.get('includeRentals') !== '0'
        : url.searchParams.get('includeRentals') === '1';

      let runnerStatus = null;
      let activeRentals = [];
      let pendingRentals = [];
      let rentalsError = '';

      if (isQuick) {
        // Instant cached snapshot (< 15 ms) + deduplicated parallel background SWR refresh.
        const [rStat, mRes, pRes] = await Promise.all([
          runner.configured ? refreshRunnerStatusSWR({ force: isRefresh, waitMs: 0, runner }) : null,
          includeRentals ? refreshManagedInstancesSWR({ force: isRefresh, waitMs: 0 }) : Promise.resolve({ instances: [], error: '' }),
          includeRentals ? refreshPendingRentalsSWR({ force: isRefresh, waitMs: 0 }) : Promise.resolve([]),
        ]);
        runnerStatus = rStat;
        activeRentals = mRes.instances || [];
        rentalsError = mRes.error || '';
        pendingRentals = pRes || [];
      } else if (!process.env.NODE_TEST_CONTEXT && !isRefresh && (runnerCache.at > 0 || !runner.configured)) {
        // Live warm path: serve cached snapshot in parallel with bounded wait + background refresh.
        const [rStat, mRes, pRes] = await Promise.all([
          runner.configured ? refreshRunnerStatusSWR({ force: false, waitMs: 0, runner }) : null,
          includeRentals ? refreshManagedInstancesSWR({ force: false, waitMs: managedCache.at ? 0 : 1200 }) : Promise.resolve({ instances: [], error: '' }),
          includeRentals ? refreshPendingRentalsSWR({ force: false, waitMs: pendingCache.at ? 0 : 800 }) : Promise.resolve([]),
        ]);
        runnerStatus = rStat;
        activeRentals = mRes.instances || [];
        rentalsError = mRes.error || '';
        pendingRentals = pRes || [];
      } else {
        // Cold / forced / test path: run all external probes IN PARALLEL instead of sequentially.
        const sampledAt = Date.now();
        const runnerTask = runner.configured
          ? invokeInstanceRunner(stateDir, ['status'], { timeoutMs: process.env.NODE_TEST_CONTEXT ? 40_000 : 14_000 })
              .then((status) => {
                if (status?.colab_auth && status.colab_pricing?.source !== 'colab_ccu') {
                  status.colab_pricing = pricingFromActiveAccount(status, sampledAt);
                }
                if (status) {
                  runnerCache.value = status;
                  runnerCache.key = stableInstanceSig(status);
                  runnerCache.at = Date.now();
                  updateLatestCloudAccount(status, { broadcastChange: true });
                }
                return status;
              })
          : Promise.resolve(null);
        const rentalsTask = includeRentals
          ? listManagedInstances(getState().leads, { includeEndpointUrl: true })
              .then((raw) => enrichManagedReadings(raw, { waitMs: 1200 }))
              .then((list) => {
                managedCache.value = list;
                managedCache.key = stableInstanceSig(list);
                managedCache.error = '';
                managedCache.at = Date.now();
                return { instances: list, error: '' };
              })
              .catch((e) => ({ instances: [], error: e.message }))
          : Promise.resolve({ instances: [], error: '' });
        const pendingTask = includeRentals
          ? listPendingRentals({ stateDir })
              .then((list) => {
                pendingCache.value = list;
                pendingCache.key = JSON.stringify(list);
                pendingCache.at = Date.now();
                return list;
              })
              .catch(() => [])
          : Promise.resolve([]);
        const [rStat, mOut, pOut] = await Promise.all([runnerTask, rentalsTask, pendingTask]);
        runnerStatus = rStat;
        activeRentals = mOut.instances;
        rentalsError = mOut.error;
        pendingRentals = pOut;
      }

      const basePool = mergeBoundLeadsIntoPool(normalizeRunnerSlots(runnerStatus, runner), getState().leads, {
        customProviders: typeof getCustomProviders === 'function' ? getCustomProviders() : [],
        desktopEndpointUrl: runner.desktopBaseUrl,
      });
      const pool = isQuick
        ? await runningGpus.ask(basePool, { waitMs: 0, maxAgeMs: 30_000 })
        : await runningGpus.ask(basePool, { waitMs: 1200, maxAgeMs: 3000 });
      if (isQuick) {
        kickBackgroundGpuAsk(mergeBoundLeadsIntoPool(normalizeRunnerSlots(runnerStatus, runner), getState().leads, {
          customProviders: typeof getCustomProviders === 'function' ? getCustomProviders() : [],
          desktopEndpointUrl: runner.desktopBaseUrl,
        }));
      }
      await ensurePresetChecks([], { waitMs: (isQuick || !process.env.NODE_TEST_CONTEXT) ? 0 : 20_000 });
      const { key: catalogKey, catalog, checkedLists, launchChecks } = getCachedCatalogBundle(runnerStatus);
      const resolvedInst = normalizeInstanceState(getState().modelInstance, catalog);
      if (instancePricingFresh(pool.pricing)) latestLivePricing = pool.pricing;
      const activePricing = instancePricingFresh(pool.pricing) ? pool.pricing
        : (instancePricingFresh(latestLivePricing) && (!runnerStatus || runnerStatus?.colab_auth?.profile === latestLivePricing.activeAccount)
            ? latestLivePricing : extractLivePricing({ targets: {} }));
      const pricingWithMeasured = withMeasured(activePricing);
      const launchProg = publicLaunchProgress(runnerStatus);
      const digest = buildPoolDigest({
        desktop: pool.desktop,
        slots: pool.slots,
        activeRentals,
        pendingRentals,
        pricing: pricingWithMeasured,
        launchProgress: launchProg,
      });
      const hpccSlots = buildHpccSlots(activeRentals, pendingRentals, {
        leads: getState().leads,
        stateDir,
        forceProbe: isRefresh,
        onHpccUpdated: () => bumpInstancesRev('hpcc'),
      });
      const refreshingNow = isInstancesRefreshing();
      const poolRespCacheKey = (isQuick && !isRefresh && !res?._teharnessWarning)
        ? JSON.stringify([
            instancesRev,
            isSlim ? 1 : 0,
            isCompact ? 1 : 0,
            includeRentals ? 1 : 0,
            catalogKey,
            digest,
            refreshingNow ? 1 : 0,
            rentalsError || '',
            latestRentalOffers?.checkedAt || null,
            resolvedInst,
            leadInstance || null,
            hpccSlots,
            pool.desktop?.boundLeads?.length || 0,
            latestCloudAccount?.email || null,
            latestCloudAccountsList?.length || 0,
          ])
        : '';
      if (poolRespCacheKey && poolQuickCache && poolQuickCache.key === poolRespCacheKey) {
        const useGz = Boolean(res._teAcceptsGzip && poolQuickCache.gzBuf);
        const outBuf = useGz ? poolQuickCache.gzBuf : poolQuickCache.rawBuf;
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(outBuf.length),
          'cache-control': 'no-store',
        };
        if (useGz) {
          headers['content-encoding'] = 'gzip';
          headers.vary = 'Accept-Encoding';
        }
        res.writeHead(200, headers);
        return res.end(outBuf);
      }

      const desktopTargetSpec = catalog.targetsById?.desktop || TARGET_BY_ID.desktop;
      const yourGpus = {
        local: [{
          ...pool.desktop,
          cardId: 'desktop',
          kind: 'local',
          label: pool.desktop.gpuLive || desktopTargetSpec?.title || 'Local GPU',
          vramGb: Math.round(desktopTargetSpec?.vramGib || 16),
          ramGb: Math.round(desktopTargetSpec?.ramGib || 31),
        }],
        colab: {
          configured: Boolean(runner.configured),
          accountLabel: runner.accountLabel || null,
          account: latestCloudAccount,
          accounts: latestCloudAccountsList,
          pricing: pricingWithMeasured,
          slots: COLAB_SLOT_NUMS.map((n) => pool.slots[n]),
        },
      };
      const rentalsSummary = {
        roofLabel: RENTAL_ROOF_LABEL,
        vendors: [...RENTAL_VENDORS],
        vendorStatus: latestRentalOffers?.vendorStatus || {
          nebius: { ok: null, count: 0 },
          vast: { ok: null, count: 0, secureCloudOnly: true },
        },
        offersFresh: rentalOffersFresh(latestRentalOffers),
        offersCheckedAt: latestRentalOffers?.checkedAt || null,
        active: activeRentals,
        pending: pendingRentals,
        hpccSlots,
        ...(rentalsError ? { error: rentalsError } : {}),
      };
      const choices = {
        ctx: CTX_CHOICES,
        ctxOptions: EXTENDED_CTX_OPTIONS,
        kvTypes: KV_TYPES,
        comp: COMP_CHOICES,
        depth: DEPTH_CHOICES,
        idle: IDLE_CHOICES,
        slots: COLAB_SLOTS,
      };

      const payload = {
        ok: true,
        customCatalogApplied: catalog.customCatalogApplied,
        digest,
        instancesRev,
        refreshedAt: instancesUpdatedAt,
        refreshing: refreshingNow,
        yourGpus,
        rentals: rentalsSummary,
        catalog: {
          schemaVersion: catalog.schemaVersion || 1,
          models: Object.values(catalog.modelFamilies || MODEL_FAMILIES),
          modelFamilies: catalog.modelFamilies || MODEL_FAMILIES,
          cards: catalog.cards || catalog.targets,
          engines: catalog.engines || ['gguf', 'llamacpp', 'vllm', 'ollama'],
          ...(isCompact ? {} : { presetsByCardModel: checkedLists.presetsByCardModel || {} }),
          customLadders: {
            ...choices,
            defaultIdleCloudMin: 15,
            defaultIdleLocalMin: 0,
            defaultOutputLimit: INSTANCE_OUTPUT_LIMIT,
          },
          launchChecks,
        },
        models: catalog.models,
        modelFamilies: catalog.modelFamilies || MODEL_FAMILIES,
        pleQuants: catalog.pleQuants || FLASH_NEXT_PLE_QUANTS,
        quantsByFamily: catalog.quantsByFamily || {
          [QWEN4_MODEL_FAMILY]: MODEL_INSTANCE_QUANTS,
          [QWEN4_BASE_MODEL_FAMILY]: MODEL_INSTANCE_QUANTS,
          [FLASH_NEXT_MODEL_FAMILY]: FLASH_NEXT_QUANTS,
          [DEEPSEEK41_MODEL_FAMILY]: DEEPSEEK41_QUANTS,
        },
        validInstanceSlots: catalog.validInstanceSlots || VALID_INSTANCE_SLOTS,
        targets: catalog.targets,
        quants: catalog.quants,
        ...(isSlim ? {} : {
          catalogPresets: checkedLists.catalogPresets,
          launchChecks,
        }),
        ...(isCompact || isSlim ? {} : {
          presetsByTarget: checkedLists.presetsByTarget,
          presets: checkedLists.presets,
          catalogPresetsByKey: checkedLists.catalogPresetsByKey || INSTANCE_MANAGER_PRESETS_BY_KEY,
        }),
        choices,
        desktop: pool.desktop,
        slots: pool.slots,
        community: pool.community,
        pricing: pricingWithMeasured,
        instance: resolvedInst,
        ...(leadInstance ? { leadInstance } : {}),
        estimate: estimateInstanceResources(resolvedInst, catalog),
        launchProgress: launchProg,
        runner: {
          configured: Boolean(runner.configured),
          accountLabel: runner.accountLabel || null,
          status: runnerStatus,
        },
      };
      if (poolRespCacheKey) {
        const rawBuf = Buffer.from(scrubWorkerRunTokens(JSON.stringify(payload)), 'utf8');
        let gzBuf = null;
        if (rawBuf.length >= 2048) {
          try {
            const gz = gzipPoolSync(rawBuf, { level: 1 });
            if (gz.length < rawBuf.length) gzBuf = gz;
          } catch {}
        }
        poolQuickCache = { key: poolRespCacheKey, rawBuf, gzBuf };
        const useGz = Boolean(res._teAcceptsGzip && gzBuf);
        const outBuf = useGz ? gzBuf : rawBuf;
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(outBuf.length),
          'cache-control': 'no-store',
        };
        if (useGz) {
          headers['content-encoding'] = 'gzip';
          headers.vary = 'Accept-Encoding';
        }
        res.writeHead(200, headers);
        return res.end(outBuf);
      }
      return sendJson(res, 200, payload);
    }

    if (req.method === 'GET' && pathname === '/api/instances/pricing') {
      const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured) {
        const fallback = extractLivePricing({ targets: {} });
        return sendJson(res, 200, {
          ok: true,
          configured: false,
          pricing: withMeasured(fallback),
          message: 'Connect a GPU runner to see Colab usage.',
        });
      }
      if (!refresh && instancePricingFresh(latestLivePricing)) {
        return sendJson(res, 200, { ok: true, configured: true, pricing: withMeasured(latestLivePricing) });
      }
      const sampledAt = Date.now();
      // Prefer a verified live colab_ccu refresh when the runner provides it,
      // falling back to account-status for runners that only expose active account usage.
      const rawPr = await invokeInstanceRunner(stateDir, ['pricing', '--refresh'], { timeoutMs: 35_000 });
      let out = null;
      const usage = (rawPr?.ok !== false && rawPr?.source === 'colab_ccu')
        ? rawPr
        : ((out = await invokeInstanceRunner(stateDir, ['account-status'], { timeoutMs: 38_000 })),
          (out?.ok && out.profile ? pricingFromActiveAccount(out, sampledAt) : rawPr));
      if (usage?.ok !== false) {
        latestLivePricing = withMeasured(extractLivePricing(usage) || extractLivePricing({ targets: {} }));
        return sendJson(res, 200, { ok: true, configured: true, pricing: latestLivePricing });
      }
      const fallback = extractLivePricing({ targets: {} });
      return sendJson(res, 200, {
        ok: true,
        configured: true,
        stale: true,
        pricing: withMeasured(fallback),
        error: out?.error || 'Live Colab usage is unavailable.',
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/estimate') {
      const body = await readJsonBody(req);
      const catalog = resolveInstanceCatalog(stateDir);
      const rawPid = typeof body?.presetId === 'string' ? body.presetId.trim().toLowerCase()
        : (typeof body?.preset === 'string' ? body.preset.trim().toLowerCase() : '');
      const seedPreset = rawPid ? resolveAnyPreset(rawPid, catalog) : null;
      const mergedInput = seedPreset ? { ...seedPreset.config, ...(body || {}), presetId: seedPreset.id } : (body || {});
      const targetKey = String(mergedInput.target || mergedInput.cardId || '').toLowerCase();
      if (TARGET_BY_ID[targetKey]) {
        try { await checkLaunchConfig(normalizeInstanceState(mergedInput, catalog)); } catch {}
      }
      const estimate = estimateInstanceResources(mergedInput, catalog);
      return sendJson(res, 200, { ok: true, estimate });
    }

    if (req.method === 'GET' && pathname === '/api/instances/accounts') {
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured) {
        return sendJson(res, 200, {
          ok: true,
          configured: false,
          mode: null,
          effective_profile: null,
          accounts: [],
          message: 'Cloud instance runner not configured in stateDir/instance-runner.json.',
        });
      }
      const fresh = url.searchParams.get('fresh') === '1' || url.searchParams.get('refresh') === '1';
      const age = Date.now() - latestAccountStatusAt;
      if (!fresh && latestAccountStatus && (age < ACCOUNT_STATUS_MAX_AGE_MS || !process.env.NODE_TEST_CONTEXT)) {
        if (age >= ACCOUNT_STATUS_FRESH_MS) void refreshAccountStatus().catch(() => {});
        return sendJson(res, 200, {
          configured: true, ...latestAccountStatus,
          cached: true, cachedAgeSeconds: Math.round(age / 1000), refreshing: Boolean(accountStatusInflight),
        });
      }
      if (!fresh && !process.env.NODE_TEST_CONTEXT) {
        void refreshAccountStatus().catch(() => {});
        return sendJson(res, 200, {
          ok: true,
          configured: true,
          mode: latestCloudAccount?.mode || null,
          effective_profile: latestCloudAccount?.profile || null,
          accounts: Array.isArray(latestCloudAccountsList) ? latestCloudAccountsList : [],
          cached: true,
          refreshing: true,
        });
      }
      const out = await refreshAccountStatus();
      return sendJson(res, out?.ok ? 200 : 502, { configured: true, ...out });
    }

    if (req.method === 'POST' && pathname === '/api/instances/accounts/use') {
      const body = await readJsonBody(req);
      const profile = typeof body?.profile === 'string' ? body.profile.trim().toLowerCase() : '';
      if (!isValidCloudProfileKey(profile)) {
        return sendJson(res, 400, {
          ok: false,
          code: 'INVALID_PROFILE',
          error: 'Invalid profile key (expected 1-32 chars: a-z, 0-9, _, -).',
        });
      }
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured) {
        return sendJson(res, 400, {
          ok: false,
          code: 'RUNNER_UNCONFIGURED',
          error: 'Cloud instance runner not configured in stateDir/instance-runner.json.',
        });
      }
      const out = await invokeInstanceRunner(stateDir, ['account-use', profile], { timeoutMs: 35_000 });
      if (out?.ok) {
        latestAccountStatus = out;
        latestAccountStatusAt = Date.now();
        updateLatestCloudAccount(out, { forceBroadcast: true });
        latestLivePricing = null;
      }
      return sendJson(res, out?.ok ? 200 : 502, { configured: true, ...out });
    }

    if (req.method === 'POST' && pathname === '/api/instances/accounts/free') {
      const body = await readJsonBody(req);
      const profile = typeof body?.profile === 'string' ? body.profile.trim().toLowerCase() : '';
      if (!isValidCloudProfileKey(profile) || profile === 'auto') {
        return sendJson(res, 400, {
          ok: false,
          code: 'INVALID_PROFILE',
          error: 'Invalid concrete account profile key for free-slot.',
        });
      }
      const session = typeof body?.session === 'string' ? body.session.trim() : '';
      if (session && !isValidCloudSessionName(session)) {
        return sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SESSION',
          error: 'Invalid session name.',
        });
      }
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured) {
        return sendJson(res, 400, {
          ok: false,
          code: 'RUNNER_UNCONFIGURED',
          error: 'Cloud instance runner not configured in stateDir/instance-runner.json.',
        });
      }
      const args = session ? ['account-free', profile, session] : ['account-free', profile];
      const out = await invokeInstanceRunner(stateDir, args, { timeoutMs: 45_000 });
      if (out?.ok) { latestAccountStatusAt = 0; updateLatestCloudAccount(out, { forceBroadcast: true }); }
      return sendJson(res, out?.ok ? 200 : 502, { configured: true, ...out });
    }

    if (req.method === 'POST' && pathname === '/api/instances/oauth/start') {
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured) {
        return sendJson(res, 400, { ok: false, error: 'Cloud instance runner not configured in stateDir/instance-runner.json.' });
      }
      const out = await invokeInstanceRunner(stateDir, ['oauth-start'], { timeoutMs: 30_000 });
      return sendJson(res, out.ok ? 200 : 502, out);
    }

    if (req.method === 'POST' && pathname === '/api/instances/oauth/finish') {
      const body = await readJsonBody(req);
      const code = typeof body?.code === 'string' ? body.code.trim() : '';
      if (!code) return sendJson(res, 400, { ok: false, error: 'Missing authorization code.' });
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured) {
        return sendJson(res, 400, { ok: false, error: 'Cloud instance runner not configured.' });
      }
      const out = await invokeInstanceRunner(stateDir, ['oauth-finish', '--code-stdin'], {
        stdinText: `${code}\n`,
        timeoutMs: 45_000,
      });
      return sendJson(res, out.ok ? 200 : 502, out);
    }

    if (req.method === 'POST' && pathname === '/api/instances/launch') {
      const body = await readJsonBody(req);
      const rawAction = String(body?.leadAction || '').trim().toLowerCase();
      const leadAction = ['spawn', 'bind', 'warm'].includes(rawAction)
        ? rawAction
        : (body?.spawnLead === true || body?.newLead === true
            ? 'spawn'
            : (body?.warmOnly === true ? 'warm' : 'bind'));
      const reqLeadId = typeof body?.leadId === 'string' && body.leadId.trim() ? body.leadId.trim() : null;
      const targetLead = (leadAction === 'bind' && reqLeadId) ? getState().leads.find((l) => l.id === reqLeadId) : null;
      if (leadAction === 'bind' && reqLeadId && !targetLead) {
        return sendJson(res, 404, { ok: false, error: 'lead_not_found', message: `Lead "${reqLeadId}" not found.` });
      }
      const catalog = resolveInstanceCatalog(stateDir);
      const rawPid = typeof body?.presetId === 'string' ? body.presetId.trim().toLowerCase()
        : (typeof body?.preset === 'string' ? body.preset.trim().toLowerCase() : '');
      const seedPreset = rawPid ? resolveAnyPreset(rawPid, catalog) : null;
      if (rawPid && !seedPreset) return instanceBindingError(res, null, 'Unknown GPU preset.', 400);
      const invalid = instanceSettingsError(body);
      if (invalid) return instanceBindingError(res, null, invalid, 400);
      const location = gpuLeadWorkspace(body, leadAction);
      if (location?.error) return instanceBindingError(res, location, location.error);
      const nextCfg = instanceLaunchConfig(body, seedPreset, catalog);
      if (rawAction === 'bind' && !targetLead) return instanceBindingError(res, null, 'Choose a lead to connect.', 400);
      if (targetLead && activeRuns.has(targetLead.id)) return instanceBindingError(res, null, 'Wait for the current turn to finish before binding a GPU.');
      const requestedSlot = nextCfg.target === 'desktop'
        ? null
        : normalizeColabSlot(body?.slot ?? body?.colabSlot ?? nextCfg.slot);
      if (nextCfg.target !== 'desktop' && requestedSlot == null) return instanceBindingError(res, null, 'Choose Colab slot 1, 2, or auto.', 400);
      // A GPU that runs TE Orch is full: no launch replaces it unless the person asks for that in so many words.
      if (requestedSlot !== 'auto' && !body?.replace
          && boundInstanceLeads(requestedSlot || 0).some((l) => l.id !== targetLead?.id && l.te?.kind === 'orch' && l.te.gpu)) {
        return instanceBindingError(res, { code: 'INSTANCE_SLOTS_FULL' }, 'This GPU runs TE Orch, which takes the whole GPU. Choose another GPU.');
      }
      if (requestedSlot !== 'auto' && !body?.replace && (leadAction === 'spawn' || targetLead)) {
        const peers = boundInstanceLeads(requestedSlot || 0).filter((l) => l.id !== targetLead?.id);
        if (peers.length >= nextCfg.instanceSlots) {
          return instanceBindingError(res, { code: 'INSTANCE_SLOTS_FULL' }, 'All lead slots are in use. Increase lead slots or disconnect a lead.');
        }
      }
      try { await checkLaunchConfig(nextCfg); } catch {}
      const est = estimateInstanceResources(nextCfg, catalog);
      if (Array.isArray(est.missingFiles) && est.missingFiles.length > 0) {
        return sendJson(res, 400, {
          ok: false,
          code: 'MISSING_LAUNCH_FILES',
          error: `Missing required launch files: ${est.missingFiles.join(', ')}`,
          missingFiles: est.missingFiles,
          estimate: est,
        });
      }
      const leaving = await leaveRental(res, targetLead, body);
      if (leaving.error) return instanceBindingError(res, leaving);
      const runner = loadInstanceRunnerConfig(stateDir);
      let backendRes = null;
      let resolvedBaseUrl = nextCfg.baseUrl;
      let resolvedSlot = nextCfg.target === 'desktop' ? null : ((Number.isInteger(requestedSlot) && requestedSlot >= 1 && requestedSlot <= 8) ? requestedSlot : 1);
      let reusedAllocation = false;
      if (runner.configured) {
        if (activeInstanceLaunch) {
          return sendJson(res, 409, {
            ok: false,
            code: 'LAUNCH_IN_PROGRESS',
            error: 'A model instance launch is already in progress. Cancel it before starting another.',
            launchProgress: publicLaunchProgress(),
          });
        }
        const rArgs = buildInstanceRunnerLaunchArgs(nextCfg, {
          requestedSlot,
          body,
          forceMemory: est.riskLevel === 'very_likely_crash',
        });
        const launchObj = {
          target: nextCfg.target,
          slot: requestedSlot,
          presetId: nextCfg.presetId || null,
          stage: 'assigning',
          attempt: 1,
          waitSec: null,
          message: `Launching ${TARGET_BY_ID[nextCfg.target]?.shortTitle || nextCfg.target} (${MODEL_FAMILIES[nextCfg.modelFamily]?.short || nextCfg.modelFamily} · ${nextCfg.quant})…`,
          startedAt: nowIso(),
          updatedAt: nowIso(),
          abortCtrl: new AbortController(),
          child: null,
          cancelled: false,
        };
        activeInstanceLaunch = launchObj;
        try {
          backendRes = await invokeInstanceRunner(stateDir, rArgs, {
            timeoutMs: nextCfg.target === 'desktop' ? 240_000 : null,
            signal: launchObj.abortCtrl.signal,
            onChild: (child) => { launchObj.child = child; },
            onProgress: (p) => {
              if (activeInstanceLaunch !== launchObj || launchObj.cancelled) return;
              if (p.stage) launchObj.stage = p.stage;
              if (p.attempt !== null) launchObj.attempt = p.attempt;
              if (COLAB_SLOT_NUMS.includes(p.slot)) launchObj.slot = p.slot;
              launchObj.waitSec = p.waitSec;
              if (p.message) launchObj.message = p.message;
              launchObj.updatedAt = p.updatedAt || nowIso();
            },
          });
        } finally {
          if (activeInstanceLaunch === launchObj) activeInstanceLaunch = null;
        }
        if (launchObj.cancelled || backendRes?.cancelled || backendRes?.code === 'CANCELLED') {
          return sendJson(res, 200, {
            ok: false,
            cancelled: true,
            code: 'CANCELLED',
            message: 'Launch cancelled. Refresh the GPU pool to confirm release.',
            estimate: est,
          });
        }
        if (!backendRes?.ok) {
          return sendJson(res, backendRes?.code === 'COLAB_NEEDS_OAUTH' ? 401 : (backendRes?.code === 'ALL_SLOTS_FULL' ? 409 : 502), {
            ...backendRes,
            estimate: est,
          });
        }
        if (nextCfg.target !== 'desktop') {
          const bSlot = Number(backendRes?.slot);
          if ((Number.isInteger(bSlot) && bSlot >= 1 && bSlot <= 8)) {
            if (requestedSlot !== 'auto' && requestedSlot !== bSlot) {
              return instanceBindingError(res, null, 'The runner selected a different GPU slot. Refresh before connecting.');
            }
            resolvedSlot = bSlot;
          } else if (requestedSlot === 'auto') {
            return instanceBindingError(res, null, 'The runner did not confirm the selected slot. Refresh before connecting.');
          }
          if (backendRes.target && backendRes.target !== nextCfg.target) {
            return instanceBindingError(res, null, 'The runner selected a different GPU. Refresh before connecting.');
          }
        }
        reusedAllocation = Boolean(backendRes?.reusedAllocation ?? backendRes?.reused_allocation);
        const backendEndpoint = backendRes?.endpointUrl ?? backendRes?.endpoint_url;
        resolvedBaseUrl = (typeof backendEndpoint === 'string' && backendEndpoint.trim())
          ? backendEndpoint.trim()
          : (nextCfg.target === 'desktop'
              ? runner.desktopBaseUrl
              : colabSlotUrl(runner, resolvedSlot));
        if (backendRes.gpu_live) nextCfg.gpuLive = String(backendRes.gpu_live);
      } else if (nextCfg.target !== 'desktop') {
        return sendJson(res, 400, {
          ok: false,
          code: 'RUNNER_UNCONFIGURED',
          error: 'Cloud GPU launch requires <stateDir>/instance-runner.json. Local Desktop settings can be applied directly.',
          estimate: est,
        });
      } else {
        resolvedBaseUrl = resolvedBaseUrl || DEFAULT_DESKTOP_URL;
      }
      nextCfg.baseUrl = resolvedBaseUrl || null;
      if (nextCfg.target !== 'desktop') nextCfg.slot = resolvedSlot;
      nextCfg.updatedAt = nowIso();
      const effectiveCompCtx = nextCfg.instanceSlots > 1 ? nextCfg.perInstanceCtx : nextCfg.ctx;
      const builtLeadInstance = normalizeLeadModelInstance({
        target: nextCfg.target,
        slot: nextCfg.target === 'desktop' ? null : resolvedSlot,
        endpointUrl: resolvedBaseUrl,
        modelFamily: nextCfg.modelFamily,
        model: nextCfg.model,
        pleQuant: nextCfg.pleQuant,
        instanceSlots: nextCfg.instanceSlots,
        slots: nextCfg.slots, idleTimeout: nextCfg.idleTimeout, outputLimit: nextCfg.outputLimit,
        perInstanceCtx: nextCfg.perInstanceCtx,
        presetId: nextCfg.presetId || null,
        ctx: nextCfg.ctx,
        quant: nextCfg.quant,
        maxConcurrentSubagents: nextCfg.subagents,
        ...(body?.parentCompOverride
          ? { parentCompOverride: true, parentComp: nextCfg.parentComp }
          : { compactThresholdChars: computeCompactThresholdChars(effectiveCompCtx, body?.customCompactPct) }),
        ...(body?.customCompactPct !== undefined ? { customCompactPct: body.customCompactPct } : {}),
        depth: nextCfg.depth,
        reusedAllocation,
        updatedAt: nextCfg.updatedAt,
      }, catalog);

      let resultLead = null;
      let leadInstance = null;
      const slotTag = nextCfg.target === 'desktop' ? 'Desktop' : `Slot ${resolvedSlot}${reusedAllocation ? ' ⚡reused' : ''}`;
      const formattedSummary = formatInstanceSummary(nextCfg, est, catalog);

      if (leadAction === 'spawn' || (leadAction === 'bind' && targetLead)) {
        leadInstance = builtLeadInstance;
        const result = await commitGpuLead({ body, targetLead, leadAction, leadInstance, runner,
          expectedSlot: { allocationId: backendRes?.allocation_id }, summaryLine: `[${slotTag}] ${formattedSummary}` });
        if (!result.ok) return instanceBindingError(res, result, 'GPU started but lead registration failed. Check Agent Launcher.');
        resultLead = result.lead;
      } else if (leadAction !== 'warm') {
        if (body?.parentCompOverride) nextCfg.parentCompOverride = true;
        if (body?.customCompactPct !== undefined) nextCfg.customCompactPct = body.customCompactPct;
        getState().modelInstance = nextCfg;
      }
      if (backendRes) updateLatestCloudAccount(backendRes, { broadcastChange: false });
      saveState();
      const snap = fullSnapshot();
      broadcast('state', snap);
      return sendJson(res, 200, {
        ok: true,
        leadAction,
        slot: nextCfg.target === 'desktop' ? null : resolvedSlot,
        endpointUrl: resolvedBaseUrl || null,
        reusedAllocation,
        leadId: resultLead?.id || null,
        lead: resultLead ? publicLead(resultLead) : null,
        leadInstance,
        instance: nextCfg,
        estimate: estimateInstanceResources(nextCfg, catalog),
        summary: `${resultLead ? `[${resultLead.name} · ${slotTag}] ` : `[${slotTag}] `}${formattedSummary}`,
        backend: backendRes,
        state: snap,
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/race') {
      const body = await readJsonBody(req).catch(() => ({}));
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured) {
        return sendJson(res, 400, {
          ok: false,
          code: 'RUNNER_UNCONFIGURED',
          error: 'GPU racing requires <stateDir>/instance-runner.json.',
        });
      }
      const rawTargets = Array.isArray(body?.targets)
        ? body.targets
        : (typeof body?.targets === 'string' ? body.targets.split(',') : ['g4', 'a100', 'h100']);
      const targets = [...new Set(
        rawTargets
          .map((t) => String(t || '').trim().toLowerCase())
          .filter((t) => t && t !== 'desktop' && TARGET_BY_ID[t]),
      )];
      if (!targets.length) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_TARGETS', error: 'Specify at least one Colab GPU target (t4, l4, a100-40, a100, g4, h100).' });
      }
      const requestedSlot = normalizeColabSlot(body?.slot ?? 'auto');
      const profile = typeof body?.profile === 'string' ? body.profile.trim().toLowerCase() : '';
      if (profile && !isValidCloudProfileKey(profile)) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_PROFILE', error: 'Invalid cloud profile key.' });
      }
      const invalid = instanceSettingsError(body);
      if (invalid) return instanceBindingError(res, null, invalid, 400);
      if (requestedSlot == null) return instanceBindingError(res, null, 'Choose Colab slot 1, 2, or auto.', 400);
      const location = gpuLeadWorkspace(body, body?.allocateOnly ? 'warm' : String(body?.leadAction || '').trim().toLowerCase());
      if (location?.error) return instanceBindingError(res, location, location.error);
      const bindTarget = body?.leadAction === 'bind' ? getState().leads.find((l) => l.id === body.leadId) : null;
      if (body?.leadAction === 'bind' && (!bindTarget || activeRuns.has(bindTarget.id))) return instanceBindingError(res, null, 'Choose an idle lead to connect.');
      const leaving = await leaveRental(res, bindTarget, body);
      if (leaving.error) return instanceBindingError(res, leaving);
      if (activeInstanceLaunch) {
        return sendJson(res, 409, {
          ok: false,
          code: 'LAUNCH_IN_PROGRESS',
          error: 'An instance launch or race is already in progress. Cancel it first.',
          launchProgress: publicLaunchProgress(),
        });
      }
      const idleTimeout = Number(body?.idleTimeout ?? 15);
      const rArgs = ['race', '--targets', targets.join(','), '--slot', String(requestedSlot), '--idle-timeout', String(idleTimeout)];
      if (profile) rArgs.push('--profile', profile);
      if (body?.replace === true) rArgs.push('--replace');
      const launchObj = {
        target: targets.join(','),
        slot: requestedSlot,
        presetId: null,
        stage: 'racing',
        attempt: 1,
        waitSec: null,
        message: `Racing GPUs (${targets.map((x) => x.toUpperCase()).join(' / ')})…`,
        startedAt: nowIso(),
        updatedAt: nowIso(),
        abortCtrl: new AbortController(),
        child: null,
        cancelled: false,
      };
      activeInstanceLaunch = launchObj;
      let raceRes = null;
      try {
        raceRes = await invokeInstanceRunner(stateDir, rArgs, {
          timeoutMs: null,
          signal: launchObj.abortCtrl.signal,
          onChild: (child) => { launchObj.child = child; },
          onProgress: (p) => {
            if (activeInstanceLaunch !== launchObj || launchObj.cancelled) return;
            if (p.stage) launchObj.stage = p.stage;
            if (p.attempt !== null) launchObj.attempt = p.attempt;
            if (COLAB_SLOT_NUMS.includes(p.slot)) launchObj.slot = p.slot;
            launchObj.waitSec = p.waitSec;
            if (p.message) launchObj.message = p.message;
            launchObj.updatedAt = p.updatedAt || nowIso();
          },
        });
      } finally {
        if (activeInstanceLaunch === launchObj) activeInstanceLaunch = null;
      }
      if (launchObj.cancelled || raceRes?.cancelled || raceRes?.code === 'CANCELLED') {
        return sendJson(res, 200, {
          ok: false,
          cancelled: true,
          code: 'CANCELLED',
          message: 'Race cancelled. Refresh the GPU pool to confirm release.',
        });
      }
      if (!raceRes?.ok) {
        return sendJson(res, raceRes?.code === 'ALL_SLOTS_FULL' ? 409 : 502, { ...raceRes });
      }
      updateLatestCloudAccount(raceRes, { broadcastChange: true });
      const winnerTarget = String(raceRes.winner_target || raceRes.target || '').toLowerCase();
      const winnerSlot = Number(raceRes.slot);
      if (!targets.includes(winnerTarget) || !COLAB_SLOT_NUMS.includes(winnerSlot)
          || (requestedSlot !== 'auto' && requestedSlot !== winnerSlot)) {
        return instanceBindingError(res, null, 'The runner did not confirm the chosen GPU and slot. Refresh before connecting.');
      }
      const winnerAllocation = raceRes.allocation_id || raceRes.slots?.[winnerSlot]?.allocation_id || '';
      const catalog = resolveInstanceCatalog(stateDir);
      const mf = normalizeModelFamily(body?.modelFamily);
      const instSlots = Math.max(1, Number(body?.instanceSlots) || 1);
      const defaultPreset = defaultInstancePresetFor(winnerTarget, mf, instSlots);
      const winnerEndpoint = colabSlotUrl(runner, winnerSlot);
      const rawAction = String(body?.leadAction || '').trim().toLowerCase();
      const leadAction = ['spawn', 'bind', 'warm'].includes(rawAction) ? rawAction : 'warm';
      if (body?.allocateOnly === true) {
        return sendJson(res, 200, {
          ok: true,
          winnerTarget,
          slot: winnerSlot,
          allocatedOnly: Boolean(raceRes.allocated_only ?? true),
          endpointUrl: winnerEndpoint,
          suggestedPresetId: defaultPreset?.id || null,
          raceResult: raceRes,
        });
      }
      // If the race returned an allocated VM without a model loaded yet and caller requested auto-boot/lead, load the winning GPU's default preset in-place.
      let bootRes = null;
      const finalCfg = instanceLaunchConfig({
        ...body, target: winnerTarget, modelFamily: mf, instanceSlots: instSlots, idleTimeout, slot: winnerSlot,
      }, defaultPreset, catalog);
      if (raceRes.allocated_only !== false && body?.autoBoot !== false) {
        const bootArgs = buildInstanceRunnerLaunchArgs(finalCfg, { requestedSlot: winnerSlot, body, allocationId: winnerAllocation });
        bootArgs.push('--require-reuse');
        const bootObj = {
          target: winnerTarget,
          slot: winnerSlot,
          presetId: finalCfg.presetId || null,
          stage: 'booting',
          attempt: 1,
          waitSec: null,
          message: `Race won by ${winnerTarget.toUpperCase()} (Slot ${winnerSlot}) — loading ${finalCfg.presetId || finalCfg.quant}…`,
          startedAt: nowIso(),
          updatedAt: nowIso(),
          abortCtrl: new AbortController(),
          child: null,
          cancelled: false,
        };
        activeInstanceLaunch = bootObj;
        try {
          bootRes = await invokeInstanceRunner(stateDir, bootArgs, {
            timeoutMs: null,
            signal: bootObj.abortCtrl.signal,
            onChild: (child) => { bootObj.child = child; },
            onProgress: (p) => {
              if (activeInstanceLaunch !== bootObj || bootObj.cancelled) return;
              if (p.stage) bootObj.stage = p.stage;
              if (p.message) bootObj.message = p.message;
              bootObj.updatedAt = p.updatedAt || nowIso();
            },
          });
        } finally {
          if (activeInstanceLaunch === bootObj) activeInstanceLaunch = null;
        }
        if (bootObj.cancelled || bootRes?.cancelled) {
          return sendJson(res, 200, { ok: false, cancelled: true, code: 'CANCELLED', message: 'Cancelled during post-race model load.' });
        }
        if (!bootRes?.ok) {
          return sendJson(res, 502, { ok: false, winnerTarget, slot: winnerSlot, error: bootRes?.error || 'Post-race model load failed', raceResult: raceRes, backend: bootRes });
        }
      }
      if (bootRes && ((winnerAllocation && bootRes.allocation_id !== winnerAllocation)
          || (bootRes.slot != null && Number(bootRes.slot) !== winnerSlot))) {
        return instanceBindingError(res, null, 'The GPU changed after the race. Refresh before connecting.');
      }
      const resolvedModelId = (bootRes && typeof bootRes.modelId === 'string' && bootRes.modelId.trim())
        ? bootRes.modelId.trim()
        : resolveModelIdForFamily(finalCfg.modelFamily, catalog);
      const resolvedEndpoint = (bootRes && typeof bootRes.endpointUrl === 'string' && bootRes.endpointUrl.trim())
        ? bootRes.endpointUrl.trim()
        : winnerEndpoint;
      const perInstanceCtx = Math.floor(finalCfg.ctx / Math.max(1, finalCfg.instanceSlots || 1));
      const leadInst = normalizeLeadModelInstance({
        target: winnerTarget,
        slot: winnerSlot,
        endpointUrl: resolvedEndpoint,
        modelFamily: finalCfg.modelFamily,
        model: resolvedModelId,
        pleQuant: finalCfg.pleQuant,
        extraOt: finalCfg.extraOt,
        instanceSlots: finalCfg.instanceSlots,
        slots: finalCfg.slots, idleTimeout, outputLimit: finalCfg.outputLimit,
        perInstanceCtx,
        presetId: finalCfg.presetId || null,
        ctx: finalCfg.ctx,
        quant: finalCfg.quant,
        maxConcurrentSubagents: finalCfg.subagents,
        compactThresholdChars: computeCompactThresholdChars(finalCfg.instanceSlots > 1 ? perInstanceCtx : finalCfg.ctx),
        depth: finalCfg.depth,
        updatedAt: nowIso(),
      }, catalog);
      let resultLead = null;
      if (leadAction !== 'warm') {
        const result = await commitGpuLead({ body, targetLead: bindTarget, leadAction, leadInstance: leadInst, runner,
          expectedSlot: { allocationId: bootRes?.allocation_id || winnerAllocation }, summaryLine: `Race won by ${winnerTarget.toUpperCase()} (Slot ${winnerSlot}) · ${formatInstanceSummary(finalCfg, null, catalog)}` });
        if (!result.ok) return instanceBindingError(res, result, 'The winning GPU could not connect to this lead.');
        resultLead = result.lead;
      }
      if (resultLead) {
        saveState();
        broadcast('state', fullSnapshot());
      }
      return sendJson(res, 200, {
        ok: true,
        winnerTarget,
        slot: winnerSlot,
        allocatedOnly: false,
        endpointUrl: resolvedEndpoint,
        suggestedPresetId: defaultPreset?.id || null,
        instance: finalCfg,
        leadAction,
        leadId: resultLead?.id || null,
        lead: resultLead ? publicLead(resultLead) : null,
        state: resultLead ? fullSnapshot() : undefined,
        raceResult: raceRes,
        backend: bootRes,
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/attach') {
      const body = await readJsonBody(req).catch(() => ({}));
      const rawSlot = body?.slot;
      const slot = normalizeColabSlot(rawSlot === undefined ? 'auto' : rawSlot, { allowDesktop: true });
      const runner = loadInstanceRunnerConfig(stateDir);
      const catalog = resolveInstanceCatalog(stateDir);
      const rawAction = String(body?.leadAction || '').trim().toLowerCase();
      const leadAction = ['spawn', 'bind'].includes(rawAction)
        ? rawAction
        : (body?.spawnLead === true || body?.newLead === true || !body?.leadId ? 'spawn' : 'bind');
      const reqLeadId = typeof body?.leadId === 'string' && body.leadId.trim() ? body.leadId.trim() : null;
      const targetLead = (leadAction === 'bind' && reqLeadId) ? getState().leads.find((l) => l.id === reqLeadId) : null;
      if (leadAction === 'bind' && reqLeadId && !targetLead) {
        return sendJson(res, 404, { ok: false, error: 'lead_not_found', message: `Lead "${reqLeadId}" not found.` });
      }

      if (slot == null) return instanceBindingError(res, null, `Choose slot 0 (Desktop) or a Colab slot 1-${COLAB_SLOT_COUNT}.`, 400);
      const location = gpuLeadWorkspace(body, leadAction);
      if (location?.error) return instanceBindingError(res, location, location.error);
      if (leadAction === 'bind' && !targetLead) return instanceBindingError(res, null, 'Choose a lead to connect.', 400);
      const invalid = instanceSettingsError(body);
      if (invalid) return instanceBindingError(res, null, invalid, 400);
      let runnerStatus = null;
      if (runner.configured) {
        runnerStatus = await invokeInstanceRunner(stateDir, ['status'], { timeoutMs: 25_000 });
        if (!runnerStatus?.ok) return instanceBindingError(res, runnerStatus, 'Cannot verify the GPU pool.', 502);
        if (runnerStatus) updateLatestCloudAccount(runnerStatus, { broadcastChange: false });
      }
      const pool = await runningGpus.ask(mergeBoundLeadsIntoPool(normalizeRunnerSlots(runnerStatus, runner), getState().leads, {
        customProviders: typeof getCustomProviders === 'function' ? getCustomProviders() : [],
        desktopEndpointUrl: runner.desktopBaseUrl,
      }));

      let chosenSlot = slot;
      if (chosenSlot === 'auto') {
        const candidates = [...COLAB_SLOT_NUMS.map((n) => pool.slots[n]), pool.desktop];
        const liveWithFree = candidates.find((c) => c && c.active && !c.allocatedOnly && (!(c.teOrch && (c.boundCount || 0) >= 1) || body?.replace === true) && (c.freeInstanceSlots > 0 || c.native || body?.replace === true));
        const liveAny = candidates.find((c) => c && (c.active || c.healthy) && !c.allocatedOnly && (!(c.teOrch && (c.boundCount || 0) >= 1) || body?.replace === true));
        if (!liveWithFree && !liveAny) return instanceBindingError(res, null, 'No GPU is running. Choose a GPU and start it first.');
        chosenSlot = (liveWithFree || liveAny).slot;
      }
      const slotInfo = chosenSlot === 0 ? pool.desktop : pool.slots[chosenSlot];
      if (!slotInfo) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_SLOT', error: `Invalid GPU slot "${rawSlot}".` });
      }
      if (body?.allocationId && body.allocationId !== slotInfo.allocationId) {
        return instanceBindingError(res, null, 'The GPU was replaced. Refresh and select the right slot.');
      }
      if (body?.target && slotInfo.target !== body.target) return instanceBindingError(res, null, 'This GPU changed. Refresh and select the right slot.');
      if (!slotInfo.active) {
        return sendJson(res, 409, { ok: false, code: 'SLOT_INACTIVE', error: `Slot ${chosenSlot} is not currently running.` });
      }
      if (slotInfo.allocatedOnly) {
        return sendJson(res, 409, { ok: false, code: 'SLOT_ALLOCATED_ONLY', error: `Slot ${chosenSlot} has a GPU allocated but no model loaded yet. Set it up and start it first.` });
      }
      const alreadyOnSlot = targetLead && slotInfo.boundLeads.some((l) => l.id === targetLead.id);
      // Our own engine keeps more leads than it has slots, and lets the ones above wait for their turn.
      if (slotInfo.teOrch && (slotInfo.boundCount || 0) >= 1 && body?.replace !== true && !alreadyOnSlot) {
        return sendJson(res, 409, {
          ok: false,
          code: 'INSTANCE_SLOTS_FULL',
          error: 'This GPU runs TE Orch (1 attached window max; agents share its slots inside that window). Choose another GPU or pass replace=true.',
        });
      }
      if (slotInfo.freeInstanceSlots <= 0 && !slotInfo.native && body?.replace !== true && !alreadyOnSlot) {
        return sendJson(res, 409, {
          ok: false,
          code: 'INSTANCE_SLOTS_FULL',
          error: `Slot ${chosenSlot} (${String(slotInfo.target || 'GPU').toUpperCase()}) is at full lead capacity (${slotInfo.boundCount}/${slotInfo.instanceSlots}). Use Hot-Swap or pass replace=true.`,
        });
      }

      const leaving = await leaveRental(res, targetLead, body);
      if (leaving.error) return instanceBindingError(res, leaving);
      const lockedCfg = slotInfo.lockedPresetConfig && typeof slotInfo.lockedPresetConfig === 'object' ? slotInfo.lockedPresetConfig : null;
      const lockedPreset = resolveAnyPreset(slotInfo.lockedPresetId || slotInfo.presetId || lockedCfg?.preset_id, catalog);
      // What runs there and how it was set up comes from the server and the runner. Nothing here takes a model for granted.
      const mf = knownModelFamily(slotInfo.modelFamily) || knownModelFamily(lockedCfg?.model_family) || knownModelFamily(lockedPreset?.modelFamily);
      const resolvedModelId = slotInfo.model || (mf ? resolveModelIdForFamily(mf, catalog) : null);
      const resolvedEndpoint = slotInfo.endpointUrl || (chosenSlot === 0 ? (runner.desktopBaseUrl || DEFAULT_DESKTOP_URL) : colabSlotUrl(runner, chosenSlot));
      const instSlots = Math.max(1, Number(slotInfo.instanceSlots || lockedCfg?.instance_slots || lockedPreset?.instanceSlots || 1));
      const ctx = Number(slotInfo.ctx || lockedCfg?.ctx || lockedPreset?.config?.ctx || (chosenSlot === 0 ? 98304 : 262144));
      const perInstanceCtx = Number(slotInfo.perInstanceCtx || lockedCfg?.per_instance_ctx || lockedPreset?.config?.perInstanceCtx || Math.floor(ctx / instSlots));
      const reqSubagents = parseAttachSubagents(body?.subagents);
      const subagents = reqSubagents ?? Number(lockedCfg?.subagents ?? lockedPreset?.config?.subagents ?? (chosenSlot === 0 ? 2 : 4));
      const depth = String(lockedCfg?.depth ?? lockedPreset?.config?.depth ?? '1');
      const quant = slotInfo.quant || lockedCfg?.quant || lockedPreset?.config?.quant || null;

      const leadInstance = normalizeLeadModelInstance({
        target: chosenSlot === 0 ? 'desktop' : (slotInfo.target || 'g4'),
        slot: chosenSlot === 0 ? null : chosenSlot,
        endpointUrl: resolvedEndpoint,
        modelFamily: mf || null,
        model: resolvedModelId,
        ...(!resolvedModelId ? { modelLabel: slotInfo.modelLabel || UNKNOWN_MODEL_LABEL } : {}),
        pleQuant: slotInfo.pleQuant || lockedCfg?.ple_quant || '',
        instanceSlots: instSlots,
        slots: slotInfo.nSlots ?? lockedCfg?.slots,
        outputLimit: body?.outputLimit ?? lockedCfg?.output_limit,
        outputOverride: body?.outputLimit != null,
        idleTimeout: slotInfo.idleTimeoutMin ?? lockedCfg?.idle_timeout,
        perInstanceCtx,
        presetId: slotInfo.lockedPresetId || slotInfo.presetId || lockedPreset?.id || null,
        ctx,
        quant,
        maxConcurrentSubagents: subagents,
        compactThresholdChars: computeCompactThresholdChars(instSlots > 1 ? perInstanceCtx : ctx),
        depth,
        attached: true,
        updatedAt: nowIso(),
      }, catalog);

      const result = await commitGpuLead({ body, leadAction, targetLead, leadInstance, runner, expectedSlot: slotInfo,
        summaryLine: `Connected to slot ${chosenSlot} · ${String(slotInfo.target || 'GPU').toUpperCase()}` });
      if (!result.ok) return instanceBindingError(res, result, 'The GPU did not confirm the connection.');
      const resultLead = result.lead;
      const attachRes = result.backend || { ok: true, slot: chosenSlot, attached: true };

      saveState();
      const snap = fullSnapshot();
      broadcast('state', snap);
      return sendJson(res, 200, {
        ok: true,
        attached: true,
        leadAction,
        slot: chosenSlot,
        endpointUrl: resolvedEndpoint,
        leadId: resultLead?.id || null,
        lead: resultLead ? publicLead(resultLead) : null,
        leadInstance,
        backend: attachRes,
        summary: `Attached ${resultLead?.name || 'lead'} to ${resultLead?.modelLabel || UNKNOWN_MODEL} on ${chosenSlot === 0 ? 'Desktop' : `Colab Slot ${chosenSlot} (${String(slotInfo.target || 'GPU').toUpperCase()})`}`,
        state: snap,
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/detach') {
      const body = await readJsonBody(req).catch(() => ({}));
      const reqLeadId = typeof body?.leadId === 'string' && body.leadId.trim() ? body.leadId.trim() : getState().activeLeadId;
      const targetLead = getState().leads.find((l) => l.id === reqLeadId) || null;
      if (!targetLead) {
        return sendJson(res, 404, { ok: false, error: 'lead_not_found', message: `Lead "${reqLeadId}" not found.` });
      }
      if (!body?.leadId || typeof body.leadId !== 'string' || !body.leadId.trim()) {
        return instanceBindingError(res, null, 'Choose the lead to disconnect.', 400);
      }
      const curInst = normalizeLeadModelInstance(targetLead.modelInstance);
      const runner = loadInstanceRunnerConfig(stateDir);
      const desktopUrl = runner.configured ? runner.desktopBaseUrl : DEFAULT_DESKTOP_URL;
      let detachRes = { ok: true, detached: true, slot: curInst?.slot ?? 0 };
      if (!curInst || curInst.detached) return instanceBindingError(res, { code: 'INSTANCE_DETACHED' }, 'This lead has no active GPU connection.');
      if (activeRuns.has(targetLead.id) || changingBindings.has(targetLead.id)) return instanceBindingError(res, { code: 'INSTANCE_BUSY' }, 'This lead is busy. Finish its turn before disconnecting.');
      if ((body.slot != null && (curInst.managedId || body.slot !== (curInst.slot ?? 0))) ||
          (Object.hasOwn(body, 'managedId') && (typeof body.managedId !== 'string' || !curInst.managedId || body.managedId !== curInst.managedId))) {
        return instanceBindingError(res, { code: 'INSTANCE_BINDING_CHANGED' }, 'This lead moved to another slot. Refresh to check its current connection.');
      }
      const binding = targetLead.modelInstance;
      const leaving = await leaveRental(res, targetLead, body);
      if (leaving.error) return instanceBindingError(res, leaving);
      if (targetLead.modelInstance !== binding || activeRuns.has(targetLead.id)) {
        return instanceBindingError(res, { code: 'INSTANCE_BUSY' }, 'This lead changed meanwhile and stays connected. Try again.');
      }
      if (runner.configured && colabBinding(curInst)) {
        const dArgs = detachArgs(curInst, targetLead.id);
        if (body?.stopIfLast === true) dArgs.push('--stop-if-last');
        changingBindings.add(targetLead.id);
        try {
          detachRes = await invokeInstanceRunner(stateDir, dArgs, { timeoutMs: 50_000 });
        } finally {
          changingBindings.delete(targetLead.id);
        }
        if (releaseBlocked(detachRes)) {
          return instanceBindingError(res, detachRes, 'The GPU did not confirm disconnect.');
        }
      }
      // Keep the chat and its selected model. A detached chat must never
      // send its next turn to a different endpoint automatically.
      targetLead.modelInstance = normalizeLeadModelInstance({
        ...curInst, attached: false, detached: true, updatedAt: nowIso(),
      });
      saveState();
      if (typeof onDesktopLeasesChanged === 'function') {
        void onDesktopLeasesChanged({ desktopEndpointUrl: desktopUrl }).catch(() => {});
      }
      const snap = fullSnapshot();
      broadcast('state', snap);
      return sendJson(res, 200, {
        ok: true,
        detached: true,
        leadId: targetLead.id,
        previousSlot: curInst?.slot ?? 0,
        note: leaving.note,
        backend: detachRes,
        state: snap,
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/hot-swap') {
      const body = await readJsonBody(req).catch(() => ({}));
      const slot = normalizeColabSlot(body?.slot ?? 'auto', { allowDesktop: true });
      if (slot !== 0 && slot !== 1 && slot !== 2) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_SLOT', error: 'Specify concrete slot 0 (desktop), 1, or 2 for hot-swap.' });
      }
      const catalog = resolveInstanceCatalog(stateDir);
      const rawPid = typeof body?.presetId === 'string' ? body.presetId.trim().toLowerCase()
        : (typeof body?.preset === 'string' ? body.preset.trim().toLowerCase() : '');
      const seedPreset = rawPid ? resolveAnyPreset(rawPid, catalog) : null;
      if (rawPid && !seedPreset) return instanceBindingError(res, null, 'Unknown GPU preset.', 400);
      const invalid = instanceSettingsError(body);
      if (invalid) return instanceBindingError(res, null, invalid, 400);
      const nextCfg = instanceLaunchConfig(body, seedPreset, catalog);
      if ((slot === 0) !== (nextCfg.target === 'desktop')) return instanceBindingError(res, null, 'This preset does not match the selected GPU slot.', 400);
      try { await checkLaunchConfig(nextCfg); } catch {}
      const est = estimateInstanceResources(nextCfg, catalog);
      if (Array.isArray(est.missingFiles) && est.missingFiles.length > 0) {
        return sendJson(res, 400, {
          ok: false,
          code: 'MISSING_LAUNCH_FILES',
          error: `Missing required launch files: ${est.missingFiles.join(', ')}`,
          missingFiles: est.missingFiles,
          estimate: est,
        });
      }
      // Attached-lead shrink protection: refuse reducing instanceSlots below live bound leads on that slot unless force=true.
      const boundOnSlot = boundInstanceLeads(slot);
      if (boundOnSlot.some((l) => l.modelInstance.target !== nextCfg.target || (body?.allocationId && l.modelInstance.allocationId && body.allocationId !== l.modelInstance.allocationId))) {
        return instanceBindingError(res, null, 'The preset must match the running GPU. Choose the correct slot.');
      }
      if (boundOnSlot.length > nextCfg.instanceSlots && body?.force !== true) {
        return sendJson(res, 409, {
          ok: false,
          code: 'SHRINK_BLOCKED',
          boundCount: boundOnSlot.length,
          requestedInstanceSlots: nextCfg.instanceSlots,
          boundLeads: boundOnSlot.map((l) => ({ id: l.id, name: l.name })),
          error: `Cannot shrink Slot ${slot} from ${boundOnSlot.length} attached leads to ${nextCfg.instanceSlots} instance slots without force=true.`,
        });
      }
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured && slot !== 0) return instanceBindingError(res, null, 'No cloud GPU runner configured.');
      let backendRes = { ok: true, slot, hotSwapped: true };
      if (runner.configured) {
        const hsArgs = buildInstanceRunnerLaunchArgs(nextCfg, {
          requestedSlot: slot === 0 ? null : slot,
          body,
          hotSwap: true,
          forceMemory: est.riskLevel === 'very_likely_crash',
        });
        backendRes = await invokeInstanceRunner(stateDir, hsArgs, { timeoutMs: 240_000 });
        if (!backendRes?.ok) {
          return sendJson(res, 502, { ...backendRes, estimate: est });
        }
        const expected = body.allocationId || boundOnSlot.find((l) => l.modelInstance.allocationId)?.modelInstance.allocationId;
        if ((backendRes.slot != null && Number(backendRes.slot) !== slot)
          || (backendRes.target && backendRes.target !== nextCfg.target)
          || (expected && backendRes.allocation_id && backendRes.allocation_id !== expected)) {
          return instanceBindingError(res, null, 'The GPU changed while updating. Refresh to check the current allocation.');
        }
      }
      const resolvedBaseUrl = slot === 0
        ? (runner.desktopBaseUrl || DEFAULT_DESKTOP_URL)
        : colabSlotUrl(runner, slot);
      nextCfg.baseUrl = resolvedBaseUrl;
      if (slot !== 0) nextCfg.slot = slot;
      nextCfg.updatedAt = nowIso();
      // Propagate updated locked preset truth to ALL TEHarness leads currently bound to this GPU slot.
      const effectiveCompCtx = nextCfg.instanceSlots > 1 ? nextCfg.perInstanceCtx : nextCfg.ctx;
      const updatedLeadIds = [];
      for (const l of boundOnSlot) {
        const nextLeadInst = normalizeLeadModelInstance({
          target: nextCfg.target,
          slot: slot === 0 ? null : slot,
          endpointUrl: resolvedBaseUrl,
          modelFamily: nextCfg.modelFamily,
          model: nextCfg.model,
          pleQuant: nextCfg.pleQuant,
          instanceSlots: nextCfg.instanceSlots,
          slots: nextCfg.slots, idleTimeout: nextCfg.idleTimeout,
          outputLimit: l.modelInstance.outputOverride ? l.modelInstance.outputLimit : nextCfg.outputLimit,
          outputOverride: l.modelInstance.outputOverride,
          allocationId: backendRes.allocation_id || l.modelInstance.allocationId,
          perInstanceCtx: nextCfg.perInstanceCtx,
          presetId: nextCfg.presetId || null,
          ctx: nextCfg.ctx,
          quant: nextCfg.quant,
          maxConcurrentSubagents: nextCfg.subagents,
          compactThresholdChars: computeCompactThresholdChars(effectiveCompCtx),
          depth: nextCfg.depth,
          updatedAt: nextCfg.updatedAt,
        }, catalog);
        bindLeadToInstance({ targetLead: l, leadInstance: nextLeadInst, switchProvider: false });
        updatedLeadIds.push(l.id);
      }
      saveState();
      const snap = fullSnapshot();
      broadcast('state', snap);
      return sendJson(res, 200, {
        ok: true,
        hotSwapped: true,
        slot,
        endpointUrl: resolvedBaseUrl,
        updatedLeadIds,
        syncedLeads: updatedLeadIds.length,
        instance: nextCfg,
        estimate: est,
        summary: `Hot-swapped Slot ${slot} in-place → ${formatInstanceSummary(nextCfg, est, catalog)} (${updatedLeadIds.length} lead${updatedLeadIds.length === 1 ? '' : 's'} synced)`,
        backend: backendRes,
        state: snap,
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/cancel') {
      const body = await readJsonBody(req).catch(() => ({}));
      const requested = body?.slot === 'auto' ? 'all' : normalizeColabSlot(body?.slot, { allowAll: true });
      if (requested == null) return instanceBindingError(res, null, 'Invalid cancellation slot.', 400);
      if (!activeInstanceLaunch || activeInstanceLaunch.cancelled || activeInstanceLaunch.target === 'desktop') {
        return instanceBindingError(res, null, 'No pending Colab launch to cancel.');
      }
      const current = activeInstanceLaunch.slot;
      if (requested !== 'all' && requested !== current) {
        return instanceBindingError(res, null, 'That slot has no pending launch.');
      }
      const cancelSlot = (Number.isInteger(current) && current >= 1 && current <= 8) ? current : 'all';
      const hadActiveLaunch = true;
      {
        activeInstanceLaunch.cancelled = true;
        activeInstanceLaunch.stage = 'cancelled';
        activeInstanceLaunch.message = 'Cancelling instance launch…';
        activeInstanceLaunch.updatedAt = nowIso();
        try { activeInstanceLaunch.abortCtrl.abort(); } catch {}
        try { activeInstanceLaunch.child?.kill?.('SIGTERM'); } catch {}
      }
      const runner = loadInstanceRunnerConfig(stateDir);
      let runnerCancel = { ok: true, cancelled: hadActiveLaunch, slot: cancelSlot };
      if (runner.configured) {
        const cArgs = cancelSlot === 'all' ? ['cancel'] : ['cancel', '--slot', String(cancelSlot)];
        runnerCancel = await invokeInstanceRunner(stateDir, cArgs, { timeoutMs: 25_000 });
        if (releaseBlocked(runnerCancel)) {
          return instanceBindingError(res, runnerCancel, 'The GPU did not confirm cancellation. Check your slots.');
        }
      }
      return sendJson(res, 200, {
        ok: true,
        cancelled: true,
        slot: cancelSlot,
        hadActiveLaunch,
        runnerCancel,
        message: cancelSlot === 'all'
          ? 'Launch cancelled. Refresh the GPU pool to confirm release.'
          : `Slot ${cancelSlot} launch cancelled.`,
      });
    }

    if (req.method === 'POST' && pathname === '/api/instances/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      if (body?.slot === undefined && !loadInstanceRunnerConfig(stateDir).configured) {
        return sendJson(res, 200, { ok: true, slot: 0, instance: getState().modelInstance, message: 'No GPU runner connected.' });
      }
      const stopSlot = normalizeColabSlot(body?.slot, { allowAll: true, allowDesktop: true });
      if (stopSlot == null || body?.slot == null || String(body.slot).trim() === '') {
        return instanceBindingError(res, null, 'Specify the slot to stop, or all for both Colab slots.', 400);
      }
      const forceStop = body?.force === true;
      const runner = loadInstanceRunnerConfig(stateDir);
      if (!runner.configured && stopSlot !== 0) return instanceBindingError(res, null, 'No cloud GPU runner configured.');
      let stopRes = { ok: true, stopped_sessions: [], slot: stopSlot };
      if (runner.configured) {
        const sArgs = stopSlot === 'all'
          ? ['stop', ...(forceStop ? ['--force'] : [])]
          : ['stop', '--slot', String(stopSlot), ...(forceStop ? ['--force'] : [])];
        stopRes = await invokeInstanceRunner(stateDir, sArgs, { timeoutMs: 70_000 });
        if (releaseBlocked(stopRes)) {
          return instanceBindingError(res, stopRes, 'GPU stop was not verified. Usage may continue.');
        }
      }
      const desktopUrl = runner.configured ? runner.desktopBaseUrl : DEFAULT_DESKTOP_URL;
      const now = nowIso();
      // Reset ONLY leads bound to the stopped Colab slot — never touch sibling Colab slot!
      if (stopSlot !== 0) {
        for (const l of getState().leads) {
          if (!colabBinding(l?.modelInstance)) continue;
          const matchesSlot = stopSlot === 'all' || l.modelInstance.slot === stopSlot;
          if (matchesSlot) {
            l.modelInstance = normalizeLeadModelInstance({
              target: 'desktop',
              detached: true,
              slot: null,
              endpointUrl: desktopUrl,
              quant: 'UD-IQ2_XS',
              updatedAt: now,
            });
          }
        }
        const curGlobal = normalizeInstanceState(getState().modelInstance);
        const shouldResetGlobal = stopSlot === 'all'
          || (curGlobal.target !== 'desktop' && (curGlobal.slot === stopSlot || (stopSlot === 1 && (!curGlobal.slot || curGlobal.slot === 'auto'))));
        if (shouldResetGlobal) {
          getState().modelInstance = normalizeInstanceState({
            model: getState().modelInstance?.model,
            target: 'desktop',
            slot: null,
            quant: 'UD-IQ2_XS',
            engram: 'cpu',
            baseUrl: runner.configured ? runner.desktopBaseUrl : null,
            updatedAt: now,
          });
        }
      }
      saveState();
      if (typeof onDesktopLeasesChanged === 'function') {
        void onDesktopLeasesChanged({ desktopEndpointUrl: desktopUrl }).catch(() => {});
      }
      const snap = fullSnapshot();
      broadcast('state', snap);
      return sendJson(res, 200, {
        ok: true,
        slot: stopSlot,
        stopResult: stopRes,
        message: stopRes?.message || (stopSlot === 0 ? 'Desktop is on standby.' : 'Colab stop confirmed.'),
        instance: getState().modelInstance,
        estimate: estimateInstanceResources(getState().modelInstance),
        state: snap,
      });
    }
  }

  return {
    handle,
    warmCache,
    invalidateInstancesCache,
    get instancesRev() { return instancesRev; },
    get cachedRunnerStatus() { return runnerCache.value; },
    get cloudAccount() { return latestCloudAccount; },
    get cloudAccounts() { return latestCloudAccountsList; },
    isSlotBooting(slot = null, target = null) {
      if (!activeInstanceLaunch || activeInstanceLaunch.cancelled) return false;
      if (slot !== null && slot !== undefined && activeInstanceLaunch.slot != null) {
        return Number(activeInstanceLaunch.slot) === Number(slot);
      }
      if (target && activeInstanceLaunch.target) {
        return String(activeInstanceLaunch.target).toLowerCase() === String(target).toLowerCase();
      }
      return true;
    },
  };
}

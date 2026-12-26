/**
 * external-adapter.mjs — Optional host bridge between TEHarness TE Orch windows and an
 * externally installed orchestrator adapter (`src/turn-adapter.mjs`).
 *
 * Strictly zero closed orchestration logic lives here. When no external adapter directory
 * is configured on the host, this bridge fails open cleanly (`enabled: false`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultHostKnowledgeConfig, ensureIsolatedWorkspaceKnowledge } from '../workspace-knowledge.mjs';

const HISTORY_LIMIT_MESSAGES = 40;

function safeSlug(raw) {
  const s = String(raw || '').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '');
  return s || 'default';
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, filePath);
}

export function resolveExternalOrchAdapterDir({ adapterDir = null, stateDir = null, env = process.env } = {}) {
  const candidates = [
    adapterDir,
    env?.TEHARNESS_ORCH_ADAPTER_DIR,
    stateDir ? path.join(stateDir, 'te-orch-adapter') : null,
  ].filter((p) => typeof p === 'string' && p.trim());
  for (const cand of candidates) {
    const abs = path.resolve(cand.trim());
    const turnAdapter = path.join(abs, 'src', 'turn-adapter.mjs');
    if (fs.existsSync(turnAdapter)) {
      return abs;
    }
  }
  return null;
}

export function readExternalPoolSnapshot(poolRoot, conversationId) {
  if (!poolRoot || !conversationId) return null;
  const convDir = path.join(poolRoot, 'adapter-state', conversationId);
  const poolJson = readJsonSafe(path.join(convDir, 'pool.json'));
  const intakeJson = readJsonSafe(path.join(convDir, 'magic-box.json'));
  if (!poolJson && !intakeJson) return null;
  const rawLeads = Array.isArray(poolJson?.leads)
    ? poolJson.leads
    : (poolJson?.leads && typeof poolJson.leads === 'object'
      ? Object.entries(poolJson.leads).map(([name, val]) => ({ name, ...(val && typeof val === 'object' ? val : {}) }))
      : []);
  const activeLeads = rawLeads
    .filter((l) => l && !l.retired)
    .map((l) => ({
      name: String(l.name || ''),
      cli: String(l.cli || ''),
      model: String(l.model || ''),
      effort: String(l.effort || ''),
      busy: Boolean(l.busy || l.inFlight > 0),
      turns: Number(l.turns || 0),
    }))
    .filter((l) => l.name);
  const entries = Array.isArray(intakeJson?.entries) ? intakeJson.entries : [];
  return {
    source: 'external-orch-pool',
    updatedAt: intakeJson?.updatedAt || poolJson?.updatedAt || new Date().toISOString(),
    activeLeads,
    activeCount: activeLeads.length,
    busyCount: activeLeads.filter((l) => l.busy).length,
    magicEntries: entries.length,
  };
}

export function createTeOrchExternalAdapter({
  stateDir,
  adapterDir = null,
  fleetCli = null,
  getFleetCli = null,
  fleetRoot = null,
  fleetActor = 'codex',
  fleetTreeKey = 'teaa',
  askWake = true,
  startupResume = true,
  env = process.env,
} = {}) {
  const resolvedAdapterDir = resolveExternalOrchAdapterDir({ adapterDir, stateDir, env });
  const adapters = new Map();
  let modulesPromise = null;

  async function loadAdapterModules() {
    if (!resolvedAdapterDir) return null;
    if (!modulesPromise) {
      modulesPromise = (async () => {
        const turnMod = await import(pathToFileURL(path.join(resolvedAdapterDir, 'src', 'turn-adapter.mjs')).href);
        let chatMod = {};
        const chatPath = path.join(resolvedAdapterDir, 'src', 'chat.mjs');
        if (fs.existsSync(chatPath)) {
          chatMod = await import(pathToFileURL(chatPath).href);
        }
        if (typeof turnMod.createAdapter !== 'function') {
          throw new Error('External orchestrator turn-adapter.mjs does not export createAdapter');
        }
        return {
          createAdapter: turnMod.createAdapter,
          ACK_TEXT: chatMod.ACK_TEXT || {
            ACT: "Got it. I'm starting on this now and will post updates here as the work moves along.",
            READ: "Got it. I'm looking into this now and will answer here as soon as I can.",
          },
        };
      })();
    }
    return modulesPromise;
  }

  function poolDirForLead(leadId) {
    return path.join(stateDir, 'te-orch-pools', safeSlug(leadId));
  }

  function loadLeadHistory(poolRoot, poolLeadName) {
    const file = path.join(poolRoot, 'histories', `${safeSlug(poolLeadName)}.json`);
    const rows = readJsonSafe(file, []);
    return Array.isArray(rows) ? rows.slice(-HISTORY_LIMIT_MESSAGES) : [];
  }

  function saveLeadHistory(poolRoot, poolLeadName, rows) {
    const file = path.join(poolRoot, 'histories', `${safeSlug(poolLeadName)}.json`);
    writeJsonAtomic(file, (Array.isArray(rows) ? rows : []).slice(-HISTORY_LIMIT_MESSAGES));
  }

  function ensurePoolKnowledgeConfig(poolRoot, { knowledgeConfig = null } = {}) {
    const kbDir = path.join(poolRoot, 'knowledge');
    const dest = path.join(kbDir, 'config.json');
    const source = (typeof knowledgeConfig === 'string' && knowledgeConfig.trim() && fs.existsSync(knowledgeConfig.trim()))
      ? knowledgeConfig.trim()
      : defaultHostKnowledgeConfig(env);
    if (source && fs.existsSync(source)) {
      const raw = fs.readFileSync(source, 'utf8');
      let prev = null;
      try { prev = fs.readFileSync(dest, 'utf8'); } catch {}
      if (prev !== raw) {
        fs.mkdirSync(kbDir, { recursive: true, mode: 0o700 });
        const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, raw, { mode: 0o600 });
        fs.renameSync(tmp, dest);
      }
      return dest;
    }
    return ensureIsolatedWorkspaceKnowledge(kbDir, { workspaceName: 'TE Orch Pool', sync: 'off', interior: 'allow' });
  }

  function ensureAdapterConfig(lead, { poolRoot, workspace, knowledgeConfig = null }) {
    const adapterStateDir = path.join(poolRoot, 'adapter-state');
    const notesDir = path.join(poolRoot, 'leads');
    const configPath = path.join(poolRoot, 'adapter.json');
    for (const d of [poolRoot, adapterStateDir, notesDir, path.join(poolRoot, 'histories')]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    const routerNotes = path.join(notesDir, 'router.md');
    const productNotes = path.join(notesDir, 'product.md');
    if (!fs.existsSync(routerNotes)) {
      fs.writeFileSync(routerNotes, '# Router\nHandles status queries, routing, and fast responses.\n', { mode: 0o600 });
    }
    if (!fs.existsSync(productNotes)) {
      fs.writeFileSync(productNotes, '# Product\nHandles implementation, verification, and Fleet V6 orchestration.\n', { mode: 0o600 });
    }
    const dynamicFleetCli = typeof getFleetCli === 'function' ? getFleetCli() : (typeof fleetCli === 'function' ? fleetCli() : fleetCli);
    const resolvedFleetCli = dynamicFleetCli && fs.existsSync(dynamicFleetCli)
      ? dynamicFleetCli
      : path.join(resolvedAdapterDir, 'vendor', 'fleet', 'runtime', 'bin', 'fleetV6.js');
    let effectiveFleetRoot = null;
    if (fleetRoot) {
      const targetRoot = path.resolve(fleetRoot);
      const localFleetPath = path.join(path.resolve(poolRoot), 'fleet');
      if (localFleetPath !== targetRoot) {
        try {
          const st = fs.lstatSync(localFleetPath);
          if (st.isSymbolicLink() && fs.readlinkSync(localFleetPath) !== targetRoot) {
            fs.unlinkSync(localFleetPath);
            fs.symlinkSync(targetRoot, localFleetPath);
          }
        } catch {
          try { fs.symlinkSync(targetRoot, localFleetPath); } catch {}
        }
      }
      effectiveFleetRoot = localFleetPath;
    }
    const fleetBinding = effectiveFleetRoot
      ? { stateRoot: effectiveFleetRoot, actor: fleetActor, treeKey: fleetTreeKey, contracts: [] }
      : undefined;
    const cwd = workspace && fs.existsSync(workspace) ? workspace : process.cwd();
    const cfg = {
      defaultLead: 'product',
      accounts: 'executor',
      decisions: { enabled: false },
      fleetCli: resolvedFleetCli,
      stateDir: adapterStateDir,
      pool: {
        minLeads: 1,
        idleRetireSeconds: 1800,
        queueWaitMs: 30000,
        preserveConfiguredLeads: true,
        template: {
          cwd,
          timeoutMs: 3600000,
          knowledge: [],
          namePrefix: 'lead',
          timeoutMode: 'observe',
          ...(fleetBinding ? { fleet: fleetBinding } : {}),
        },
      },
      leads: [
        {
          name: 'router',
          sessionId: 'pending',
          fresh: true,
          cwd,
          timeoutMs: 3600000,
          notes: routerNotes,
          knowledge: [],
          timeoutMode: 'observe',
          ...(fleetBinding ? { fleet: fleetBinding } : {}),
        },
        {
          name: 'product',
          sessionId: 'pending',
          fresh: true,
          cwd,
          timeoutMs: 3600000,
          notes: productNotes,
          knowledge: [],
          timeoutMode: 'observe',
          ...(fleetBinding ? { fleet: fleetBinding } : {}),
        },
      ],
      ...(askWake && effectiveFleetRoot ? {
        askWake: {
          hubs: [{
            stateRoot: effectiveFleetRoot,
            actor: fleetActor,
            treeKey: fleetTreeKey,
            cli: resolvedFleetCli,
            server: 'fleet',
            sources: ['inbox', 'contracts'],
          }],
        },
      } : {}),
    };
    writeJsonAtomic(configPath, cfg);
    ensurePoolKnowledgeConfig(poolRoot, { knowledgeConfig });
    return { configPath, adapterStateDir };
  }

  async function ensureAdapter(lead, { workspace, knowledgeConfig = null, liveModel = null, readAvailableModels, executePoolLead }) {
    const mods = await loadAdapterModules();
    if (!mods) return null;
    const key = String(lead.id);
    const existing = adapters.get(key);
    if (existing) {
      ensureAdapterConfig(lead, { poolRoot: existing.poolRoot, workspace, knowledgeConfig });
      existing.liveModel = liveModel || existing.liveModel || null;
      existing.readAvailableModels = readAvailableModels;
      existing.executePoolLead = executePoolLead;
      return existing;
    }
    const poolRoot = poolDirForLead(key);
    const { configPath, adapterStateDir } = ensureAdapterConfig(lead, { poolRoot, workspace, knowledgeConfig });
    const prevRoot = process.env.TEAA_INSTANCE_ROOT;
    process.env.TEAA_INSTANCE_ROOT = poolRoot;
    const holder = {
      poolRoot,
      configPath,
      adapterStateDir,
      ACK_TEXT: mods.ACK_TEXT,
      liveModel: liveModel || null,
      readAvailableModels,
      executePoolLead,
      adapter: null,
    };
    try {
      holder.adapter = await mods.createAdapter({
        kind: 'v3',
        configPath,
        stateDir: adapterStateDir,
        askWake: Boolean(askWake && fleetRoot),
        startupResume: Boolean(startupResume),
      }, {
        instanceRoot: poolRoot,
        leadContext: false,
        readAvailableModels: async (...args) => holder.readAvailableModels(...args),
        fleetProofFacts: async ({ leads = [] } = {}) => {
          const models = await holder.readAvailableModels().catch(() => []);
          const providers = [...new Set((Array.isArray(models) ? models : []).map((m) => m?.provider).filter(Boolean))];
          return {
            providers: providers.length ? providers : ['local'],
            leads: Object.fromEntries((leads || []).map((l) => [l.name, { proven: true, source: 'session' }])),
          };
        },
        execute: async (poolLead, prompt, opts) => {
          const t0 = Date.now();
          if (holder.liveModel && poolLead && (!poolLead.cli || poolLead.cli === 'local') && poolLead.model !== holder.liveModel) {
            poolLead.model = holder.liveModel;
          }
          const priorHistory = poolLead.fresh ? [] : loadLeadHistory(poolRoot, poolLead.name);
          const turnRes = await holder.executePoolLead({
            poolLead,
            prompt,
            opts,
            historyMessages: priorHistory,
            sessionKey: `${key}:${poolLead.name}`,
          });
          const reply = String(turnRes?.reply ?? turnRes?.text ?? '').trim();
          const ok = turnRes?.status === 'ok' || (turnRes?.ok === true && turnRes?.status !== 'error');
          if (ok && reply) {
            const nextHistory = [
              ...priorHistory,
              { role: 'user', content: String(prompt || '') },
              { role: 'assistant', content: reply },
            ];
            saveLeadHistory(poolRoot, poolLead.name, nextHistory);
          }
          return {
            status: ok ? 'ok' : 'error',
            reply: reply || (ok ? 'Done.' : String(turnRes?.error || 'Lead turn failed.')),
            sessionId: turnRes?.sessionId || (poolLead.sessionId && poolLead.sessionId !== 'pending' ? poolLead.sessionId : `${key}:${poolLead.name}`),
            seconds: (Date.now() - t0) / 1000,
          };
        },
      });
    } finally {
      if (prevRoot === undefined) delete process.env.TEAA_INSTANCE_ROOT;
      else process.env.TEAA_INSTANCE_ROOT = prevRoot;
    }
    adapters.set(key, holder);
    return holder;
  }

  async function runTurn({
    lead,
    prompt,
    mode = 'act',
    workspace,
    knowledgeConfig = null,
    liveModel = null,
    readAvailableModels,
    executePoolLead,
    onAck = null,
    onProgress = null,
    onPoolUpdate = null,
  }) {
    if (!resolvedAdapterDir) return { ok: false, skipped: true, reason: 'external_adapter_not_installed' };
    const holder = await ensureAdapter(lead, { workspace, knowledgeConfig, liveModel, readAvailableModels, executePoolLead });
    if (!holder?.adapter) return { ok: false, skipped: true, reason: 'external_adapter_unavailable' };
    const turnMode = String(mode || '').toLowerCase() === 'read' ? 'READ' : 'ACT';
    const ackText = holder.ACK_TEXT[turnMode] || holder.ACK_TEXT.ACT;
    try { onAck?.(ackText); } catch {}
    const events = [];
    const res = await holder.adapter.run(
      String(lead.id),
      String(prompt || ''),
      (ev) => {
        events.push(ev);
        try { onProgress?.(ev); } catch {}
        if (ev?.type === 'progress' && /^(?:route |spawn |working |retire |replace )/.test(String(ev.text || ''))) {
          const snap = readExternalPoolSnapshot(holder.poolRoot, String(lead.id));
          if (snap) {
            try { onPoolUpdate?.(snap); } catch {}
          }
        }
      },
      turnMode,
      {},
    );
    const snap = readExternalPoolSnapshot(holder.poolRoot, String(lead.id));
    if (snap) {
      try { onPoolUpdate?.(snap); } catch {}
    }
    return {
      ok: res?.code === 0,
      code: res?.code ?? 1,
      text: String(res?.text || '').trim(),
      error: res?.error || null,
      events,
      poolSnapshot: snap,
    };
  }

  function snapshotForLead(leadId) {
    if (!resolvedAdapterDir || !leadId) return null;
    return readExternalPoolSnapshot(poolDirForLead(leadId), String(leadId));
  }

  return {
    enabled: Boolean(resolvedAdapterDir),
    adapterDir: resolvedAdapterDir,
    runTurn,
    snapshotForLead,
  };
}

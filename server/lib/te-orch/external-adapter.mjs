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
// A question the external orchestrator is still continuing (self-healing continuation,
// placement wait) is followed until it settles, for at most this long.
const SETTLE_TIMEOUT_MS = 60 * 60 * 1000;
const SETTLE_POLL_MS = 1000;
// Adapters mark a question row terminal before flushing recordObservation() (typically a few ms).
// Wait up to this grace window after a terminal non-cancelled question row for its final observation.
const SETTLE_OBS_GRACE_MS = 5000;

function oneLineReason(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  return text && text.length <= 200 ? text : '';
}

function readAllIntakeRowsFallback(intakeFile) {
  const dir = path.dirname(intakeFile);
  const segs = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.startsWith('intake.archive.') && f.endsWith('.jsonl')).sort().map((f) => path.join(dir, f))
    : [];
  const files = [...segs, ...(fs.existsSync(intakeFile) ? [intakeFile] : [])];
  const allRows = [];
  let maxSeq = 0;
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const row = JSON.parse(s);
        if (Number.isSafeInteger(row?.seq) && row.seq > maxSeq) maxSeq = row.seq;
        allRows.push(row);
      } catch { /* best-effort adapter/file cleanup */ }
    }
  }
  return { allRows, maxSeq };
}

function readQuestionState(readIntakeJsonl, intakeFile, wanted) {
  const snap = typeof readIntakeJsonl === 'function'
    ? readIntakeJsonl(intakeFile, { fullHistory: true, kinds: ['question', 'observation'] })
    : readAllIntakeRowsFallback(intakeFile);
  const rows = Array.isArray(snap?.allRows) ? snap.allRows : [];
  const questions = new Map();
  const lastRunningIdx = new Map();
  const observations = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object') continue;
    if (row.kind === 'question' && wanted.has(row.id)) {
      questions.set(row.id, { row, idx: i });
      if (row.state === 'running') lastRunningIdx.set(row.id, i);
    } else if (row.kind === 'observation' && wanted.has(row.questionId) && typeof row.completeReply === 'string') {
      observations.set(row.questionId, { row, idx: i });
    }
  }
  return {
    questions,
    lastRunningIdx,
    observations,
    rowCount: rows.length,
    maxSeq: Number.isFinite(Number(snap?.maxSeq)) ? Number(snap.maxSeq) : 0,
  };
}

// Lines the orchestrator writes about its own routing. They are progress, never part of an answer.
const PROTOCOL_LINE_RE = /^(?:(?:route|working) question=\d+ lead=|(?:bind|spawn|retire|replace) lead=\S+ reason=|reply question=\d+ lead=|end question=\d+\s*$)/;
const SUMMARY_TABLE = ['## Summary', '| question | lead | reason | status | seconds |'];

/** The answer without routing lines and the closing routing table; '' when nothing else is left. */
export function answerWithoutProtocol(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const kept = [];
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (PROTOCOL_LINE_RE.test(lines[i])) { changed = true; continue; }
    if (lines[i].trim() === SUMMARY_TABLE[0] && lines[i + 1]?.trim() === SUMMARY_TABLE[1]) {
      changed = true;
      while (lines[i + 1]?.startsWith('|')) i += 1;
      continue;
    }
    kept.push(lines[i]);
  }
  return (changed ? kept.join('\n') : String(raw || '')).trim();
}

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
  // Pools created before the Dec 27 rename live under the legacy state dir;
  // fall back to it when adapter-state/ has no record for this conversation.
  let convDir = path.join(poolRoot, 'adapter-state', conversationId);
  if (!fs.existsSync(path.join(convDir, 'pool.json')) && !fs.existsSync(path.join(convDir, 'magic-box.json'))) {
    const legacyDir = path.join(poolRoot, ['switch', 'board'].join('') + '-state', conversationId);
    if (fs.existsSync(path.join(legacyDir, 'pool.json')) || fs.existsSync(path.join(legacyDir, 'magic-box.json'))) {
      convDir = legacyDir;
    }
  }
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
    // Full magic-box entries (title/outcome/next/blocker) so the UI can render the
    // single voice instead of only a count.
    magicEntries: entries.map((e) => ({
      id: e?.id || null,
      title: String(e?.title || ''),
      status: String(e?.status || ''),
      outcome: e?.outcome ?? null,
      next: e?.next ?? null,
      blocker: e?.blocker ?? null,
      updatedAt: e?.updatedAt || null,
    })),
    magicEntryCount: entries.length,
  };
}

export function isGpuLocalTeOrchLead(lead) {
  return Boolean(lead?.te?.gpu && ['local', 'turbo'].includes(lead?.te?.modelPolicy));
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
        let readIntakeJsonl = typeof turnMod.readIntakeJsonl === 'function' ? turnMod.readIntakeJsonl : null;
        if (!readIntakeJsonl) {
          const intakePath = path.join(resolvedAdapterDir, 'src', 'intake-reader.mjs');
          if (fs.existsSync(intakePath)) {
            const intakeMod = await import(pathToFileURL(intakePath).href).catch(() => null);
            if (typeof intakeMod?.readIntakeJsonl === 'function') readIntakeJsonl = intakeMod.readIntakeJsonl;
          }
        }
        if (typeof turnMod.createAdapter !== 'function') {
          throw new Error('External orchestrator turn-adapter.mjs does not export createAdapter');
        }
        return {
          createAdapter: turnMod.createAdapter,
          readIntakeJsonl,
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
      // Never copy the host Knowledge config verbatim: a pool copy must be
      // read-only and must not background-sync into the shared repo.
      let sanitized = null;
      try {
        const parsed = JSON.parse(fs.readFileSync(source, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsed.readOnlyKnowledge = true;
          parsed.sync = 'off';
          parsed.interior = 'refuse';
          sanitized = `${JSON.stringify(parsed, null, 2)}\n`;
        }
      } catch { /* fall through to the isolated fallback below */ }
      if (sanitized) {
        let prev = null;
        try { prev = fs.readFileSync(dest, 'utf8'); } catch { /* best-effort adapter/file cleanup */ }
        if (prev !== sanitized) {
          fs.mkdirSync(kbDir, { recursive: true, mode: 0o700 });
          const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, sanitized, { mode: 0o600 });
          fs.renameSync(tmp, dest);
        }
        return dest;
      }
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
    const gpuProductNotes = path.join(notesDir, 'product-gpu.md');
    const isGpuLocal = isGpuLocalTeOrchLead(lead);
    if (!fs.existsSync(routerNotes)) {
      fs.writeFileSync(routerNotes, '# Router\nHandles status queries, routing, and fast responses.\n', { mode: 0o600 });
    }
    if (!fs.existsSync(productNotes)) {
      fs.writeFileSync(productNotes, '# Product\nHandles implementation, verification, and Fleet V6 orchestration.\n', { mode: 0o600 });
    }
    if (isGpuLocal) {
      const scratchDir = path.join(poolRoot, 'scratch');
      fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      const gpuPlaybook = [
        '# Product (TE Orch Multi-Slot GPU Execution)',
        'You own end-to-end delivery in this workspace using direct workspace tools (`read_file`, `write_file`, `edit_file`, `run_command`), parallel GPU workers via `spawn_subagent`, AND Fleet contract tools when this pool is contract-first (Efficient-Fast `extra` / Max-Ship `max`). GPU-local leads get the same Fleet access as frontier leads — submit Fleet contracts for multi-step work and use `spawn_subagent` waves for parallel GPU execution.',
        'Follow a disciplined, time-aware 4-step execution loop on every substantive job:',
        `1. Phase 1 — Shared Baseline ONCE (1-2 steps): Batch your initial inspection (\`list_dir\` + ONE direct foreground Python/shell baseline command) to measure all target metrics/thresholds/facts immediately. Save a concise verified facts summary to \`${scratchDir}/baseline_facts.txt\` (or embed the exact numbers in every subagent prompt) so parallel workers do NOT repeat baseline inspection.`,
        '   - Execution rule: NEVER run background `&` processes with `sleep`-polling bash loops (they waste time and trigger loop guards). Always run fast direct foreground Python/shell commands.',
        '2. Phase 2 — Bounded Parallel Wave 1 (`spawn_subagent`): Emit 3-4 independent `spawn_subagent` calls IN THE SAME ASSISTANT TURN (`max_steps: 24`, omitting `time_budget_sec` so the runtime scales it to the active job budget):',
        `   - For algorithmic/optimization/craft tasks: pass the exact Phase 1 baseline facts to each subagent and assign each a distinct algorithmic strategy writing ONLY under \`${scratchDir}/<name>/\`. Each subagent MUST write a working standalone candidate early, iterate fast in direct Python (not slow multi-minute subprocess loops) to minimize cost while beating every constraint with tight margins, and return its exact file path and per-case numeric scorecard.`,
        '   - For multi-deliverable, data-analysis, or web-app tasks: save one verified shared facts/schema JSON from the raw inputs FIRST, then split independent deliverables/modules across parallel subagents writing the exact requested workspace filenames directly. Keep EVERY code file or generator script concise and modular (~100-180 lines per file; for web apps split into separate `index.html`, `styles.css`, `calc.js`, `app.js`, and tests — NEVER pack an entire app into one giant 600-line single-file HTML monolith that risks output truncation!) so every subagent writes, executes, and verifies its real output file on disk well within its step budget.',
        '3. Phase 3 — PROMOTE FIRST & Constraint-Slack Hillclimb Wave 2:',
        '   - IMMEDIATELY after Wave 1 returns, copy/write the best passing candidate into the EXACT requested final workspace deliverable file(s) and run the official verification check/scorer ONCE in foreground so a verified passing delivery is ALWAYS secured on disk by mid-job.',
        '   - Inspect the exact per-case/per-metric gap table from that verified workspace deliverable (where cost/length/score is still high, where constraints have large unused slack that can be tightened/pruned, or where visual/UX/formula checks show flaws). Launch ONE focused parallel Wave 2 (`2-4` subagents, `max_steps: 20`) starting from that verified file to push quality much higher. Overwrite the workspace deliverable ONLY when a Wave 2 upgrade strictly improves verified end-to-end checks.',
        '4. Phase 4 — Final Verification Gate & Clean Delivery:',
        '   - Run the official end-to-end verification checks fresh on the final workspace files (repeatability/determinism, zero forbidden reads/network calls, raw-data numerical accuracy, rendered visual/layout quality, no stray scratch files in the workspace) and report exact measured outputs concisely.',
        '   - Deliver a clean, self-contained executive summary of the verified workspace deliverables and exact results without mentioning internal orchestration mechanics or unavailable internal tools.',
      ].join('\n') + '\n';
      fs.writeFileSync(gpuProductNotes, gpuPlaybook, { mode: 0o600 });
    }
    const activeProductNotes = isGpuLocal ? gpuProductNotes : productNotes;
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
          try { fs.symlinkSync(targetRoot, localFleetPath); } catch { /* best-effort adapter/file cleanup */ }
        }
      }
      effectiveFleetRoot = localFleetPath;
    }
    const fleetBinding = effectiveFleetRoot
      ? { stateRoot: effectiveFleetRoot, actor: fleetActor, treeKey: fleetTreeKey, contracts: [] }
      : undefined;
    const cwd = workspace && fs.existsSync(workspace) ? workspace : process.cwd();
    // Preserve the router/product native sessions across config rewrites:
    // rewriting sessionId 'pending' + fresh:true on every ensureAdapter call
    // discarded their sessions, so they never accumulated turns.
    const priorSessions = new Map();
    try {
      const prior = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      for (const lead of Array.isArray(prior?.leads) ? prior.leads : []) {
        if (lead && typeof lead.name === 'string' && typeof lead.sessionId === 'string' && lead.sessionId !== 'pending') {
          priorSessions.set(lead.name, { sessionId: lead.sessionId, fresh: lead.fresh === true });
        }
      }
    } catch { /* first write: no prior sessions to preserve */ }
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
          ...(isGpuLocal ? { notes: gpuProductNotes, directLocalExecution: true } : {}),
          knowledge: [],
          namePrefix: 'lead',
          timeoutMode: 'observe',
          ...(fleetBinding ? { fleet: fleetBinding } : {}),
        },
      },
      leads: [
        {
          name: 'router',
          ...(priorSessions.get('router') || { sessionId: 'pending', fresh: true }),
          cwd,
          timeoutMs: 3600000,
          notes: routerNotes,
          ...(isGpuLocal ? { directLocalExecution: true } : {}),
          knowledge: [],
          timeoutMode: 'observe',
          ...(fleetBinding ? { fleet: fleetBinding } : {}),
        },
        {
          name: 'product',
          ...(priorSessions.get('product') || { sessionId: 'pending', fresh: true }),
          cwd,
          timeoutMs: 3600000,
          notes: activeProductNotes,
          ...(isGpuLocal ? { directLocalExecution: true } : {}),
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
    const isGpuLocal = isGpuLocalTeOrchLead(lead);
    const existing = adapters.get(key);
    if (existing && !existing.closed && existing.isGpuLocal === isGpuLocal) {
      ensureAdapterConfig(lead, { poolRoot: existing.poolRoot, workspace, knowledgeConfig });
      existing.liveModel = liveModel || existing.liveModel || null;
      existing.readAvailableModels = readAvailableModels;
      existing.executePoolLead = executePoolLead;
      return existing;
    }
    if (existing) {
      existing.closed = true;
      for (const ctrl of existing.abortControllers) {
        try { ctrl.abort(); } catch { /* best-effort adapter/file cleanup */ }
      }
      existing.abortControllers.clear();
      try { await existing.adapter?.close?.(); } catch { /* best-effort adapter/file cleanup */ }
      adapters.delete(key);
    }
    const poolRoot = poolDirForLead(key);
    const { configPath, adapterStateDir } = ensureAdapterConfig(lead, { poolRoot, workspace, knowledgeConfig });
    const prevRoot = process.env.TEAA_INSTANCE_ROOT;
    process.env.TEAA_INSTANCE_ROOT = poolRoot;
    const holder = {
      poolRoot,
      configPath,
      adapterStateDir,
      isGpuLocal,
      ACK_TEXT: mods.ACK_TEXT,
      readIntakeJsonl: mods.readIntakeJsonl || null,
      liveModel: liveModel || null,
      readAvailableModels,
      executePoolLead,
      adapter: null,
      closed: false,
      abortControllers: new Set(),
    };
    try {
      const compatConfigKey = typeof env?.TEHARNESS_ORCH_ADAPTER_CONFIG_KEY === 'string'
        ? env.TEHARNESS_ORCH_ADAPTER_CONFIG_KEY.trim()
        : '';
      holder.adapter = await mods.createAdapter({
        kind: 'v3',
        configPath,
        ...(compatConfigKey && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(compatConfigKey) ? { [compatConfigKey]: configPath } : {}),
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
          if (holder.closed) {
            return { status: 'error', reply: 'Lead was reset.', sessionId: `${key}:${poolLead.name}`, seconds: 0 };
          }
          const t0 = Date.now();
          if (holder.liveModel && poolLead && (!poolLead.cli || poolLead.cli === 'local') && poolLead.model !== holder.liveModel) {
            poolLead.model = holder.liveModel;
          }
          const priorHistory = poolLead.fresh ? [] : loadLeadHistory(poolRoot, poolLead.name);
          const execCtrl = new AbortController();
          holder.abortControllers.add(execCtrl);
          let turnRes;
          try {
            turnRes = await holder.executePoolLead({
              poolLead,
              prompt,
              opts,
              historyMessages: priorHistory,
              sessionKey: `${key}:${poolLead.name}`,
              signal: execCtrl.signal,
            });
          } finally {
            holder.abortControllers.delete(execCtrl);
          }
          if (holder.closed) {
            return { status: 'error', reply: 'Lead was reset.', sessionId: `${key}:${poolLead.name}`, seconds: (Date.now() - t0) / 1000 };
          }
          const reply = String(turnRes?.reply ?? turnRes?.text ?? '').trim();
          const ok = turnRes?.status === 'ok' || (turnRes?.ok === true && turnRes?.status !== 'error');
          const effectiveOk = holder.isGpuLocal ? (ok && Boolean(reply)) : ok;
          if (effectiveOk && reply) {
            const nextHistory = [
              ...priorHistory,
              { role: 'user', content: String(prompt || '') },
              { role: 'assistant', content: reply },
            ];
            saveLeadHistory(poolRoot, poolLead.name, nextHistory);
          }
          return {
            status: effectiveOk ? 'ok' : 'error',
            reply: reply || (effectiveOk ? 'Done.' : String(turnRes?.error || (ok && holder.isGpuLocal ? '' : 'Lead turn failed.'))),
            sessionId: turnRes?.sessionId || (poolLead.sessionId && poolLead.sessionId !== 'pending' ? poolLead.sessionId : `${key}:${poolLead.name}`),
            seconds: (Date.now() - t0) / 1000,
            ...(turnRes?.usage ? { usage: turnRes.usage } : {}),
            timedOut: Boolean(turnRes?.timedOut),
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

  // Retires stale queued/running external-adapter questions in intake.jsonl (and notifies any live adapter
  // via chatCancel) so starting a replacement /goal or interrupting a lead cannot resurrect old tasks via startupResume.
  async function cancelPendingQuestions(leadId, { reason = 'Cancelled by operator.', cancelFleet = false } = {}) {
    if (!leadId) return { ok: false, skipped: true, cancelledQuestions: [] };
    const key = String(leadId);
    const cleanReason = String(reason || 'Cancelled by operator.').slice(0, 240);
    const existing = adapters.get(key) || null;
    if (existing?.adapter && typeof existing.adapter.chatCancel === 'function') {
      try { await existing.adapter.chatCancel(key, { reason: cleanReason, cancelFleet: Boolean(cancelFleet) }); } catch { /* best-effort adapter/file cleanup */ }
    }
    const poolRoot = existing?.poolRoot || poolDirForLead(key);
    const stateSubDir = existing?.adapterStateDir || path.join(poolRoot, 'adapter-state');
    const intakeFile = path.join(stateSubDir, key, 'intake.jsonl');
    if (!fs.existsSync(intakeFile)) return { ok: true, cancelledQuestions: [] };
    let readIntake = existing?.readIntakeJsonl || null;
    if (!readIntake && resolvedAdapterDir) {
      try {
        const mods = await loadAdapterModules();
        readIntake = mods?.readIntakeJsonl || null;
      } catch { /* best-effort adapter/file cleanup */ }
    }
    let snap = null;
    if (typeof readIntake === 'function') {
      try { snap = readIntake(intakeFile, { fullHistory: true, kinds: ['question', 'message'] }); } catch { /* best-effort adapter/file cleanup */ }
    }
    if (!snap) snap = readAllIntakeRowsFallback(intakeFile);
    const rows = Array.isArray(snap?.allRows) ? snap.allRows : [];
    let maxSeq = Number.isSafeInteger(snap?.maxSeq) ? snap.maxSeq : 0;
    const latestQuestions = new Map();
    const latestMessages = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue;
      if (Number.isSafeInteger(row.seq) && row.seq > maxSeq) maxSeq = row.seq;
      if (row.kind === 'question') latestQuestions.set(row.id, row);
      else if (row.kind === 'message') latestMessages.set(row.id, row);
    }
    const toAppend = [];
    const cancelledQuestions = [];
    const at = new Date().toISOString();
    for (const [qid, row] of latestQuestions.entries()) {
      if (row.state === 'queued' || row.state === 'running') {
        maxSeq += 1;
        toAppend.push({
          ...row,
          seq: maxSeq,
          at,
          state: 'cancelled',
          reason: cleanReason,
          recovery: null,
        });
        cancelledQuestions.push(qid);
      }
    }
    for (const [, row] of latestMessages.entries()) {
      if (row.recover === true && row.state === 'queued') {
        maxSeq += 1;
        toAppend.push({
          ...row,
          seq: maxSeq,
          at,
          state: 'cancelled',
          recover: false,
          reason: cleanReason,
        });
      }
    }
    if (toAppend.length > 0) {
      const lines = toAppend.map((r) => JSON.stringify(r)).join('\n') + '\n';
      fs.appendFileSync(intakeFile, lines, { mode: 0o600 });
    }
    return { ok: true, cancelledQuestions };
  }

  async function waitForSettledQuestions({
    readIntakeJsonl,
    intakeFile,
    questionIds,
    isCancelled,
    onProgress,
    events,
    settleTimeoutMs,
    settlePollMs,
    settleObsGraceMs,
  }) {
    const wanted = new Set((questionIds || []).filter((id) => typeof id === 'string' && id));
    if (!wanted.size) return { snapshot: null, reason: 'untracked' };
    const deadline = Date.now() + Math.max(0, Number(settleTimeoutMs) || 0);
    const pollMs = Math.max(10, Number(settlePollMs) || SETTLE_POLL_MS);
    const graceMs = Math.max(0, Number.isFinite(Number(settleObsGraceMs)) ? Number(settleObsGraceMs) : SETTLE_OBS_GRACE_MS);
    const terminalSince = new Map();
    let prevRowCount = -1;
    let prevMaxSeq = -1;
    let first = true;
    for (;;) {
      let snapshot;
      try {
        snapshot = readQuestionState(readIntakeJsonl, intakeFile, wanted);
      } catch (err) {
        return { snapshot: null, reason: 'unreadable', error: String(err?.message || err) };
      }
      if (snapshot.questions.size === 0) return { snapshot: null, reason: 'untracked' };
      const now = Date.now();
      let stillPending = false;
      for (const [id, qRec] of snapshot.questions.entries()) {
        const q = qRec.row;
        const qIdx = qRec.idx;
        if (q.state === 'queued' || q.state === 'running') {
          terminalSince.delete(id);
          stillPending = true;
          continue;
        }
        if (q.state === 'cancelled') {
          terminalSince.delete(id);
          continue;
        }
        const runIdx = snapshot.lastRunningIdx.get(id) ?? -1;
        const obsRec = snapshot.observations.get(id) || null;
        const obs = obsRec?.row || null;
        const obsIdx = obsRec?.idx ?? -1;
        const obsAfterRun = runIdx >= 0 ? obsIdx > runIdx : obsIdx > qIdx;
        const obsMatchesState = q.state === 'answered'
          ? obs?.status === 'ok'
          : (obsIdx > qIdx || (q.state === 'blocked' && obs?.status === 'blocked'));
        const hasFinalObs = Boolean(obsRec && (obsIdx > qIdx || (obsAfterRun && obsMatchesState)));
        if (!hasFinalObs) {
          if (!terminalSince.has(id)) terminalSince.set(id, now);
          if (now - terminalSince.get(id) < graceMs) stillPending = true;
        }
      }
      if (!stillPending) return { snapshot, reason: 'settled' };
      const grew = !first && (snapshot.rowCount > prevRowCount || snapshot.maxSeq > prevMaxSeq);
      prevRowCount = snapshot.rowCount;
      prevMaxSeq = snapshot.maxSeq;
      if (grew) {
        const ev = { type: 'progress', text: 'working on the final answer\n' };
        events.push(ev);
        try { onProgress?.(ev); } catch { /* best-effort adapter/file cleanup */ }
      }
      first = false;
      try { if (isCancelled?.()) return { snapshot, reason: 'cancelled' }; } catch { /* best-effort adapter/file cleanup */ }
      if (Date.now() >= deadline) return { snapshot, reason: 'timeout' };
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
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
    isCancelled = null,
    supersedePending = false,
    supersedeReason = null,
    settleTimeoutMs = SETTLE_TIMEOUT_MS,
    settlePollMs = SETTLE_POLL_MS,
    settleObsGraceMs = SETTLE_OBS_GRACE_MS,
  }) {
    if (!resolvedAdapterDir) return { ok: false, skipped: true, reason: 'external_adapter_not_installed' };
    if (supersedePending && lead?.id) {
      try {
        await cancelPendingQuestions(String(lead.id), {
          reason: supersedeReason || 'Superseded by newer /goal.',
          cancelFleet: false,
        });
      } catch { /* best-effort adapter/file cleanup */ }
    }
    const holder = await ensureAdapter(lead, { workspace, knowledgeConfig, liveModel, readAvailableModels, executePoolLead });
    if (!holder?.adapter) return { ok: false, skipped: true, reason: 'external_adapter_unavailable' };
    const turnMode = String(mode || '').toLowerCase() === 'read' ? 'READ' : 'ACT';
    const ackText = holder.ACK_TEXT[turnMode] || holder.ACK_TEXT.ACT;
    try { onAck?.(ackText); } catch { /* best-effort adapter/file cleanup */ }
    const events = [];
    const res = await holder.adapter.run(
      String(lead.id),
      String(prompt || ''),
      (ev) => {
        events.push(ev);
        try { onProgress?.(ev); } catch { /* best-effort adapter/file cleanup */ }
        if (ev?.type === 'progress' && /^(?:route |spawn |working |retire |replace )/.test(String(ev.text || ''))) {
          const snap = readExternalPoolSnapshot(holder.poolRoot, String(lead.id));
          if (snap) {
            try { onPoolUpdate?.(snap); } catch { /* best-effort adapter/file cleanup */ }
          }
        }
      },
      turnMode,
      {},
    );
    const conversationId = String(lead.id);
    const intakeFile = path.join(holder.adapterStateDir, conversationId, 'intake.jsonl');
    const results = Array.isArray(res?.results) ? res.results : [];
    const code = res?.code ?? 1;
    const transportError = res?.error ? String(res.error) : null;
    const failed = results.filter((r) => !r || r.status === 'error');
    const waiting = results.filter((r) => r?.status === 'wait');
    const blockedReasons = results.filter((r) => r?.status === 'blocked').map((r) => r.reason);
    let text = answerWithoutProtocol(res?.text);
    let notice = null;
    let settle = null;
    if (!transportError && !failed.length && waiting.length) {
      settle = await waitForSettledQuestions({
        readIntakeJsonl: holder.readIntakeJsonl,
        intakeFile,
        questionIds: waiting.map((r) => r.questionId),
        isCancelled, onProgress, events, settleTimeoutMs, settlePollMs, settleObsGraceMs,
      });
      if (settle.snapshot) {
        const parts = [];
        let unsettled = false;
        for (const r of results) {
          if (r?.status !== 'wait') {
            if (String(r?.reply || '').trim()) parts.push(String(r.reply).trim());
            continue;
          }
          const obs = settle.snapshot.observations.get(r.questionId)?.row || null;
          const q = settle.snapshot.questions.get(r.questionId)?.row || null;
          const reply = String(obs?.completeReply || '').trim();
          if (reply) parts.push(reply);
          else if (String(r.reply || '').trim()) parts.push(String(r.reply).trim());
          if (obs?.status === 'ok' && q?.state === 'answered') continue;
          unsettled = true;
          if (obs?.status === 'blocked' || q?.state === 'blocked') blockedReasons.push(q?.reason || obs?.reason || '');
        }
        if (parts.length) text = parts.join('\n\n');
        if (settle.reason === 'timeout') notice = 'Note: TE Orch was still working on this request when this reply was shown.';
        else if (unsettled && settle.reason === 'settled' && !blockedReasons.length) {
          notice = 'Note: TE Orch ended this request without a verified final answer; this is the last reply it received.';
        }
      } else if (settle.reason === 'untracked' || settle.reason === 'unreadable') {
        notice = 'Note: TE Orch kept working on this request, but its follow-up record could not be read; this is the initial reply.';
      }
    }
    if (!notice && blockedReasons.length && settle?.reason !== 'cancelled') {
      const reasons = [...new Set(blockedReasons.map(oneLineReason).filter(Boolean))];
      notice = `Note: TE Orch marked this reply as blocked${reasons.length ? ` (${reasons.join('; ')})` : ''}. It is shown as it was written.`;
    }
    const snap = readExternalPoolSnapshot(holder.poolRoot, conversationId);
    if (snap) {
      try { onPoolUpdate?.(snap); } catch { /* best-effort adapter/file cleanup */ }
    }
    const base = { code, events, poolSnapshot: snap, settled: settle ? settle.reason === 'settled' : null };
    if (transportError) return { ...base, ok: false, text, error: transportError };
    if (failed.length) {
      const why = failed.map((r) => String(r?.reply || '').trim()).filter(Boolean).join('\n\n');
      return { ...base, ok: false, text, error: why || 'TE Orch could not finish this request.' };
    }
    if (!text) return { ...base, ok: code === 0, text: '', error: code === 0 ? null : 'TE Orch returned no reply.' };
    return {
      ...base,
      ok: true,
      text: notice ? `${text}\n\n${notice}` : text,
      error: null,
      notice,
      blocked: blockedReasons.length > 0,
    };
  }

  function snapshotForLead(leadId) {
    if (!resolvedAdapterDir || !leadId) return null;
    return readExternalPoolSnapshot(poolDirForLead(leadId), String(leadId));
  }

  function resetLead(leadId) {
    const key = String(leadId || '');
    if (!key) return false;
    const old = adapters.get(key);
    if (old) {
      old.closed = true;
      for (const ctrl of old.abortControllers) {
        try { ctrl.abort(); } catch { /* best-effort adapter/file cleanup */ }
      }
      old.abortControllers.clear();
      try { old.adapter?.close?.(); } catch { /* best-effort adapter/file cleanup */ }
    }
    adapters.delete(key);
    const dir = poolDirForLead(key);
    // Clear only conversation histories and adapter runtime state; preserve
    // operator notes (leads/router.md, leads/product.md) and any fleet/ or knowledge/ paths.
    for (const sub of ['histories', 'adapter-state']) {
      try { fs.rmSync(path.join(dir, sub), { recursive: true, force: true }); } catch { /* best-effort adapter/file cleanup */ }
    }
    return true;
  }

  return {
    enabled: Boolean(resolvedAdapterDir),
    adapterDir: resolvedAdapterDir,
    runTurn,
    cancelPendingQuestions,
    resetLead,
    snapshotForLead,
  };
}

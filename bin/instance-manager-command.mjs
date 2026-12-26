// First-Class CLI: `teharness instance-manager` (aliases: `im`, `instances`)
// Unified Instance Manager CLI: Your GPUs (Local + Colab), ToolsEnabled GPU Rentals
// (Nebius & Vast.ai Secure Cloud), ~7 presets per model per card + custom fine-tune,
// live preflight/warnings, 1-click Join/Attach, parallel GPU racing, and in-place hot-swap.

import {
  DEFAULT_MODEL_FAMILY,
  formatInstanceTokens, parseInstanceTokens, parseInstanceCount, instanceRateLabel, instanceUsageLabel,
  formatSlotModelPreset,
  FLASH_NEXT_MODEL_FAMILY,
  MODEL_FAMILIES,
  MODEL_FAMILY_ORDER,
  MODEL_INSTANCE_TARGETS,
  INSTANCE_MANAGER_PRESETS,
  CANONICAL_CARDS,
  CANONICAL_MODELS,
  CANONICAL_PRESETS,
  TARGET_BY_ID,
  normalizeModelFamily,
  getCanonicalPresetsForCardModel,
  resolveCanonicalCard,
  canonicalPresetToCompat,
  getInstanceManagerPresets,
  resolveAnyPreset,
  formatInstanceSummary,
  formatCloudAccountsSummary,
  colabAccountRows,
  colabAccountShortStatus,
  parseColabAccountArgs,
  setLaunchChecks,
  withLaunchCheck,
} from '../server/lib/model-instances.mjs';
import {
  bearer,
  hubAuthHeaders,
} from '../server/lib/operator-auth.mjs';
import { resolveHarnessStateDir } from '../server/lib/state-folder.mjs';

const USAGE = `TEHarness Unified GPU Instance Manager

Usage:
  teharness instance-manager                         Open interactive TUI Instances view (TTY) or status
  teharness im status [--json]                       Show unified GPU pool (Your GPUs + ToolsEnabled GPU Rentals)
  teharness im pricing [--refresh] [--json]          Show active Colab account usage and identified GPU rates (CU/h)
  teharness im rentals [offers] [--vendor all|nebius|vast] [--spot|--on-demand] [--region <r>] [--refresh] [--json]
                                                     Show live ToolsEnabled GPU Rentals (Nebius + Vast.ai Secure Cloud)
  teharness im rentals models [--vram <GB>] [--ram <GB>] [--vendor nebius|vast] [--card-id <id>] [--json]
                                                     List models & presets for a ToolsEnabled GPU Rental card
  teharness im rentals quote --gpu <platform> --host-preset <preset> --region <r> --model <tag> --minutes <n>
                             [--vendor nebius|vast] [--offer <n>] [--spot|--on-demand] [--preset <id>] [fine-tune flags] [--json]
                                                     Live USD/h quote & preflight warnings (rents nothing)
  teharness im rentals rent  --gpu <platform> --host-preset <preset> --region <r> --model <tag> --minutes <n>
                             [--vendor nebius|vast] [--offer <n>] [--spot|--on-demand] [--preset <id>] [fine-tune flags]
                             --confirm <RENT|RENT UNSAFE> --max-usd-hr <rate> [--json]
                                                     Launch confirmed Nebius or Vast.ai Secure Cloud rental
  teharness im rentals active [--json]               Show active & starting ToolsEnabled GPU Rentals (Nebius + Vast.ai)
  teharness im rentals stop <id|unit> [--delete-files] [--json]
                                                     Stop a ToolsEnabled GPU Rental or starting rental unit. Without
                                                     --delete-files it says what is deleted and charged, and stops nothing
  teharness im rentals join <id> [--bind <leadId>] [--instance-slots <n>] [--json]
                                                     Connect a TEHarness lead to a running Nebius or Vast.ai rental
  teharness im presets [gpu] [--model-family <f>] [--instance-slots <n>] [--json]
                                                     Browse quick-and-usable presets per model per card
  teharness im estimate <gpu> [--model-family <f>] [--preset <id>] [fine-tune flags] [--json]
                                                     Evaluate VRAM/RAM/Solo+Agg tok/s and accurate warnings
  teharness im detach <leadId> [--if-managed <id>] [--delete-files] [--json]
                                                     Disconnect one lead and keep its chat. A rented GPU can turn off
                                                     without its last lead or window, which deletes everything on it.
                                                     Then this, like every command that moves the lead to another GPU,
                                                     says so and changes nothing without --delete-files
  teharness im tools <leadId> [off|on|full|name]     Show or change tools for a connected GPU lead
  teharness im limit <leadId> <16K|auto>             Set reply tokens per model call for this lead
  teharness im join [0|1|2|desktop] [--bind <leadId>] [--name "<name>"] [--json]
                                                     Open a new lead or bind an existing lead on this GPU
  teharness im race [--targets g4,a100,h100] [--slot auto|1|2] [--model-family <f>] [--instance-slots <n>] [--warm-only] [--json]
                                                     Race multiple Colab GPUs in parallel (winner boots, losers cancel)
  teharness im preset <id> [--slot auto|1|2] [fine-tune overrides] [--warm-only] [--bind <leadId>] [--name "<name>"] [--json]
                                                     Launch any preset (with optional custom overrides)
  teharness im hot-swap <preset-id> [--slot 0|1|2] [fine-tune overrides] [--force] [--json]
                                                     In-place preset reload on live GPU with attached-lead shrink guard
  teharness im <gpu> [--model-family <f>] [fine-tune flags] [--slot auto|1|2] [--warm-only] [--json]
                                                     Launch target GPU (desktop, t4, l4, a100-40, a100, g4, h100)
  teharness im stop <0|1|2|desktop|all> [--force] [--json]
                                                     Stop Colab slot(s) or Desktop slot cleanly
  teharness im account [status|<key>|auto|free <key> [session]] [--json]
                                                     Inspect/rotate cloud GPU accounts or free an allocation

Aliases:
  teharness im nebius [...]                          Alias for \`teharness im rentals offers [...]\`
  teharness im managed <list|models|quote|rent|rentals|stop|join> [...]
                                                     Alias for \`teharness im rentals <...>\`

Fine-Tune & Connection Options:
  --vendor <all|nebius|vast>  Filter or select ToolsEnabled GPU Rentals vendor (Vast is Secure Cloud only)
  --preset <id>               Starting preset ID (freely customizable with any flag below)
  --engine <name>             Runtime backend (auto, llama.cpp, tesolo-v3, vllm, ollama)
  --quant <q>                 Model quantization (e.g. UD-IQ4_XS, UD-Q6_K_XL, TEQ1-ACTIVE)
  --engram <auto|cpu|gpu>     Engram / PLE weight placement
  --ctx <tokens>              Context length / unified pool (accepts 128K, 1M, or exact token count)
  --kv-type <type>            KV cache precision (auto, f16, f8_e4m3, q8_0, q8_0/q4_0, q4_0, h_q4_0)
  --kv-pool <tokens>          Unified KV cache token pool (for rentals)
  --slots <n>                 Concurrent inference requests at the model server
  --instance-slots <n>        Concurrent TEHarness leads sharing the GPU
  --output-limit <tokens>     Reply tokens per model call (defaults to 8K)
  --idle-timeout <min>        Idle auto-stop in whole minutes (default 15 cloud/rental, 0 disables)
  --subagents <n>             Concurrent subagents per lead (0 for solo)
  --depth <auto|1..16>        Collective depth
  --spawn-depth <0..8>        Subagent spawn nesting depth
  --parent-comp <tokens>      Parent context compaction threshold
  --child-comp <tokens>       Subagent context compaction threshold
  --extra-ot <expr>           Custom llama.cpp tensor offload expression
  --no-mtp                    Disable Multi-Token Prediction (MTP)
  --apply-desktop-backend     Apply new settings and restart the local GPU server
  --url <http-url>            Hub URL (defaults to TEHARNESS_URL or http://127.0.0.1:45280)
  --port <port>               Local hub port override
  --token <token>             Operator token override (auto-loaded from TEHarness state dir)
  --workspace-id <id>         Create the lead in an existing TEHarness workspace
  --json                      Output machine-readable JSON
  --help, -h                  Show this help`;

const GPU_TARGETS = new Set(MODEL_INSTANCE_TARGETS.map((t) => t.id));

function readCount(flag, raw, min = 1) {
  const value = parseInstanceCount(raw, min);
  if (value == null) throw new Error(flag + ' needs a whole number of at least ' + min);
  return value;
}

function readTokens(flag, raw) {
  const value = parseInstanceTokens(raw);
  if (value == null) throw new Error(flag + ' needs a positive token count such as 16K');
  return value;
}

function parseImArgs(argv) {
  const flags = {
    json: false,
    help: false,
    refresh: false,
    force: false,
    warmOnly: false,
    newLead: true,
    bindLeadId: null,
    name: null,
    workspaceId: null,
    url: null,
    port: null,
    token: null,
    slot: null,
    modelFamily: null,
    instanceSlots: null,
    quant: null,
    pleQuant: null,
    engram: null,
    extraOt: null,
    noMtp: false,
    engine: null,
    preset: null,
    ctx: null,
    kvType: null,
    kvPool: null,
    subagents: null,
    depth: null,
    spawnDepth: null,
    parentComp: null,
    childComp: null,
    timeout: null,
    targets: null,
    idleTimeout: null,
    outputLimit: null,
    slots: null,
    vendor: null,
    region: null,
    tier: null,
    gpu: null,
    cardId: null,
    hostPreset: null,
    model: null,
    minutes: null,
    confirm: null,
    maxUsdHr: null,
    vram: null,
    ram: null,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--refresh' || a === '-r') flags.refresh = true;
    else if (a === '--force' || a === '-f') flags.force = true;
    else if (a === '--warm-only' || a === '--warm') { flags.warmOnly = true; flags.newLead = false; }
    else if (a === '--new-lead') { flags.newLead = true; flags.warmOnly = false; }
    else if (a === '--bind' && argv[i + 1]) { flags.bindLeadId = argv[++i]; flags.newLead = false; }
    else if (a === '--apply-desktop-backend') flags.applyDesktopBackend = true;
    else if (a === '--name' && argv[i + 1]) flags.name = argv[++i];
    else if (a === '--workspace-id') {
      const id = argv[++i];
      if (!id || id.startsWith('-') || !id.trim()) throw new Error('Specify a workspace ID.');
      flags.workspaceId = id.trim();
    }
    else if (a === '--if-managed') {
      const id = argv[++i];
      if (!/^tegpu-[a-f0-9]{24}$/.test(id || '') || flags.ifManaged != null) throw new Error('Use --if-managed once with a valid ToolsEnabled rental ID.');
      flags.ifManaged = id;
    }
    else if (a === '--url' && argv[i + 1]) flags.url = argv[++i];
    else if ((a === '--port' || a === '-p') && argv[i + 1]) flags.port = Number(argv[++i]);
    else if (a === '--token' && argv[i + 1]) flags.token = argv[++i];
    else if (a === '--slot' && argv[i + 1]) flags.slot = argv[++i];
    else if ((a === '--model-family' || a === '--family') && argv[i + 1]) flags.modelFamily = argv[++i];
    else if ((a === '--instance-slots' || a === '--leads') && argv[i + 1]) flags.instanceSlots = readCount(a, argv[++i]);
    else if (a === '--quant' && argv[i + 1]) flags.quant = argv[++i];
    else if (a === '--ple-quant' && argv[i + 1]) flags.pleQuant = argv[++i];
    else if (a === '--engram' && argv[i + 1]) flags.engram = String(argv[++i]).trim().toLowerCase();
    else if (a === '--extra-ot' && argv[i + 1]) flags.extraOt = argv[++i];
    else if (a === '--no-mtp') flags.noMtp = true;
    else if ((a === '--engine' || a === '--binary-channel') && argv[i + 1]) flags.engine = String(argv[++i]).trim().toLowerCase();
    else if (a === '--preset' && argv[i + 1]) flags.preset = String(argv[++i]).trim();
    else if ((a === '--ctx' || a === '--context') && argv[i + 1]) flags.ctx = readTokens(a, argv[++i]);
    else if (a === '--kv-type' && argv[i + 1]) flags.kvType = String(argv[++i]).trim().toLowerCase();
    else if (a === '--kv-pool' && argv[i + 1]) flags.kvPool = readTokens(a, argv[++i]);
    else if (a === '--subagents' && argv[i + 1]) flags.subagents = readCount(a, argv[++i], 0);
    else if (a === '--depth' && argv[i + 1]) flags.depth = String(argv[++i]).trim().toLowerCase();
    else if (a === '--spawn-depth' && argv[i + 1]) flags.spawnDepth = readCount(a, argv[++i], 0);
    else if (a === '--parent-comp' && argv[i + 1]) flags.parentComp = readTokens(a, argv[++i]);
    else if (a === '--child-comp' && argv[i + 1]) flags.childComp = readTokens(a, argv[++i]);
    else if (a === '--timeout' && argv[i + 1]) flags.timeout = readCount(a, argv[++i], 0);
    else if (a === '--targets' && argv[i + 1]) flags.targets = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (a === '--idle-timeout' && argv[i + 1]) flags.idleTimeout = readCount(a, argv[++i], 0);
    else if (a === '--slots' || a === '--concurrency') flags.slots = readCount(a, argv[++i]);
    else if (a === '--output-limit' || a === '--limit') flags.outputLimit = readTokens(a, argv[++i]);
    else if ((a === '--vendor' || a === '--provider') && argv[i + 1]) flags.vendor = String(argv[++i]).trim().toLowerCase();
    else if (a === '--region' && argv[i + 1]) {
      const v = String(argv[++i]).trim();
      flags.region = /^vast\b/i.test(v) ? v : v.toLowerCase();
    }
    else if (a === '--offer' && argv[i + 1]) flags.offer = readCount(a, argv[++i]);
    else if (a === '--tier' && argv[i + 1]) flags.tier = String(argv[++i]).trim().toLowerCase();
    else if (a === '--gpu' && argv[i + 1]) flags.gpu = String(argv[++i]).trim();
    else if (a === '--card-id' && argv[i + 1]) flags.cardId = String(argv[++i]).trim().toLowerCase();
    else if (a === '--host-preset' && argv[i + 1]) flags.hostPreset = String(argv[++i]).trim();
    else if (a === '--model' && argv[i + 1]) flags.model = String(argv[++i]).trim();
    else if (a === '--minutes' && argv[i + 1]) flags.minutes = readCount(a, argv[++i]);
    else if (a === '--vram' && argv[i + 1]) flags.vram = readCount(a, argv[++i]);
    else if (a === '--ram' && argv[i + 1]) flags.ram = readCount(a, argv[++i]);
    else if (a === '--confirm' && argv[i + 1]) flags.confirm = String(argv[++i]);
    else if (a === '--max-usd-hr' && argv[i + 1]) {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) throw new Error('--max-usd-hr needs a positive USD per hour rate.');
      flags.maxUsdHr = v;
    }
    else if (a === '--spot' || a === '--preemptible') flags.tier = 'preemptible';
    else if (a === '--on-demand') flags.tier = 'on_demand';
    else if (a === '--delete-files') flags.deleteFiles = true;
    else if (a.startsWith('-')) throw new Error(`Unknown option: ${a} (see \`teharness instance-manager --help\`)`);
    else positional.push(a);
  }
  if (flags.workspaceId && (flags.bindLeadId || flags.warmOnly)) throw new Error('--workspace-id selects a workspace for a new lead.');
  return { positional, flags };
}

function parseSlotFlag(raw, { allowAll = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim().toLowerCase();
  if (s === '0' || s === 'desktop' || s === 'local') return 0;
  if (s === '1') return 1;
  if (s === '2') return 2;
  if (s === 'auto') return 'auto';
  if (allowAll && s === 'all') return 'all';
  throw new Error(`Invalid slot "${raw}" (expected 0|desktop, 1, 2, auto${allowAll ? ', or all' : ''}).`);
}

async function resolveHubConnection(flags, env = process.env) {
  const host = env.TEHARNESS_HOST || '127.0.0.1';
  const port = Number.isFinite(flags.port) ? flags.port : Number(env.TEHARNESS_PORT || 45280);
  const url = (flags.url || env.TEHARNESS_URL || `http://${host}:${port}`).replace(/\/+$/, '');
  const stateDir = resolveHarnessStateDir();
  const explicit = flags.token || env.TEHARNESS_OPERATOR_TOKEN || '';
  const { deleteFiles } = flags;
  if (explicit) return { url, headers: { Authorization: bearer(explicit) }, deleteFiles };
  const headers = await hubAuthHeaders(url, { stateDir, env }).catch(() => ({}));
  return { url, headers, deleteFiles };
}

async function hubRequest(conn, endpoint, method = 'GET', body = null, timeoutMs = 120_000) {
  const headers = { ...(conn.headers || {}) };
  if (body !== null) headers['content-type'] = 'application/json';
  if (body !== null && conn.deleteFiles) body = { ...body, deleteFiles: true };
  let res;
  try {
    res = await fetch(`${conn.url}${endpoint}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    throw Object.assign(new Error(timedOut ? 'TEHarness hub timed out. Refresh before retrying.' : 'Could not reach TEHarness. Check the hub connection.'),
      { code: timedOut ? 'HUB_TIMEOUT' : 'HUB_UNREACHABLE' });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.ok === false) {
    const code = typeof data?.code === 'string' && data.code ? data.code : 'HUB_HTTP_' + res.status;
    const message = typeof data?.error === 'string' && data.error ? data.error : data?.message;
    throw Object.assign(new Error(message || `Hub request failed (HTTP ${res.status})`), { code });
  }
  if (!data || typeof data !== 'object') {
    throw Object.assign(new Error('TEHarness returned an invalid response.'), { code: 'HUB_PROTOCOL_ERROR' });
  }
  return data;
}

function wrapLine(text, maxWidth) {
  const s = String(text ?? '');
  if (s.length <= maxWidth) return [s];
  if (/^[─━═-]+$/.test(s)) return [s.slice(0, maxWidth)];
  const out = [];
  let rest = s;
  let first = true;
  while (rest.length > maxWidth) {
    const budget = first ? maxWidth : Math.max(16, maxWidth - 2);
    const slice = rest.slice(0, budget + 1);
    let cut = slice.lastIndexOf(' · ');
    if (cut > Math.floor(budget * 0.35)) cut += 3;
    else {
      cut = slice.lastIndexOf(' ');
      if (cut <= Math.floor(budget * 0.25)) cut = budget;
    }
    const chunk = rest.slice(0, cut).trimEnd();
    out.push(first ? chunk : '  ' + chunk);
    rest = rest.slice(cut).trimStart();
    first = false;
  }
  if (rest) out.push(first ? rest : '  ' + rest);
  return out;
}

function renderBox(title, lines) {
  const w = Math.max(66, Math.min(112, Math.max(title.length + 6, ...lines.map((l) => l.length + 4))));
  const inner = w - 4;
  const top = `╭─ ${title} ${'─'.repeat(Math.max(1, w - title.length - 5))}╮`;
  const bot = `╰${'─'.repeat(w - 2)}╯`;
  const wrapped = lines.flatMap((l) => wrapLine(l, inner));
  const body = wrapped.map((l) => `│ ${l.slice(0, inner).padEnd(inner)} │`);
  return [top, ...body, bot].join('\n');
}

function printStatusCard(cat, rented = [], pending = []) {
  const desk = cat?.desktop || {};
  const s1 = cat?.slots?.[1] || cat?.slots?.['1'] || {};
  const s2 = cat?.slots?.[2] || cat?.slots?.['2'] || {};
  const fmtLeads = (p) => {
    const bl = Array.isArray(p?.boundLeads) ? p.boundLeads : [];
    const cap = p?.instanceSlots || 1;
    return `${p?.boundCount ?? bl.length}/${cap} slots`;
  };
  const lines = [
    `Slot 0 · Local GPU :${desk.port || 18100}  ${desk.healthy || desk.active ? '● LIVE' : '○ OFF '}  ${formatSlotModelPreset(desk) || desk.quant || desk.presetId || ''}  (${fmtLeads(desk)})`,
  ];
  if (cat?.runner?.configured || s1.active || s2.active) {
    lines.push(
      `Slot 1 · Colab GPU :${s1.port || 18110}  ${s1.active ? `● LIVE ${String(s1.target || '').toUpperCase()}` : '○ IDLE'}  ${formatSlotModelPreset(s1) || s1.quant || s1.presetId || ''}  (${fmtLeads(s1)})`,
      `Slot 2 · Colab GPU :${s2.port || 18111}  ${s2.active ? `● LIVE ${String(s2.target || '').toUpperCase()}` : '○ IDLE'}  ${formatSlotModelPreset(s2) || s2.quant || s2.presetId || ''}  (${fmtLeads(s2)})`,
    );
  }
  // Rented Nebius and Vast.ai Secure Cloud GPUs under ToolsEnabled GPU Rentals.
  rented.forEach((r, i) => {
    const isVast = r.vendor === 'vast' || r.provider === 'vast' || /\(Vast\)$/i.test(String(r.gpu || ''));
    const vBadge = isVast ? 'Vast.ai Secure Cloud' : r.vendorLabel || 'Nebius';
    const gpuClean = String(r.gpu || '').replace(/ \(Vast\)$/i, '');
    lines.push(`Slot ${3 + i} · ${vBadge}  ${r.ready ? '● LIVE' : '○ ' + String(r.status || 'starting').toUpperCase()}  `
      + `${gpuClean} · ${r.model || 'waiting for model'}`
      + (r.presetId ? ` [${r.presetId}${r.customModified ? '*' : ''}]` : '')
      + `  (${r.holderCount ?? r.boundCount ?? 0}/${r.instanceSlots || 1} slots)`
      + (Number.isInteger(r.remainingSeconds) ? ` · auto-stop ${Math.floor(r.remainingSeconds / 60)} min` : '')
      + (r.rateUsdHr ? ` · $${Number(r.rateUsdHr).toFixed(2)}/h` : ''));
  });
  for (const p of pending) {
    if (p.state === 'active' || p.state === 'activating') {
      const vBadge = p.vendor === 'vast' ? 'Vast.ai Secure Cloud' : 'Nebius';
      lines.push(`Starting · ${vBadge} · ${p.gpuLabel || p.platform} · ${p.region} · ${p.model} (${p.unit})`);
    }
  }
  for (const [i, pool] of [desk, s1, s2, ...rented].entries()) {
    for (const l of pool.boundLeads || []) lines.push('  ' + i + ' · ' + l.id + ' · ' + l.name + ' · ' + l.status);
  }
  lines.push(cat?.runner?.configured ? instanceUsageLabel(cat.pricing) : 'Your GPUs: Local GPU active. ToolsEnabled GPU Rentals: `teharness im rentals`.');
  const famCount = Array.isArray(cat?.modelFamilies)
    ? cat.modelFamilies.length
    : Object.keys(cat?.modelFamilies && typeof cat.modelFamilies === 'object' ? cat.modelFamilies : MODEL_FAMILIES).length;
  lines.push(`Catalog: ${CANONICAL_PRESETS.length.toLocaleString('en-US')} canonical presets · ${CANONICAL_CARDS.length} GPUs · ${famCount} model families · Vendors: Nebius, Vast.ai (Secure Cloud)`);
  console.log(renderBox('TEHarness Unified GPU Instance Manager', lines));
}

// Readable table of every Colab account: who is selected, balance, what it can start, GPUs on.
export function formatCloudAccountsTable(data) {
  if (!data || data.configured === false) return formatCloudAccountsSummary(data);
  const list = Array.isArray(data.accounts) ? data.accounts : [];
  if (!list.length) return formatCloudAccountsSummary(data);
  const mode = String(data.mode || 'auto');
  const eff = data.effective_profile ? String(data.effective_profile) : null;
  const rows = colabAccountRows(null, data);
  const keyW = Math.max(3, ...rows.map((r) => r.key.length));
  const mailW = Math.max(7, ...rows.map((r) => (r.account || '').length));
  const out = [`Colab accounts · selected: ${mode === 'auto' ? `Auto → ${eff || 'none'}` : mode}${data.cached ? ` · checked ${data.cachedAgeSeconds}s ago` : ''}`];
  for (const r of rows) {
    const mark = r.key === eff ? '●' : ' ';
    const can = r.authenticated === false ? 'sign-in needed'
      : (r.eligible.length === 6 ? 'any GPU' : (r.eligible.length ? r.eligible.map((x) => x.toUpperCase()).join('/') + (r.balanceCu < 1 ? ' (free tier)' : '') : (typeof r.balanceCu === 'number' && r.balanceCu < 1 ? 'needs CU' : 'checking')));
    const bal = typeof r.balanceCu === 'number' ? `${r.balanceCu.toFixed(1)} CU` : '—';
    out.push(`  ${mark} ${r.key.padEnd(keyW)}  ${(r.account || '').padEnd(mailW)}  ${bal.padStart(9)}  ${can.padEnd(18)}  ${r.running ? `${r.running} GPU${r.running === 1 ? '' : 's'} on` : 'idle'}`);
  }
  out.push('  Switch: teharness im account <key|auto>   ·   In the TUI Instance Manager press c');
  return out.join('\n');
}

function printPricingCard(pricing) {
  const acctRows = colabAccountRows(pricing);
  const acctLine = acctRows.length
    ? 'Accounts: ' + acctRows.map((r) => `${r.selected ? '●' : ''}${r.key} ${colabAccountShortStatus(r)}`).join(' · ')
      + (Number.isFinite(pricing?.activeBurnCuPerHour) && pricing.activeBurnCuPerHour > 0 ? ` · ${pricing.activeBurnCuPerHour.toFixed(2)} CU/h now` : '')
    : instanceUsageLabel(pricing);
  const lines = [acctLine, 'GPU'.padEnd(25) + 'VRAM'.padEnd(8) + 'Live GPU usage'];
  for (const t of MODEL_INSTANCE_TARGETS) {
    lines.push(t.shortTitle.slice(0, 24).padEnd(25) + (t.vramGib + 'G').padEnd(8) + instanceRateLabel(pricing, t.id));
  }
  lines.push('Live CU/h shows for an assigned GPU; ~ marks the last rate measured here.');
  console.log(renderBox('Colab usage', lines));
}

export async function runInstanceManagerCommand(args, { env = process.env, openTui = null } = {}) {
  const { positional, flags } = parseImArgs(args);
  const sub = String(positional[0] || '').toLowerCase();
  if (flags.ifManaged && sub !== 'detach') throw new Error('--if-managed only applies to detach.');

  if (flags.help || sub === 'help') {
    console.log(USAGE);
    return 0;
  }

  // Bare invocation on an interactive TTY opens the first-class TUI Instances view!
  if (!sub && !flags.json && process.stdin.isTTY && process.stdout.isTTY && typeof openTui === 'function') {
    return await openTui({ url: flags.url, port: flags.port });
  }

  // Canonical ~7 presets/model/card browser: `presets [gpu|cardId] [--model-family <f>] [--model <m>]`.
  // Queries the live hub's `/api/instances/presets` when reachable and falls back cleanly to the
  // bundled canonical catalog offline so Terminal IM, Web GUI, TUI, and CLI always match 1:1.
  if (sub === 'presets') {
    const targetArg = positional[1] ? String(positional[1]).trim().toLowerCase() : 'desktop';
    const card = resolveCanonicalCard(targetArg, { vramGb: flags.vram, ramGb: flags.ram, vendor: flags.vendor });
    const cardId = card?.id || targetArg;
    const rawModelArg = flags.model || flags.modelFamily || '';
    const modelIds = rawModelArg
      ? [flags.model ? String(flags.model).trim() : normalizeModelFamily(flags.modelFamily)]
      : (card?.is_cloud && (card?.vendor === 'nebius' || card?.vendor === 'vast')
          ? CANONICAL_MODELS.filter((m) => m.kind === 'rental').map((m) => m.id)
          : [...MODEL_FAMILY_ORDER]);

    let list = [];
    let hubOnline = false;
    try {
      const hub = await resolveHubConnection(flags, env);
      const fetched = [];
      for (const mid of modelIds) {
        const qs = new URLSearchParams({ cardId, model: mid });
        if (flags.vram != null) qs.set('vram', String(flags.vram));
        if (flags.ram != null) qs.set('ram', String(flags.ram));
        if (flags.vendor) qs.set('vendor', String(flags.vendor));
        const res = await hubRequest(hub, `/api/instances/presets?${qs.toString()}`, 'GET', null, 15_000);
        if (Array.isArray(res?.presets)) fetched.push(...res.presets);
      }
      if (fetched.length) {
        list = fetched;
        hubOnline = true;
      }
    } catch {}
    if (!list.length) {
      for (const mid of modelIds) {
        const canon = getCanonicalPresetsForCardModel(cardId, mid, {
          vramGb: flags.vram, ramGb: flags.ram, vendor: flags.vendor,
        });
        list.push(...canon.map(canonicalPresetToCompat).map(withLaunchCheck));
      }
    }
    if (flags.instanceSlots) {
      list = list.filter((p) => (p.instanceSlots || p.config?.instanceSlots || 1) === flags.instanceSlots);
    }
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, cardId, hubOnline, count: list.length, presets: list }));
      return 0;
    }
    const lines = [
      `Showing ${list.length} canonical presets (~7/model) for ${card?.name || cardId.toUpperCase()} (${card?.usable_vram_gib ?? '?'}G VRAM · ${card?.ram_gib ?? '?'}G RAM)${rawModelArg ? ` · ${rawModelArg}` : ''} [${hubOnline ? 'live hub' : 'canonical catalog'}]`,
      `${'Preset ID'.padEnd(36)} ${'Model'.padEnd(16)} ${'Quant'.padEnd(11)} ${'Ctx'.padEnd(6)} ${'Slots'.padEnd(6)} ${'Speed'.padEnd(10)} Fit (VRAM)`,
      '─'.repeat(108),
    ];
    const fitText = (p) => {
      const lc = p.launchCheck;
      if (lc) {
        const teq = lc.teq && lc.teq.verdict !== 'refuse' ? ` · TEQ1 fits (${lc.teq.estVramGib}/${lc.teq.capGib}G)` : '';
        if (lc.verdict === 'refuse') return teq ? `GGUF OOM${teq}` : `OOM ${lc.estVramGib}/${lc.capGib}G`;
        if (lc.verdict === 'tight') return `TIGHT ${lc.headroomGib}G free${teq}`;
        return `OK · ${lc.headroomGib}G free`;
      }
      const fl = String(p.fitLevel || p.riskTier || 'ok').toLowerCase();
      const peak = p.maxVramGib ?? p.metrics?.vram_peak_gib;
      const cap = p.vramCapGib ?? p.metrics?.vram_cap_gib ?? card?.usable_vram_gib;
      const vStr = (peak != null && cap != null) ? `${Number(peak).toFixed(1)}/${Number(cap).toFixed(1)}G` : '';
      if (fl === 'danger' || fl === 'very_likely_crash') return `DANGER ${vStr}`.trim();
      if (fl === 'warn' || fl === 'possible_crash') return `TIGHT ${vStr}`.trim();
      return `OK · ${vStr}`.trim();
    };
    for (const p of list.slice(0, 60)) {
      const ctxTok = formatInstanceTokens(p.config?.ctx || p.settings?.ctx || 65536);
      const sl = `${p.config?.slots || p.settings?.slots || 1}s/${p.instanceSlots || p.config?.instanceSlots || 1}L`;
      const tps = p.estimatedTokPerSec ?? p.metrics?.solo_tps ?? '?';
      const modShort = String(p.modelFamily || p.modelId || p.model_id || '').slice(0, 15);
      const qShort = String(p.config?.quant || p.settings?.quant || '').slice(0, 10);
      lines.push(`${String(p.id).slice(0, 35).padEnd(36)} ${modShort.padEnd(16)} ${qShort.padEnd(11)} ${ctxTok.padEnd(6)} ${sl.padEnd(6)} ${('~' + tps + ' t/s').padEnd(10)} ${fitText(p)}`);
    }
    if (list.length > 60) lines.push(`… ${list.length - 60} more presets (filter with --model-family <f> or --model <m>)`);
    lines.push('Any preset is freely customizable via --ctx, --slots, --kv-type, --engine, --output-limit, --idle-timeout, etc.');
    console.log(renderBox(`TEHarness Canonical Presets (${CANONICAL_PRESETS.length.toLocaleString('en-US')} total · ${CANONICAL_CARDS.length} GPUs)`, lines));
    return 0;
  }

  const conn = await resolveHubConnection(flags, env);
  const tuning = Object.fromEntries([
    'slots', 'ctx', 'idleTimeout', 'outputLimit', 'subagents',
    'engram', 'extraOt', 'kvType', 'kvPool', 'depth', 'spawnDepth', 'parentComp', 'childComp', 'timeout',
  ].filter((key) => flags[key] != null).map((key) => [key, flags[key]]));
  if (flags.noMtp) tuning.useMtp = false;
  if (flags.engine) tuning.engine = flags.engine;

  const printRentalOffers = async (extraPositionals = []) => {
    const tierAliases = {
      spot: 'preemptible', preemptible: 'preemptible',
      'on-demand': 'on_demand', on_demand: 'on_demand',
      all: 'all', both: 'all',
    };
    const vendorAliases = { all: 'all', both: 'all', nebius: 'nebius', vast: 'vast', 'vast.ai': 'vast', vastai: 'vast' };
    let tier = flags.tier ? (tierAliases[flags.tier] || '') : 'all';
    let vendor = flags.vendor ? (vendorAliases[flags.vendor] || '') : 'all';
    let reg = flags.region || '';
    for (const tok of extraPositionals) {
      const low = String(tok || '').trim().toLowerCase();
      if (tierAliases[low]) tier = tierAliases[low];
      else if (vendorAliases[low]) vendor = vendorAliases[low];
      else if (/^[a-z]{2}-[a-z]+[0-9]+$/.test(low)) reg = low;
      else if (/^vast\b/i.test(tok)) reg = String(tok).trim();
    }
    if (!tier) throw new Error('Choose --spot, --on-demand, or --tier all.');
    if (!vendor) throw new Error('Choose --vendor all, nebius, or vast.');
    const qs = new URLSearchParams();
    if (flags.refresh) qs.set('refresh', '1');
    if (vendor !== 'all') qs.set('vendor', vendor);
    if (tier !== 'all') qs.set('tier', tier);
    if (reg) qs.set('region', reg);
    const ep = '/api/instances/rentals/offers' + (qs.toString() ? '?' + qs.toString() : '');
    const data = await hubRequest(conn, ep, 'GET', null, 45_000);
    const filtered = Array.isArray(data?.offers)
      ? data.offers.filter((o) => (tier === 'all' || (o.tier || 'on_demand') === tier)
          && (vendor === 'all' || (o.vendor || o.provider) === vendor))
      : [];
    if (flags.json) {
      console.log(JSON.stringify(tier === 'all' && vendor === 'all' ? data : { ...data, vendor, tier, offers: filtered }));
      return 0;
    }
    const boxTitle = vendor === 'vast'
      ? 'ToolsEnabled GPU Rentals › Vast.ai (Secure Cloud)'
      : vendor === 'nebius'
        ? 'ToolsEnabled GPU Rentals › Nebius'
        : 'ToolsEnabled GPU Rentals · All Vendors';
    if (data.source !== 'live') {
      console.log(renderBox(boxTitle, [data.error || 'Live GPU rental pricing is currently unavailable.']));
      return 0;
    }
    const modeTitle = tier === 'preemptible' ? 'Preemptible · Spot' : tier === 'on_demand' ? 'On-Demand' : 'On-Demand + Spot';
    const allTierOffers = Array.isArray(data?.offers)
      ? data.offers.filter((o) => tier === 'all' || (o.tier || 'on_demand') === tier)
      : [];
    const nebCnt = allTierOffers.filter((o) => (o.vendor || o.provider) === 'nebius').length;
    const vastCnt = allTierOffers.filter((o) => (o.vendor || o.provider) === 'vast').length;
    const vs = data.vendorStatus || {};
    const nebNote = vs.nebius?.reason ? ` — ${vs.nebius.reason}` : (vs.nebius?.ok === false ? ' — unavailable' : '');
    const vastNote = vs.vast?.reason ? ` — ${vs.vast.reason}` : (vs.vast?.ok === false ? ' — unavailable' : '');
    const rows = [
      `Checked ${data.checkedAt || 'now'}${data.partial ? ' · partial' : ''} · ${filtered.length} ${modeTitle} offer${filtered.length === 1 ? '' : 's'}`,
      `Vendors: Nebius (${nebCnt}${nebNote})  |  Vast.ai · Secure Cloud (${vastCnt}${vastNote})`,
      `${'GPU'.padEnd(18)} ${'Vendor'.padEnd(11)} ${'Tier'.padEnd(10)} ${'VRAM'.padEnd(6)} ${'Region'.padEnd(11)} ${'Avail'.padEnd(6)} ${'Live Rate'.padEnd(15)} ${'30d Avg'.padEnd(10)} 30d Evict`,
      '─'.repeat(104),
      ...filtered.map((o) => {
        const isVast = (o.vendor || o.provider) === 'vast';
        const isSpot = o.tier === 'preemptible';
        const vBadge = isVast ? 'Vast.ai SC' : 'Nebius';
        const tierBadge = isSpot ? 'Spot' : 'On-Demand';
        const rateStr = `$${o.totalUsdHr.toFixed(2)}/h` + (isSpot && o.savingsPct ? ` (-${o.savingsPct}%)` : '');
        const avgStr = isSpot ? (o.avg30dUsdHr ? `$${o.avg30dUsdHr.toFixed(2)}/h` : (o.flatSpot ? 'flat' : '—')) : '—';
        const evStr = isSpot ? (o.evict30dPct != null ? `${o.evict30dPct.toFixed(1)}%` : '—') : '0%';
        return `${String(o.label).slice(0, 17).padEnd(18)} ${vBadge.padEnd(11)} ${tierBadge.padEnd(10)} ${(o.vramGb + 'G').padEnd(6)} ${o.region.padEnd(11)} ${String(o.available).padEnd(6)} ${rateStr.padEnd(15)} ${avgStr.padEnd(10)} ${evStr}`
          + (isVast
            ? (o.offer && o.preset ? `\n  rent: --vendor vast --gpu vast --offer ${o.offer} --host-preset ${o.preset} --region '${o.region}'` : '')
            : (o.platform && o.preset ? `\n  rent: --vendor nebius --gpu ${o.platform} --host-preset ${o.preset} --region ${o.region}${isSpot ? ' --spot' : ''}` : ''));
      }).flatMap((row) => row.split('\n')),
      'Rent here: teharness im rentals models --vram <GB> [--vendor vast|nebius], then rentals quote / rentals rent.',
      'Filter: teharness im rentals --vendor all|nebius|vast --spot|--on-demand',
      ...(filtered.some((o) => (o.vendor || o.provider) === 'vast')
        ? ['Vast.ai rows: Secure Cloud datacenter hosts only (hosting_type == 1) · quote shows one-time download charge.']
        : []),
    ];
    console.log(renderBox(`${boxTitle} (${modeTitle} · USD/h)`, rows));
    return 0;
  };

  if (sub === 'estimate') {
    const targetArg = positional[1] || flags.cardId || flags.gpu || 'desktop';
    const body = {
      ...tuning,
      target: targetArg,
      cardId: flags.cardId || targetArg,
      ...(flags.vram ? { vramGb: flags.vram } : {}),
      ...(flags.ram ? { ramGb: flags.ram } : {}),
      ...(flags.vendor ? { vendor: flags.vendor } : {}),
      ...(flags.model ? { model: flags.model } : {}),
      ...(flags.modelFamily ? { modelFamily: normalizeModelFamily(flags.modelFamily) } : {}),
      ...(flags.preset ? { presetId: flags.preset } : {}),
      ...(flags.quant ? { quant: flags.quant } : {}),
      ...(flags.pleQuant ? { pleQuant: flags.pleQuant } : {}),
      ...(flags.instanceSlots ? { instanceSlots: flags.instanceSlots } : {}),
    };
    const data = await hubRequest(conn, '/api/instances/estimate', 'POST', body, 45_000);
    if (flags.json) {
      console.log(JSON.stringify(data));
      return 0;
    }
    const e = data.estimate || {};
    const lines = [
      `${e.headline || e.riskLevel || 'Estimate'}`,
      `VRAM: ${e.maxVramGib ?? '?'}/${e.vramCapGib ?? '?'} GiB (${e.vramPct ?? '?'}%) · RAM: ${e.hostRamGib ?? '?'}/${e.ramCapGib ?? '?'} GiB (${e.ramPct ?? '?'}%)`,
      `Speed: ~${e.soloTps ?? '?'} solo tok/s · ~${e.aggTps ?? '?'} agg tok/s · ~${e.perAgentTps ?? '?'} per-slot tok/s`,
      ...(Array.isArray(e.warnings) ? e.warnings.map((w) => `[${String(w.severity || 'warn').toUpperCase()}] ${w.detail || w.title || w}`) : [
        ...(e.criticalWarnings || []).map((w) => `[DANGER] ${w}`),
        ...(e.possibleWarnings || []).map((w) => `[WARN] ${w}`),
      ]),
    ];
    console.log(renderBox('GPU Resource & Warning Estimate', lines));
    return 0;
  }

  if (sub === 'rentals' || sub === 'managed') {
    const defaultMode = sub === 'rentals' ? 'offers' : 'list';
    const mode = String(positional[1] || defaultMode).toLowerCase();
    if (mode === 'offers' || (sub === 'rentals' && ['all', 'nebius', 'vast', 'spot', 'on-demand', 'on_demand', 'preemptible'].includes(mode))) {
      return await printRentalOffers(mode === 'offers' ? positional.slice(2) : positional.slice(1));
    }
    const rentBody = () => {
      const tier = flags.tier === 'preemptible' ? 'preemptible' : (!flags.tier || ['on_demand', 'on-demand'].includes(flags.tier) ? 'on_demand' : null);
      if (!tier) throw new Error('Use --spot or --on-demand.');
      const isVast = flags.vendor === 'vast' || flags.gpu === 'vast';
      const platform = isVast ? 'vast' : flags.gpu;
      if (!platform || !flags.hostPreset || !flags.region || !flags.model || flags.minutes == null) {
        throw new Error(`Usage: teharness im ${sub} ${mode} --gpu <platform> --host-preset <preset> --region <r> --model <tag> --minutes <n>`);
      }
      return {
        platform,
        vendor: isVast ? 'vast' : 'nebius',
        provider: isVast ? 'vast' : 'nebius',
        hostPreset: flags.hostPreset,
        region: flags.region,
        tier,
        model: flags.model,
        minutes: flags.minutes,
        ...(isVast ? { offer: flags.offer } : {}),
        ...(flags.vram ? { vramGb: flags.vram } : {}),
        ...(flags.ram ? { ramGb: flags.ram } : {}),
        ...(flags.cardId ? { cardId: flags.cardId } : {}),
        ...(flags.preset ? { presetId: flags.preset } : {}),
        ...(flags.quant ? { quant: flags.quant } : {}),
        ...(flags.instanceSlots != null ? { instanceSlots: flags.instanceSlots } : {}),
        ...tuning,
      };
    };
    if (mode === 'models') {
      const qs = new URLSearchParams();
      if (flags.vram) qs.set('vram', String(flags.vram));
      if (flags.ram) qs.set('ram', String(flags.ram));
      const v = flags.vendor === 'vast' || flags.gpu === 'vast' ? 'vast' : 'nebius';
      qs.set('vendor', v);
      qs.set('provider', v);
      if (flags.cardId) qs.set('cardId', flags.cardId);
      const data = await hubRequest(conn, '/api/instances/rentals/models' + (qs.toString() ? '?' + qs.toString() : ''));
      if (flags.json) console.log(JSON.stringify(data));
      else console.log(renderBox(`ToolsEnabled GPU Rentals · Models (${v === 'vast' ? 'Vast.ai Secure Cloud' : 'Nebius'})`,
        data.models.map((m) => (m.fits ? '  ' : '⚠ ') + m.tag + ' · ' + m.label + (m.presets?.length ? ` (${m.presets.length} presets)` : '') + (m.issue ? ' · ' + m.issue : ''))));
      return 0;
    }
    if (mode === 'quote') {
      const data = await hubRequest(conn, '/api/instances/rentals/quote', 'POST', rentBody());
      const q = data.quote;
      const vTitle = (q.vendor || q.provider) === 'vast' ? 'Vast.ai Secure Cloud' : 'Nebius';
      if (flags.json) console.log(JSON.stringify(data));
      else console.log(renderBox(`Live Quote · ToolsEnabled GPU Rentals (${vTitle})`, [
        q.gpu + ' · ' + q.region + ' · ' + (q.tier === 'preemptible' ? 'Preemptible · Spot' : 'On-Demand') + ' · ' + q.model
          + (q.presetId ? ' · preset ' + q.presetId : ''),
        'Live $' + q.rateUsdHr.toFixed(4) + '/h · about $' + Number(q.estimateUsd).toFixed(2) + ' for ' + q.minutes + ' min · fit ' + q.fit + ' · checked ' + q.checkedAt,
        ...((q.vendor || q.provider) === 'vast'
          ? ['Billed from your Vast.ai credit (Secure Cloud datacenter host, hosting_type == 1)' + (q.transferUsd != null ? ' · est. download $' + q.transferUsd.toFixed(2) : '')]
          : ['Billed in your own Nebius account']),
        ...(Array.isArray(q.warnings) ? q.warnings.map((w) => '⚠ ' + (w.detail || w.title || w)) : []),
        ...(q.ok ? ['Rent: add --confirm "' + q.confirmWord + '" --max-usd-hr ' + q.rateUsdHr.toFixed(4) + ` to \`${sub} rent\`.`] : [q.error || 'This rental is not available.']),
      ]));
      return q.ok ? 0 : 1;
    }
    if (mode === 'rent') {
      const body = rentBody();
      if (flags.confirm !== 'RENT' && flags.confirm !== 'RENT UNSAFE') throw new Error('Get a quote first, then rent with --confirm RENT --max-usd-hr <quoted rate>.');
      if (flags.maxUsdHr == null) throw new Error('Rent needs --max-usd-hr <quoted rate>; it is refused if the live rate is higher.');
      const data = await hubRequest(conn, '/api/instances/rentals/rent', 'POST', { ...body, confirm: flags.confirm, maxUsdHr: flags.maxUsdHr });
      const vLabel = body.vendor === 'vast' ? 'Vast.ai Secure Cloud' : 'Nebius';
      if (flags.json) console.log(JSON.stringify(data));
      else console.log(`Renting ${vLabel} (${body.platform}) in ${body.region} at up to $${flags.maxUsdHr}/h (${data.unit}). Check \`teharness im rentals active\`.`);
      return 0;
    }
    if (mode === 'rentals') {
      const data = await hubRequest(conn, '/api/instances/nebius/rentals');
      if (flags.json) console.log(JSON.stringify(data));
      else console.log(renderBox('ToolsEnabled GPU Rentals started from this hub', data.rentals.length
        ? data.rentals.flatMap((r) => [r.unit + ' · ' + (r.vendorLabel || r.vendor || 'Nebius') + ' · ' + (r.gpuLabel || r.platform) + ' · ' + r.region + ' · ' + r.model + ' · ' + r.state
            + (r.result && r.result !== 'success' ? ' (' + r.result + ')' : '') + ' · auto-stop ' + r.minutes + ' min',
          ...(r.log || []).slice(-3).map((l) => '  ' + l)])
        : ['No rentals started from this hub in the last 6 hours.']));
      return 0;
    }
    if (mode === 'stop') {
      const target = positional[2] || '';
      const payload = /^tegpu-[a-f0-9]{24}$/.test(target) ? { id: target } : /^tegpu-rent-[0-9a-f]{16}$/.test(target) ? { unit: target } : null;
      if (!payload || positional.length !== 3) throw new Error(`Usage: teharness im ${sub} stop <rental-id|rental-unit> [--delete-files]`);
      const data = await hubRequest(conn, '/api/instances/rentals/stop', 'POST', payload);
      if (flags.json) console.log(JSON.stringify(data));
      else console.log('Stopping ' + target + '.');
      return 0;
    }
    if (mode === 'list' || mode === 'active') {
      const data = mode === 'active'
        ? await hubRequest(conn, '/api/instances/rentals/active')
        : await hubRequest(conn, '/api/instances/managed');
      if (flags.json) console.log(JSON.stringify(data));
      else {
        const instLines = (data.instances || []).flatMap((r) => {
          const vLabel = (r.vendor || r.provider) === 'vast' ? 'Vast.ai Secure Cloud' : r.vendorLabel || 'Nebius';
          return [
            r.id + ' · ' + vLabel + ' · ' + r.gpu + ' · ' + r.status + ' · ' + (r.holderCount ?? r.boundCount) + '/' + r.instanceSlots + ' attached'
              + (r.soloWindows ? ' (' + r.soloWindows + ' TESolo)' : '')
              + (Number.isInteger(r.remainingSeconds) ? ' · auto-stop ' + Math.floor(r.remainingSeconds / 60) + ' min' : '')
              + (r.rateUsdHr ? ' · $' + r.rateUsdHr.toFixed(2) + '/h' : ''),
            '  ' + (r.model || 'Waiting for model')
              + (r.presetId ? ' · preset ' + r.presetId : '')
              + (r.tools === false ? ' · Chat only · No tools or subagents' : '')
              + (r.stoppable ? ' · stop: teharness im rentals stop ' + r.id : ''),
            ...r.boundLeads.map((l) => '  ' + l.id + ' · ' + l.name + ' · ' + l.status + (l.tools === false ? ' · Chat only' : '')),
          ];
        });
        const pendingLines = (data.pending || []).map((p) =>
          `starting · ${p.unit} · ${p.vendorLabel || p.vendor || 'Nebius'} · ${p.gpuLabel || p.platform} · ${p.region} · ${p.model} · ${p.state}`);
        const allLines = [...instLines, ...pendingLines];
        console.log(renderBox('ToolsEnabled GPU Rentals · Active', allLines.length
          ? allLines
          : ['No active rentals.', 'Browse live offers: teharness im rentals offers [--vendor all|nebius|vast].', 'Or in a terminal: instance-manager.']));
      }
      return 0;
    }
    if (mode !== 'join' || !/^tegpu-[a-f0-9]{24}$/.test(positional[2] || '') || positional.length !== 3) {
      throw new Error(`Usage: teharness im ${sub} offers|active|list|models|quote|rent|rentals|stop|join <rental-id>`);
    }
    const response = await hubRequest(conn, '/api/instances/rentals/join', 'POST', {
      id: positional[2], leadAction: flags.bindLeadId ? 'bind' : 'spawn',
      ...(flags.bindLeadId ? { leadId: flags.bindLeadId } : {}),
      ...(flags.name ? { leadName: flags.name } : {}),
      ...(flags.workspaceId ? { workspaceId: flags.workspaceId } : {}),
      ...(flags.instanceSlots != null ? { instanceSlots: flags.instanceSlots } : {}),
      ...(flags.subagents != null ? { subagents: flags.subagents } : {}),
      ...(flags.ctx != null ? { ctx: flags.ctx } : {}),
      ...(flags.outputLimit != null ? { outputLimit: flags.outputLimit } : {}),
    });
    if (flags.json) console.log(JSON.stringify({ ok: true, managedId: response.managedId, vendor: response.vendor, leadId: response.leadId, leadInstance: response.leadInstance }));
    else console.log('Connected ' + response.lead.name + ' (' + response.leadId + ') to ' + response.managedId + (response.leadInstance?.tools === false ? '. Chat only. No tools or subagents.' : '.'));
    return 0;
  }

  if (sub === 'tools') {
    const [, leadId, mode] = positional;
    if (!leadId || positional.length > 3) throw new Error('Usage: teharness im tools <lead-id> [off|on|full|name]');
    const result = await hubRequest(conn, '/api/instances/tools', 'POST', { leadId, ...(mode !== undefined ? { mode } : {}) });
    if (flags.json) console.log(JSON.stringify(result));
    else console.log(renderBox('Lead tools', [
      result.mode + (result.mode !== result.effective ? ' · using ' + result.effective : '') + (result.nextTurn ? ' · next turn' : ''),
      ...(!mode ? ['Available · ' + result.modes.join(', ')] : []),
      ...(result.notice ? [result.notice] : []),
    ]));
    return 0;
  }

  if (sub === 'limit' || sub === 'detach') {
    const leadId = positional[1] || flags.bindLeadId;
    if (!leadId) throw new Error('Specify the lead ID to ' + sub + '.');
    if (sub === 'detach' && positional.length > 2) throw new Error('Usage: teharness im detach <lead-id> [--if-managed <id>]');
    const limit = sub === 'limit' ? positional[2] || flags.outputLimit : null;
    if (sub === 'limit' && !limit) throw new Error('Usage: teharness im limit <lead-id> 16K|auto');
    const response = await hubRequest(conn, '/api/instances/' + sub, 'POST', {
      // Instance Manager uses --if-managed when the window of its lead has closed.
      leadId, ...(flags.ifManaged ? { managedId: flags.ifManaged, automatic: true } : {}), ...(limit ? { outputLimit: limit } : {}),
    });
    const result = { ok: true, leadId, outputLimit: response.outputLimit, detached: response.detached };
    if (flags.json) console.log(JSON.stringify(result));
    else console.log(sub === 'limit' ? 'Reply limit set to ' + formatInstanceTokens(response.outputLimit) + ' tokens per call.' : 'Disconnected ' + leadId + '. ' + (response.note ?? 'The GPU stays available.'));
    return 0;
  }


  if (!sub || sub === 'status') {
    const pool = await hubRequest(conn, '/api/instances/pool?compact=1', 'GET', null, 45_000).catch(async () => {
      const [cat, rented] = await Promise.all([
        hubRequest(conn, '/api/instances/catalog', 'GET', null, 45_000),
        hubRequest(conn, '/api/instances/managed').then((d) => (Array.isArray(d?.instances) ? d.instances : []), () => []),
      ]);
      return { ...cat, rentals: { active: rented, pending: [] }, rented };
    });
    const rented = Array.isArray(pool?.rentals?.active) ? pool.rentals.active : (Array.isArray(pool?.rented) ? pool.rented : []);
    const pending = Array.isArray(pool?.rentals?.pending) ? pool.rentals.pending : [];
    if (flags.json) console.log(JSON.stringify({ ...pool, rented }));
    else printStatusCard(pool, rented, pending);
    return 0;
  }

  if (sub === 'pricing') {
    const data = await hubRequest(conn, '/api/instances/pricing?refresh=1', 'GET', null, 85_000);
    if (flags.json) console.log(JSON.stringify(data));
    else printPricingCard(data.pricing);
    return 0;
  }

  if (sub === 'nebius') {
    return await printRentalOffers(positional.slice(1));
  }

  if (sub === 'join' || sub === 'attach') {
    const slotVal = positional[1] !== undefined ? parseSlotFlag(positional[1]) : (flags.slot !== null ? parseSlotFlag(flags.slot) : 'auto');
    const leadAction = flags.bindLeadId ? 'bind' : 'spawn';
    const data = await hubRequest(conn, '/api/instances/attach', 'POST', {
      slot: slotVal === 'auto' ? undefined : slotVal,
      ...(flags.outputLimit != null ? { outputLimit: flags.outputLimit } : {}),
      leadAction,
      ...(flags.force ? { force: true } : {}),
      ...(flags.bindLeadId ? { leadId: flags.bindLeadId } : {}),
      ...(flags.name ? { leadName: flags.name } : {}),
      ...(flags.workspaceId ? { workspaceId: flags.workspaceId } : {}),
    });
    if (flags.json) console.log(JSON.stringify(data));
    else console.log(data.message || `Attached to Slot ${data.slot}${data.lead ? ` · lead ${data.lead.name} (${data.lead.id})` : ''}`);
    return 0;
  }

  if (sub === 'race') {
    const targets = flags.targets?.length ? flags.targets : (positional.slice(1).length ? positional.slice(1).map((s) => s.toLowerCase()) : ['g4', 'a100', 'h100']);
    const leadAction = flags.warmOnly ? 'warm' : (flags.bindLeadId ? 'bind' : 'spawn');
    const data = await hubRequest(conn, '/api/instances/race', 'POST', {
      targets,
      ...tuning,
      slot: parseSlotFlag(flags.slot) ?? 'auto',
      modelFamily: flags.modelFamily ? normalizeModelFamily(flags.modelFamily) : DEFAULT_MODEL_FAMILY,
      instanceSlots: flags.instanceSlots || 1,
      leadAction,
      ...(flags.force ? { force: true } : {}),
      ...(flags.bindLeadId ? { leadId: flags.bindLeadId } : {}),
      ...(flags.name ? { leadName: flags.name } : {}),
      ...(flags.workspaceId ? { workspaceId: flags.workspaceId } : {}),
    }, 600_000);
    if (flags.json) console.log(JSON.stringify(data));
    else console.log(`Race won by ${String(data.winnerTarget || data.instance?.target || 'GPU').toUpperCase()} on Slot ${data.slot || '?'}${data.lead ? ` · lead ${data.lead.name} (${data.lead.id})` : ''}`);
    return 0;
  }

  if (sub === 'hot-swap' || sub === 'hotswap') {
    const presetArg = positional[1];
    if (!presetArg) throw new Error('Usage: teharness im hot-swap <preset-id> [--slot 0|1|2] [--force]');
    const preset = resolveAnyPreset(presetArg);
    const slotVal = parseSlotFlag(flags.slot);
    const data = await hubRequest(conn, '/api/instances/hot-swap', 'POST', {
      ...tuning,
      ...(slotVal !== null ? { slot: slotVal } : (preset?.target === 'desktop' ? { slot: 0 } : {})),
      presetId: preset ? preset.id : presetArg,
      ...(flags.modelFamily ? { modelFamily: normalizeModelFamily(flags.modelFamily) } : {}),
      ...(flags.instanceSlots ? { instanceSlots: flags.instanceSlots } : {}),
      force: Boolean(flags.force),
    }, 300_000);
    if (flags.json) console.log(JSON.stringify(data));
    else console.log(`Hot-swapped Slot ${data.slot}: ${data.summary || presetArg} (${data.syncedLeads || 0} leads synced)`);
    return 0;
  }

  if (sub === 'stop') {
    const slotArg = positional[1] !== undefined ? parseSlotFlag(positional[1], { allowAll: true }) : parseSlotFlag(flags.slot, { allowAll: true });
    if (slotArg == null || slotArg === 'auto') throw new Error('Choose 0, 1, 2 or all to stop.');
    const data = await hubRequest(conn, '/api/instances/stop', 'POST', { slot: slotArg, force: Boolean(flags.force) }, 90_000);
    if (flags.json) console.log(JSON.stringify(data));
    else console.log(data.message || 'GPU stop confirmed.');
    return 0;
  }

  if (sub === 'account' || sub === 'accounts') {
    const acctText = positional.slice(1).join(' ');
    const parsed = parseColabAccountArgs(acctText);
    if (!parsed.ok) throw new Error(parsed.error);
    let data;
    if (parsed.action === 'status') {
      data = await hubRequest(conn, '/api/instances/accounts', 'GET');
    } else if (parsed.action === 'use') {
      data = await hubRequest(conn, '/api/instances/accounts/use', 'POST', { profile: parsed.profile });
    } else if (parsed.action === 'free') {
      data = await hubRequest(conn, '/api/instances/accounts/free', 'POST', {
        profile: parsed.profile,
        ...(parsed.session ? { session: parsed.session } : {}),
      });
    }
    if (flags.json) console.log(JSON.stringify(data));
    else console.log(formatCloudAccountsTable(data));
    return 0;
  }

  if (sub === 'preset' || GPU_TARGETS.has(sub)) {
    const isPreset = sub === 'preset';
    const presetArg = isPreset ? positional[1] : flags.preset;
    if (isPreset && !presetArg) throw new Error('Usage: teharness im preset <preset-id> [--slot auto|1|2] [--warm-only]');
    const leadAction = flags.warmOnly ? 'warm' : (flags.bindLeadId ? 'bind' : 'spawn');
    const body = {
      ...tuning,
      ...(presetArg ? { presetId: presetArg } : {}),
      ...(!isPreset ? { target: sub } : {}),
      ...(flags.applyDesktopBackend ? { applyDesktopBackend: true } : {}),
      ...(flags.modelFamily ? { modelFamily: normalizeModelFamily(flags.modelFamily) } : {}),
      ...(flags.instanceSlots ? { instanceSlots: flags.instanceSlots } : {}),
      ...(flags.quant ? { quant: flags.quant } : {}),
      ...(flags.pleQuant ? { pleQuant: flags.pleQuant } : {}),
      ...(flags.kvType ? { kvType: flags.kvType } : {}),
      ...(flags.slot !== null ? { slot: parseSlotFlag(flags.slot) } : {}),
      leadAction,
      ...(flags.force ? { force: true } : {}),
      ...(flags.bindLeadId ? { leadId: flags.bindLeadId } : {}),
      ...(flags.name ? { leadName: flags.name } : {}),
      ...(flags.workspaceId ? { workspaceId: flags.workspaceId } : {}),
    };
    const data = await hubRequest(conn, '/api/instances/launch', 'POST', body, 600_000);
    if (flags.json) console.log(JSON.stringify(data));
    else console.log(`Instance ready: ${data.summary || formatInstanceSummary(data.instance)}${data.lead ? ` · lead ${data.lead.name} (${data.lead.id})` : ''}`);
    return 0;
  }

  throw new Error(`Unknown instance-manager command "${sub}". Run \`teharness instance-manager --help\`.`);
}

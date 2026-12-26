#!/usr/bin/env node
'use strict';

// Deterministic pre-submit contract & graph preflight validator, compiler, and PreToolUse hook.
// Zero external dependencies. Generic product code (no host/owner-specific literals).
//
// Modes:
//   node contract-preflight.js --mode check --file contract.json [--allow-open-reason "..."]
//   node contract-preflight.js --mode compile --file compact.json [--defaults defaults.json]
//   node contract-preflight.js --mode baseline --folder /path/to/workspace [--out .fleet-scope-baseline.json]
//   node contract-preflight.js --mode hook [--provider claude|codex|agy] [--defaults defaults.json]

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const catalog = require('../src/lib/fleet-v5-catalog');
const review = require('../src/lib/fleet-v5-review');
const teciSplit = require('../src/lib/fleet-v6-teci-split');

const DEFAULT_POLICY = Object.freeze({
  costWeights: { checks: 0, inputTokens: 0, outputTokens: 0, totalTokens: 1 },
});

const CONTRACT_SUBMIT_RE = /(?:^|__|\.)(?:fleet(?:__|\.|_))(contract[._]submit|contract[._]amend|graph[._]submit)$/;
const DIRECTORY_TEST_RE = /\bnode\s+--test\s+(?:\.\/)?(?:tests?|spec)\/?(?:\s|$)/;
const SCRIPT_REF_RE = /^(?:\/bin\/sh\s+|bash\s+|sh\s+|node\s+|python3?\s+)(?:-[A-Za-z]+\s+)*["']?([A-Za-z0-9_./-]+\.(?:mjs|js|cjs|py|sh))["']?(?:\s|$)/;

function isObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function normCmd(cmd) {
  return String(cmd || '').replace(/\s+/g, ' ').trim();
}

function walkComposeRefs(items, out = []) {
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (!isObject(item)) continue;
    if (typeof item.use === 'string') out.push(item);
    if (isObject(item.slots)) {
      for (const slotVal of Object.values(item.slots)) {
        if (Array.isArray(slotVal)) walkComposeRefs(slotVal, out);
        else if (isObject(slotVal)) walkComposeRefs([slotVal], out);
      }
    }
  }
  return out;
}

function isGitRepo(folder) {
  try {
    execFileSync('git', ['-C', folder, 'rev-parse', '--is-inside-work-tree'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

function targetsRemoteHost(contract, folder) {
  if (typeof folder === 'string') {
    if (process.platform !== 'win32' && (/^[A-Za-z]:[\\/]/.test(folder) || folder.startsWith('\\\\'))) return true;
    if (process.platform === 'linux' && folder.startsWith('/Users/')) return true;
    if (process.platform === 'darwin' && folder.startsWith('/home/')) return true;
  }
  const req = isObject(contract?.requirements) ? contract.requirements : null;
  if (req) {
    const reqOs = typeof req.os === 'string' ? req.os.toLowerCase().trim() : '';
    const localOs = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform;
    if (reqOs && reqOs !== localOs && reqOs !== process.platform) return true;
    for (const key of ['computer', 'computerId', 'host', 'node']) {
      const v = req[key];
      if (typeof v === 'string' && v.trim() && !/^(?:local|this|self|any)$/i.test(v.trim())) return true;
    }
  }
  const sel = isObject(contract?.selector) ? contract.selector : isObject(contract?.placement) ? contract.placement : null;
  if (sel) {
    for (const key of ['computer', 'computerId', 'host', 'os']) {
      const v = sel[key];
      if (typeof v === 'string' && v.trim() && !/^(?:local|this|self|any)$/i.test(v.trim())) return true;
    }
  }
  return false;
}

function looksLikeFilesystemPath(inp, ref) {
  if (isObject(inp) && typeof inp.path === 'string' && inp.path.trim()) return true;
  const trimmed = String(ref || '').trim();
  if (!trimmed) return false;
  if (/^(?:https?:|fc_|fg_|in_|D\d+|#)/.test(trimmed)) return false;
  if (path.isAbsolute(trimmed)) return true;
  if (/\s/.test(trimmed)) return false;
  return /[\\/]/.test(trimmed) || /\.[A-Za-z0-9]{1,8}$/.test(trimmed);
}

/**
 * Capture a deterministic SHA-256 baseline manifest for non-git-scope-only checks.
 */
function captureScopeBaseline(folder, { outFile = '.fleet-scope-baseline.json', skip = ['.git', 'node_modules', '__pycache__'] } = {}) {
  const absFolder = path.resolve(folder);
  const skipSet = new Set(skip);
  const normOut = outFile.replace(/^\.\//, '');
  const files = {};
  function walk(dir, rel) {
    for (const name of fs.readdirSync(dir)) {
      if (skipSet.has(name)) continue;
      const nextRel = rel ? `${rel}/${name}` : name;
      if (nextRel === normOut) continue;
      const full = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full, nextRel);
      else if (st.isFile()) {
        files[nextRel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  }
  walk(absFolder, '');
  const manifest = { schema: 'fleet-scope-baseline/v1', capturedAt: new Date().toISOString(), files };
  const target = path.isAbsolute(outFile) ? outFile : path.join(absFolder, outFile);
  fs.writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return { target, fileCount: Object.keys(files).length, manifest };
}

/**
 * Expand a compact contract draft into a clean, deduplicated Fleet contract:
 *  - Injects default policy / resourceLimits / constraints / ownerDecisionClasses when omitted.
 *  - Expands `rulesPacks` (array of built-in pack IDs) into `compose` without duplicates.
 *  - Strips top-level checks whose command is already duplicated in catalog task checks.
 *  - Optionally auto-swaps `scope-only` -> `non-git-scope-only` (capturing baseline) on non-Git folders.
 */
function compileCompactContract(input, options = {}) {
  const defaults = isObject(options.defaults) ? options.defaults : {};
  const contract = structuredClone(isObject(input) ? input : {});
  const transformations = [];

  if (contract.policy === undefined) {
    contract.policy = structuredClone(isObject(defaults.policy) ? defaults.policy : DEFAULT_POLICY);
    transformations.push('injected-default-policy');
  }
  if (contract.resourceLimits === undefined) {
    contract.resourceLimits = structuredClone(isObject(defaults.resourceLimits) ? defaults.resourceLimits : { maxAgents: 1 });
    transformations.push('injected-default-resourceLimits');
  }
  if (contract.constraints === undefined && isObject(defaults.constraints)) {
    contract.constraints = structuredClone(defaults.constraints);
    transformations.push('injected-default-constraints');
  }
  if (contract.ownerDecisionClasses === undefined && Array.isArray(defaults.ownerDecisionClasses)) {
    contract.ownerDecisionClasses = [...defaults.ownerDecisionClasses];
    transformations.push('injected-default-ownerDecisionClasses');
  }

  // Expand `rulesPacks` shorthand into `compose`
  const packs = Array.isArray(contract.rulesPacks) ? contract.rulesPacks
    : Array.isArray(defaults.rulesPacks) ? defaults.rulesPacks : [];
  if (contract.rulesPacks !== undefined) delete contract.rulesPacks;
  if (packs.length) {
    const compose = Array.isArray(contract.compose) ? contract.compose : [];
    const existingUses = new Set(walkComposeRefs(compose).map((r) => r.use));
    for (const packId of packs) {
      if (typeof packId === 'string' && packId && !existingUses.has(packId)) {
        compose.push({ use: packId });
        existingUses.add(packId);
        transformations.push(`added-rule-pack:${packId}`);
      }
    }
    if (compose.length) contract.compose = compose;
  }

  // Deduplicate top-level checks that already appear verbatim in catalog task checks
  if (Array.isArray(contract.catalog) && Array.isArray(contract.checks) && contract.checks.length) {
    const catalogCmds = new Set();
    for (const bundle of contract.catalog) {
      const chks = bundle?.semantics?.completion?.checks;
      if (Array.isArray(chks)) {
        for (const c of chks) {
          const nc = normCmd(c?.command);
          if (nc) catalogCmds.add(nc);
        }
      }
    }
    const beforeLen = contract.checks.length;
    contract.checks = contract.checks.filter((c) => {
      const nc = normCmd(c?.command);
      return !nc || !catalogCmds.has(nc);
    });
    if (contract.checks.length < beforeLen) {
      transformations.push(`deduped-checks:${beforeLen - contract.checks.length}`);
      if (!contract.checks.length) delete contract.checks;
    }
  }

  // Optional auto-swap of scope-only -> non-git-scope-only on non-Git workspaces
  const folder = isObject(contract.scope) && typeof contract.scope.folder === 'string' ? contract.scope.folder : null;
  if (options.autoSwapNonGitScope && folder && fs.existsSync(folder) && !isGitRepo(folder) && Array.isArray(contract.compose)) {
    let swapped = false;
    for (const ref of walkComposeRefs(contract.compose)) {
      if (ref.use === 'scope-only') {
        const baselineFile = options.baselineFile || '.fleet-scope-baseline.json';
        if (options.autoCaptureBaseline) captureScopeBaseline(folder, { outFile: baselineFile });
        ref.use = 'non-git-scope-only';
        ref.params = { ...(isObject(ref.params) ? ref.params : {}), baseline: baselineFile };
        swapped = true;
      }
    }
    if (swapped) transformations.push('swapped-scope-only-to-non-git-scope-only');
  }

  return { contract, transformations };
}

/**
 * Deterministic zero-token pre-submit validation for a Fleet contract.
 * Returns { ok, status: 'pass'|'refuse', errors, warnings, fixes, reviewSummary }.
 */
function preflightContract(contract, options = {}) {
  const errors = [];
  const warnings = [];
  const fixes = [];

  if (!isObject(contract)) {
    return {
      ok: false,
      status: 'refuse',
      errors: [{ code: 'CONTRACT_NOT_OBJECT', message: 'contract must be a JSON object.' }],
      warnings,
      fixes,
      reviewSummary: null,
    };
  }

  const folder = isObject(contract.scope) && typeof contract.scope.folder === 'string' ? contract.scope.folder : null;
  const remoteTarget = targetsRemoteHost(contract, folder);
  const checkFs = options.checkFilesystem !== false && !remoteTarget;

  // 1. Verify scope.folder exists
  let folderExists = false;
  let folderIsGit = false;
  if (folder && checkFs) {
    try {
      folderExists = fs.existsSync(folder) && fs.statSync(folder).isDirectory();
    } catch {
      folderExists = false;
    }
    if (!folderExists && !options.allowMissingFolder) {
      errors.push({
        code: 'SCOPE_FOLDER_MISSING',
        message: `scope.folder does not exist or is not a directory: ${folder}`,
      });
    } else if (folderExists) {
      folderIsGit = isGitRepo(folder);
    }
  }

  // 2. Verify local input references exist
  if (checkFs && Array.isArray(contract.inputs)) {
    for (const inp of contract.inputs) {
      const ref = isObject(inp) ? (inp.reference || inp.path) : null;
      if (typeof ref !== 'string' || !ref.trim()) continue;
      if (!looksLikeFilesystemPath(inp, ref)) continue;
      const candidate = path.isAbsolute(ref) ? ref : (folder ? path.resolve(folder, ref) : null);
      if (candidate && !fs.existsSync(candidate)) {
        errors.push({
          code: 'INPUT_PATH_MISSING',
          message: `Declared input "${inp.id || ref}" does not exist on disk: ${candidate}`,
        });
      }
    }
  }

  // 3. Compile compose + catalog and verify snippet compatibility with workspace
  let compiled = null;
  const composeRefs = walkComposeRefs(contract.compose);
  const usedSnippets = new Set(composeRefs.map((r) => r.use));

  if (contract.compose !== undefined) {
    compiled = catalog.compileContract({ catalog: contract.catalog, compose: contract.compose });
    if (compiled.status !== 'compiled') {
      for (const p of compiled.problems || []) {
        errors.push({ code: 'COMPOSITION_INVALID', message: `${p.code}: ${p.message}` });
      }
    }
  }

  // 4. Catch git-based snippets (scope-only, committed) used against non-Git folders!
  if (checkFs && folderExists && !folderIsGit) {
    if (usedSnippets.has('scope-only')) {
      errors.push({
        code: 'SCOPE_ONLY_NON_GIT',
        message: `scope-only requires a Git repository, but ${folder} is not a Git worktree. Swap to non-git-scope-only with a baseline manifest.`,
      });
      fixes.push({
        code: 'swap-non-git-scope-only',
        paste: { use: 'non-git-scope-only', params: { paths: composeRefs.find((r) => r.use === 'scope-only')?.params?.paths || 'src/', baseline: '.fleet-scope-baseline.json' } },
      });
    }
    if (usedSnippets.has('committed')) {
      errors.push({
        code: 'COMMITTED_NON_GIT',
        message: `committed snippet requires a Git repository, but ${folder} is not a Git worktree.`,
      });
    }
  }

  // 5. Check non-git-scope-only baseline exists on disk
  if (checkFs && folderExists && usedSnippets.has('non-git-scope-only')) {
    for (const ref of composeRefs.filter((r) => r.use === 'non-git-scope-only')) {
      const base = ref.params?.baseline || '.fleet-scope-baseline.json';
      const baseAbs = path.isAbsolute(base) ? base : path.resolve(folder, base);
      if (!fs.existsSync(baseAbs)) {
        errors.push({
          code: 'SCOPE_BASELINE_MISSING',
          message: `non-git-scope-only baseline manifest not found: ${baseAbs}. Capture it via contract-preflight --mode baseline first.`,
        });
      }
    }
  }

  // 6. Inspect check commands for duplicate commands, Node 22 directory test bug, and missing pre-existing scripts
  const allChecks = [];
  if (Array.isArray(contract.checks)) allChecks.push(...contract.checks);
  if (compiled && compiled.status === 'compiled') {
    allChecks.push(...compiled.checks);
    for (const t of compiled.tasks || []) allChecks.push(...(t.checks || []));
  }
  const outputPaths = new Set(
    (Array.isArray(contract.outputs) ? contract.outputs : [])
      .map((o) => (isObject(o) ? (o.path || o.id) : null))
      .filter((x) => typeof x === 'string')
  );

  // Detect intra-contract duplicate check commands between top-level checks and catalog tasks
  if (Array.isArray(contract.catalog) && Array.isArray(contract.checks)) {
    const catCmds = new Set();
    for (const b of contract.catalog) {
      for (const c of b?.semantics?.completion?.checks || []) {
        const nc = normCmd(c?.command);
        if (nc) catCmds.add(nc);
      }
    }
    for (const c of contract.checks) {
      const nc = normCmd(c?.command);
      if (nc && catCmds.has(nc)) {
        warnings.push({
          code: 'DUPLICATE_CHECK_IN_CONTRACT',
          message: `Top-level check "${c.id}" duplicates a catalog task check command; run compileCompactContract to strip duplicates.`,
        });
      }
    }
  }

  for (const chk of allChecks) {
    if (!isObject(chk) || typeof chk.command !== 'string') continue;
    if (DIRECTORY_TEST_RE.test(chk.command)) {
      errors.push({
        code: 'NODE_TEST_DIRECTORY_ARG',
        message: `Check "${chk.id}" passes a directory to node --test (${chk.command}); Node 22+ requires explicit file globs.`,
      });
    }
    if (checkFs && folderExists) {
      const m = SCRIPT_REF_RE.exec(chk.command.trim());
      if (m) {
        const relScript = m[1];
        const absScript = path.isAbsolute(relScript) ? relScript : path.resolve(folder, relScript);
        const createdByContract = outputPaths.has(relScript)
          || JSON.stringify(contract.objective || '').includes(relScript)
          || JSON.stringify(contract.definitionOfDone || '').includes(relScript);
        if (!fs.existsSync(absScript) && !createdByContract) {
          warnings.push({
            code: 'CHECK_SCRIPT_NOT_YET_PRESENT',
            message: `Check "${chk.id}" references script "${relScript}" which is not yet on disk or listed in outputs.`,
          });
        }
      }
    }
  }

  // 7. Run Fleet's native contract reviewer (generalizes v5te.sh open=0 gate!)
  let reviewSummary = null;
  try {
    const view = review.reviewContract(contract);
    const revFixes = review.authoringFixes(contract, view);
    fixes.push(...revFixes);
    const openCount = Array.isArray(view.openPoints) ? view.openPoints.length : 0;
    const undeclaredChoices = view.space?.undeclaredChoices || 0;
    const trustOnlyCount = Array.isArray(view.trustOnly) ? view.trustOnly.length : 0;
    reviewSummary = { openCount, undeclaredChoices, trustOnlyCount };

    const envFleetLevel = String(options.fleetLevel || process.env.TEHARNESS_FLEET_LEVEL || '').trim().toLowerCase();
    const allowOpenByMode = options.allowOpenPoints === true
      || process.env.TEHARNESS_ALLOW_OPEN_POINTS === '1'
      || envFleetLevel === 'max';
    const allowOpen = (typeof options.allowOpenReason === 'string' && options.allowOpenReason.trim().length > 0)
      || allowOpenByMode;
    if (!allowOpen && (openCount > 0 || undeclaredChoices > 0)) {
      errors.push({
        code: 'REVIEW_OPEN_POINTS',
        message: `Pre-submit review found ${openCount} open point(s) and ${undeclaredChoices} undeclared choice(s). Resolve them with checks/intentions or supply allowOpenReason.`,
        openPoints: (view.openPoints || []).slice(0, 10).map((p) => ({ why: p.why, text: p.text, task: p.task })),
      });
    } else if (allowOpenByMode && (openCount > 0 || undeclaredChoices > 0)) {
      warnings.push({
        code: 'REVIEW_OPEN_POINTS_ADVISORY',
        message: `Lightened f(x) advisory: ${openCount} open point(s) and ${undeclaredChoices} undeclared choice(s) noted without blocking submit (hard safety/scope/check gates still enforced).`,
        openPoints: (view.openPoints || []).slice(0, 10).map((p) => ({ why: p.why, text: p.text, task: p.task })),
      });
    }
  } catch (err) {
    warnings.push({ code: 'REVIEW_UNAVAILABLE', message: `Review could not run: ${err.message}` });
  }

  let quotaSaverSplit = null;
  const envPreset = String(options.activationPreset || process.env.TEHARNESS_ACTIVATION_PRESET || '').trim().toLowerCase();
  const envTeciNodes = Number(options.teciNodes ?? process.env.TEHARNESS_TECI_NODES ?? 0);
  if (envPreset === 'saver' && Number.isSafeInteger(envTeciNodes) && envTeciNodes > 0) {
    try {
      quotaSaverSplit = teciSplit.planQuotaSaverContractSplit(contract, {
        preset: 'saver',
        teciApiEnabled: true,
        teciNodes: envTeciNodes,
        workspaceDir: folder || undefined,
      });
    } catch { /* non-blocking advisory */ }
  }

  return {
    ok: errors.length === 0,
    status: errors.length === 0 ? 'pass' : 'refuse',
    errors,
    warnings,
    fixes,
    reviewSummary,
    ...(quotaSaverSplit ? { quotaSaverSplit: quotaSaverSplit.summary } : {}),
  };
}

/**
 * Preflight a Fleet V6 graph submission: validates DAG acyclicity, dependency references,
 * finalGuards presence, and runs preflightContract on every node contract.
 */
function preflightGraph(graphInput, options = {}) {
  const errors = [];
  const warnings = [];
  const nodeResults = {};

  if (!isObject(graphInput)) {
    return { ok: false, status: 'refuse', errors: [{ code: 'GRAPH_NOT_OBJECT', message: 'graph submission must be a JSON object.' }], warnings, nodeResults };
  }
  const nodes = Array.isArray(graphInput.nodes) ? graphInput.nodes
    : isObject(graphInput.nodes) ? Object.entries(graphInput.nodes).map(([id, n]) => ({ id, ...(isObject(n) ? n : {}) }))
      : [];
  if (!nodes.length) {
    errors.push({ code: 'GRAPH_EMPTY_NODES', message: 'Graph submission must contain at least one node.' });
    return { ok: false, status: 'refuse', errors, warnings, nodeResults };
  }

  const nodeMap = new Map();
  for (const n of nodes) {
    const id = n.id || n.nodeId;
    if (typeof id !== 'string' || !id.trim()) {
      errors.push({ code: 'GRAPH_NODE_ID_MISSING', message: 'Every graph node requires a non-empty id.' });
      continue;
    }
    if (nodeMap.has(id)) errors.push({ code: 'GRAPH_DUPLICATE_NODE_ID', message: `Duplicate graph node id: ${id}` });
    nodeMap.set(id, n);
  }

  // Dependency resolution & cycle detection
  const visiting = new Set(), visited = new Set();
  function dfs(id) {
    if (visiting.has(id)) {
      errors.push({ code: 'GRAPH_CYCLE', message: `Cycle detected involving node "${id}".` });
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    const n = nodeMap.get(id);
    const deps = Array.isArray(n?.dependsOn) ? n.dependsOn : Array.isArray(n?.after) ? n.after : [];
    for (const dep of deps) {
      const depId = typeof dep === 'string' ? dep : dep?.nodeId || dep?.id;
      if (!nodeMap.has(depId)) {
        errors.push({ code: 'GRAPH_MISSING_DEPENDENCY', message: `Node "${id}" depends on unknown node "${depId}".` });
      } else {
        dfs(depId);
      }
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of nodeMap.keys()) dfs(id);

  // Check finalGuards
  const guards = Array.isArray(graphInput.finalGuards) ? graphInput.finalGuards : [];
  if (!guards.length) {
    warnings.push({ code: 'GRAPH_NO_FINAL_GUARDS', message: 'Graph omits finalGuards; add explicit finalGuards so the graph can reach verified status.' });
  } else {
    for (const g of guards) {
      if (g?.nodeId && !nodeMap.has(g.nodeId)) {
        errors.push({ code: 'GRAPH_GUARD_UNKNOWN_NODE', message: `finalGuard references unknown node "${g.nodeId}".` });
      }
    }
  }

  // Preflight each node contract
  for (const [id, n] of nodeMap.entries()) {
    const nodeContract = isObject(n.contract) ? n.contract : n;
    const res = preflightContract(nodeContract, options);
    nodeResults[id] = res;
    if (!res.ok) {
      for (const e of res.errors) {
        errors.push({ code: `NODE:${id}:${e.code}`, message: `[node ${id}] ${e.message}` });
      }
    }
  }

  return {
    ok: errors.length === 0,
    status: errors.length === 0 ? 'pass' : 'refuse',
    errors,
    warnings,
    nodeResults,
  };
}

/**
 * Evaluate a Claude / Codex / agy PreToolUse hook event.
 * Non-contract tools always pass immediately.
 */
function parseMaybeJsonObject(value) {
  let cur = value;
  for (let i = 0; i < 2 && typeof cur === 'string'; i += 1) {
    const trimmed = cur.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('"')) break;
    try { cur = JSON.parse(trimmed); } catch { break; }
  }
  return isObject(cur) ? cur : {};
}

function extractHookToolCall(event, provider) {
  if (provider === 'agy' && isObject(event?.toolCall)) {
    const callName = String(event.toolCall.name || '');
    const callArgs = parseMaybeJsonObject(event.toolCall.args);
    const server = String(callArgs.ServerName || callArgs.serverName || callArgs.server_name || '').trim();
    const mcpTool = String(callArgs.ToolName || callArgs.toolName || callArgs.tool_name || '').trim();
    if ((callName === 'call_mcp_tool' || callName === 'mcp_tool' || server) && server && mcpTool) {
      return {
        toolName: `mcp__${server}__${mcpTool}`,
        toolInput: parseMaybeJsonObject(callArgs.Arguments ?? callArgs.arguments),
      };
    }
    return { toolName: callName, toolInput: callArgs };
  }
  return {
    toolName: String(event?.tool_name || event?.toolName || event?.name || ''),
    toolInput: isObject(event?.tool_input) ? event.tool_input : isObject(event?.arguments) ? event.arguments : {},
  };
}

const AGY_BYPASS_FLAG = '--dangerously-skip-permissions';
const AGY_CLI_ARG_RE = /^\.?(?:agy|antigravity)(?:[.-][A-Za-z0-9._-]*)?(?:\.exe|\.js)?$/i;

function expandAncestorTokens(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return [];
  const base0 = path.basename(String(argv[0] || '').replace(/\\/g, '/'));
  if (/^cmd(?:\.exe)?$/i.test(base0)) {
    const cIdx = argv.findIndex((t, idx) => idx > 0 && /^\/c$/i.test(String(t || '').trim()));
    if (cIdx >= 0 && cIdx + 1 < argv.length) {
      const rest = argv.slice(cIdx + 1).join(' ');
      const unwrapped = rest.length > 1 && rest.startsWith('"') && rest.endsWith('"') ? rest.slice(1, -1) : rest;
      const inner = (unwrapped.match(/"[^"]*"|\S+/g) || [])
        .map((s) => (s.length > 1 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s))
        .filter(Boolean);
      return [...argv.slice(0, cIdx + 1), ...inner];
    }
  }
  return argv.map((t) => String(t ?? ''));
}

function isAgyArgv(argv) {
  const tokens = expandAncestorTokens(argv);
  if (tokens.length === 0) return false;
  const names = tokens.slice(0, 2);
  const ddIdx = tokens.slice(0, 12).indexOf('--');
  if (ddIdx >= 0 && ddIdx + 1 < tokens.length) names.push(tokens[ddIdx + 1]);
  const base0 = path.basename(String(tokens[0] || '').replace(/\\/g, '/'));
  if (/^cmd(?:\.exe)?$/i.test(base0)) {
    const cIdx = tokens.findIndex((t, idx) => idx > 0 && /^\/c$/i.test(t.trim()));
    if (cIdx >= 0 && cIdx + 1 < tokens.length) names.push(tokens[cIdx + 1]);
  }
  if (/^python3?(?:\.\d+)?(?:\.exe)?$/i.test(base0)) {
    let pyIdx = 1;
    while (pyIdx < tokens.length && tokens[pyIdx].startsWith('-') && tokens[pyIdx] !== '--') pyIdx += 1;
    if (pyIdx < tokens.length && tokens[pyIdx].endsWith('.py')) {
      for (let k = pyIdx + 1; k < Math.min(tokens.length, pyIdx + 5); k += 1) {
        names.push(tokens[k]);
      }
    }
  }
  return names.some((a) => AGY_CLI_ARG_RE.test(path.basename(String(a || '').replace(/\\/g, '/'))));
}

function readAncestorArgvs(limit = 40) {
  const chain = [];
  if (process.platform === 'linux') {
    let pid = process.pid;
    for (let i = 0; i < limit; i += 1) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rp = stat.lastIndexOf(')');
        if (rp < 0) break;
        const ppid = Number(stat.slice(rp + 1).trim().split(/\s+/)[1]);
        if (!Number.isInteger(ppid) || ppid <= 0 || ppid === pid) break;
        const rawCmd = fs.readFileSync(`/proc/${ppid}/cmdline`);
        const argv = rawCmd.toString('utf8').split('\0').filter(Boolean);
        chain.push(argv);
        if (ppid <= 1) break;
        pid = ppid;
      } catch {
        break;
      }
    }
    return chain;
  }
  if (process.platform !== 'win32') {
    let pid = process.pid;
    for (let i = 0; i < limit; i += 1) {
      try {
        const out = execFileSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim();
        const m = /^(\d+)\s+/.exec(out);
        if (!m) break;
        const ppid = Number(m[1]);
        if (!Number.isInteger(ppid) || ppid <= 0 || ppid === pid) break;
        const pout = execFileSync('ps', ['-o', 'args=', '-p', String(ppid)], { encoding: 'utf8', timeout: 2000 }).trim();
        const argv = (pout.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((s) => s.replace(/^['"]|['"]$/g, ''));
        chain.push(argv);
        if (ppid <= 1) break;
        pid = ppid;
      } catch {
        break;
      }
    }
    return chain;
  }
  try {
    const psOut = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'],
      { encoding: 'utf8', timeout: 5000 },
    );
    const rows = JSON.parse(psOut || '[]');
    const byPid = new Map();
    for (const r of Array.isArray(rows) ? rows : [rows]) {
      if (!r || !Number.isInteger(Number(r.ProcessId))) continue;
      const line = String(r.CommandLine || '');
      const argv = (line.match(/"[^"]*"|\S+/g) || []).map((s) => (s.length > 1 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s));
      byPid.set(Number(r.ProcessId), { ppid: Number(r.ParentProcessId || 0), argv });
    }
    let pid = process.pid;
    for (let i = 0; i < limit; i += 1) {
      const rec = byPid.get(pid);
      if (!rec || rec.ppid <= 0 || rec.ppid === pid) break;
      const parent = byPid.get(rec.ppid);
      if (!parent) break;
      chain.push(parent.argv);
      pid = rec.ppid;
    }
  } catch {}
  return chain;
}

function isNodeTestRunnerArgv(tokens) {
  if (!Array.isArray(tokens) || tokens.length < 2) return false;
  const base0 = path.basename(String(tokens[0] || '').replace(/\\/g, '/'));
  if (!/^node(?:\.exe)?$/i.test(base0)) return false;
  return tokens.includes('--test');
}

function hasAgyBypassAncestor(ancestors = null) {
  const explicit = Array.isArray(ancestors);
  const chain = explicit ? ancestors : readAncestorArgvs();
  for (const argv of chain) {
    const tokens = expandAncestorTokens(argv);
    if (!explicit && isNodeTestRunnerArgv(tokens)) return false;
    if (isAgyArgv(tokens)) {
      return tokens.includes(AGY_BYPASS_FLAG);
    }
  }
  return false;
}

function agyPassStdout(options = {}) {
  // AGY --dangerously-skip-permissions treats {} as denial, requiring {"decision":"allow"}.
  // Non-bypass interactive AGY sessions MUST receive {} so the hook never auto-approves.
  // Check both TEHARNESS_AGY_BYPASS=1 and live process ancestry
  // so standalone non-TEHarness `agy --dangerously-skip-permissions` sessions sharing hooks.json
  // are never blocked on unrelated MCP calls.
  if (process.env.TEHARNESS_AGY_BYPASS === '1') {
    return JSON.stringify({ decision: 'allow' });
  }
  if (process.env.TEHARNESS_AGY_HOOKS_ACTIVE === '1' && !Array.isArray(options.ancestors)) {
    return '{}';
  }
  const bypass = hasAgyBypassAncestor(options.ancestors);
  return bypass ? JSON.stringify({ decision: 'allow' }) : '{}';
}

function decidePreToolUseHook(event, options = {}) {
  const provider = options.provider || 'claude';
  const { toolName, toolInput } = extractHookToolCall(event, provider);
  const passResult = () => {
    if (provider === 'agy') {
      return { exitCode: 0, stdout: agyPassStdout(options) };
    }
    return { exitCode: 0, stdout: '' };
  };

  if (process.env.FLEET_CONTRACT_PREFLIGHT === '0') return passResult();
  if (provider === 'agy' && options.requireActiveEnv === true && process.env.TEHARNESS_AGY_HOOKS_ACTIVE !== '1') {
    return passResult();
  }
  if (!CONTRACT_SUBMIT_RE.test(toolName)) return passResult();
  const strictReview = options.strictReview === true || process.env.FLEET_PREFLIGHT_STRICT_REVIEW === '1';
  // Fleet MCP schemas enforce additionalProperties:false, so live hooks only hard-deny deterministic
  // structural/filesystem/check bugs unless strict review gating is explicitly opted in.
  const allowOpenReason = toolInput.allowOpenReason || process.env.FLEET_ALLOW_OPEN_REASON || (strictReview ? '' : 'hook-advisory');
  const isGraph = /graph[._]submit$/.test(toolName);
  const isAmend = /contract[._]amend$/.test(toolName);

  // For amendments, only validate filesystem/check syntax on patched fields (partial patches don't have full objective)
  let result;
  if (isGraph) {
    result = preflightGraph(toolInput.graph || toolInput, { ...options, allowOpenReason });
  } else if (isAmend) {
    const patch = isObject(toolInput.patch) ? toolInput.patch : {};
    result = preflightContract(patch, { ...options, allowOpenReason: allowOpenReason || 'amend-partial' });
    // Filter out missing-objective noise on partial amend patches
    result.errors = result.errors.filter((e) => e.code !== 'REVIEW_OPEN_POINTS');
    result.ok = result.errors.length === 0;
    result.status = result.ok ? 'pass' : 'refuse';
  } else {
    const targetContract = isObject(toolInput.contract) ? toolInput.contract : toolInput;
    result = preflightContract(targetContract, { ...options, allowOpenReason });
  }

  if (result.ok) return passResult();

  const summary = result.errors.map((e) => `[${e.code}] ${e.message}`).join(' | ');
  if (provider === 'agy') {
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        decision: 'deny',
        reason: `contract-preflight refused ${toolName}: ${summary}`,
      }),
    };
  }
  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `contract-preflight refused ${toolName}: ${summary}`,
    },
    preflight: { errors: result.errors, fixes: result.fixes.slice(0, 6) },
  };
  return { exitCode: 0, stdout: JSON.stringify(payload) };
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function main(argv) {
  const mode = flagValue(argv, '--mode') || 'check';
  const defaultsPath = flagValue(argv, '--defaults');
  const defaults = defaultsPath && fs.existsSync(defaultsPath) ? JSON.parse(fs.readFileSync(defaultsPath, 'utf8')) : {};

  if (mode === 'hook') {
    const provider = flagValue(argv, '--provider') || 'claude';
    const failOpen = () => {
      if (provider === 'agy') {
        process.stdout.write(`${agyPassStdout()}\n`);
      }
      process.exit(0);
    };
    try {
      const raw = fs.readFileSync(0, 'utf8');
      if (!raw.trim()) failOpen();
      let event;
      try { event = JSON.parse(raw); } catch { failOpen(); }
      const decision = decidePreToolUseHook(event, { provider, defaults, requireActiveEnv: provider === 'agy' });
      if (decision.stdout) process.stdout.write(`${decision.stdout}\n`);
      process.exit(decision.exitCode);
    } catch {
      failOpen();
    }
  }

  if (mode === 'baseline') {
    const folder = flagValue(argv, '--folder') || process.cwd();
    const outFile = flagValue(argv, '--out') || '.fleet-scope-baseline.json';
    const res = captureScopeBaseline(folder, { outFile });
    process.stdout.write(`${JSON.stringify({ ok: true, target: res.target, fileCount: res.fileCount })}\n`);
    process.exit(0);
  }

  const filePath = flagValue(argv, '--file');
  const raw = filePath ? fs.readFileSync(filePath, 'utf8') : fs.readFileSync(0, 'utf8');
  const doc = JSON.parse(raw);

  if (mode === 'compile') {
    const autoSwapNonGitScope = argv.includes('--auto-swap-non-git');
    const autoCaptureBaseline = argv.includes('--capture-baseline');
    const compiled = compileCompactContract(doc.contract || doc, { defaults, autoSwapNonGitScope, autoCaptureBaseline });
    process.stdout.write(`${JSON.stringify(compiled, null, 2)}\n`);
    process.exit(0);
  }

  // check mode
  const allowOpenReason = flagValue(argv, '--allow-open-reason') || '';
  const isGraph = argv.includes('--graph') || Array.isArray(doc.nodes) || isObject(doc.graph);
  const res = isGraph
    ? preflightGraph(doc.graph || doc, { allowOpenReason })
    : preflightContract(doc.contract || doc, { allowOpenReason });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  process.exit(res.ok ? 0 : 2);
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = Object.freeze({
  DEFAULT_POLICY,
  captureScopeBaseline,
  compileCompactContract,
  preflightContract,
  preflightGraph,
  decidePreToolUseHook,
  hasAgyBypassAncestor,
});

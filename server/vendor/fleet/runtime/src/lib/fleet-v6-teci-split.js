'use strict';

// Quota-Saver Fleet contract & graph splitter -> TECI sub-task router.
// Pure, deterministic, zero external dependencies, zero personal data.
//
// Invariants:
//   1. Global `n` (teciNodes) governs ONLY max concurrent TECI agents/nodes — NEVER caps frontier workers.
//   2. When TECI API is OFF (or teciNodes <= 0), effective `n` is 0n and ZERO sub-tasks route to TECI.
//   3. High-stakes (secrets, auth, billing, deploy, production, destructive, patent), multi-file writes,
//      architecture/design synthesis, and external side-effects stay fail-closed on frontier models.
//   4. Every TECI-routed sub-task carries automatic fail-closed fallback to frontier on abstention, error,
//      or failed verification checks.

const TECI_SUBTASK_KINDS = Object.freeze([
  'localize',
  'inspect-code',
  'digest-diff',
  'digest-test-log',
  'lint-config',
  'verify-output',
  'repair-output',
  'rerank-candidates',
  'eval-exact',
  'draft-tests',
  'draft-docs',
  'format-boilerplate',
  'read-verify',
]);

const RAW_SECRET_VALUE_RE = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9]{12,}|sk_live_[A-Za-z0-9]{12,}|rk_live_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|whsec_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,})|Bearer\s+[A-Za-z0-9._~+/-]{16,})/i;

const HIGH_STAKES_RULES = Object.freeze([
  { marker: 'secrets', pattern: /(?:^|[^A-Za-z0-9])(secret|secrets|api[_ -]?key|private[_ -]?key|kms|password|passwd|credential|credentials|oauth|sso|rbac|iam)(?:[^A-Za-z0-9]|$)/i },
  { marker: 'secrets', pattern: RAW_SECRET_VALUE_RE },
  { marker: 'billing', pattern: /(?:^|[^A-Za-z0-9])(billing|stripe|invoice|payment|charge|paddle|payout)(?:[^A-Za-z0-9]|$)/i },
  { marker: 'production', pattern: /(?:^|[^A-Za-z0-9])(production|prod-db|live-cluster)(?:[^A-Za-z0-9]|$)/i },
  { marker: 'deploy', pattern: /(?:^|[^A-Za-z0-9])(deploy|deployment|release|publish|git\s+push|npm\s+publish)(?:[^A-Za-z0-9]|$)/i },
  { marker: 'destructive', pattern: /(?:^|[^A-Za-z0-9])(delete|drop\s+table|rm\s+-rf|wipe|truncate|force-push)(?:[^A-Za-z0-9]|$)/i },
  { marker: 'patent', pattern: /(?:^|[^A-Za-z0-9])(patent|filing)(?:[^A-Za-z0-9]|$)/i },
]);

const STRICT_READ_SECRETS_RE = /(?:(?:^|[^A-Za-z0-9])(secret|secrets|api[_ -]?key|private[_ -]?key|kms|password|passwd|credential|credentials|oauth|sso|rbac|iam)(?:[^A-Za-z0-9]|$)|(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9]{12,}|sk_live_[A-Za-z0-9]{12,}|rk_live_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|whsec_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,})|Bearer\s+[A-Za-z0-9._~+/-]{16,}))/i;

const FRONTIER_SYNTHESIS_RE = /\b(architect(?:ure|ural)?|redesign|design\s+(?:the\s+|a\s+)?(?:system|architecture|protocol|schema)|implement\s+(?:new|the|a|full|end-to-end)|refactor\s+(?:across|multiple|the\s+entire)|migrate\s+(?:the|all)|multi[- ]file\s+(?:edit|change|synthesis|rewrite)|write\s+new\s+feature|build\s+(?:the\s+|a\s+)?new|edit\s+files?|patch\s+(?:the\s+)?(?:server|codebase|repo)|sign[- ]?in|browser\s+login|submit\s+form|send\s+email)\b/i;

const WRITE_ACTION_RE = /\b(edit|modify|update|patch|refactor|implement|write|create|add\s+(?:endpoint|feature|route|handler|button|modal|support)|remove|rename|move|commit|push|merge|rebase|install)\b/i;

const TECI_KIND_MATCHERS = Object.freeze([
  {
    kind: 'localize',
    taskClass: 'summarize',
    requiresLocalPackaging: true,
    pattern: /\b(localiz(?:e|ation)|find\s+(?:relevant\s+)?(?:files?|symbols?|definitions?|references?)|locate\s+(?:where|files?|symbols?|code|handlers?)|map\s+(?:the\s+)?(?:repo|workspace|files?|codebase)|rank\s+(?:workspace\s+)?files?|context\s+compression|search\s+and\s+read|gather\s+context|narrow\s+down\s+files?)\b/i,
  },
  {
    kind: 'digest-diff',
    taskClass: 'summarize',
    requiresLocalPackaging: true,
    pattern: /\b(digest\s+(?:the\s+)?(?:git\s+)?diff|summarize\s+(?:the\s+)?(?:git\s+)?diff|review\s+(?:the\s+)?diff|inspect\s+(?:the\s+)?diff|changed\s+files?\s+summary|unified\s+diff)\b/i,
  },
  {
    kind: 'digest-test-log',
    taskClass: 'triage',
    requiresLocalPackaging: false,
    pattern: /\b(digest\s+(?:the\s+)?test(?:\s+log|\s+output)?|summarize\s+(?:the\s+)?(?:test|failure|error)\s+(?:log|output|trace)|triage\s+(?:test|log|stack\s+trace|traceback|failure)|extract\s+failing\s+tests?|parse\s+(?:tap|pytest|test)\s+(?:log|output))\b/i,
  },
  {
    kind: 'inspect-code',
    taskClass: 'code-micro',
    requiresLocalPackaging: true,
    pattern: /\b(inspect\s+(?:code|syntax|ast|exports?|functions?|classes|symbols?)|list\s+(?:exports?|functions?|classes|imports?|symbols?)|check\s+(?:python|js|javascript|typescript|node)?\s*syntax|syntax\s+(?:check|verification)|ast\s+(?:check|inspection|summary)|code\s+inspection)\b/i,
  },
  {
    kind: 'lint-config',
    taskClass: 'verify-draft',
    requiresLocalPackaging: true,
    pattern: /\b(lint\s+(?:config|json|yaml|toml|dockerfile|shell|bash|ini|terraform|hcl|nginx|k8s|kubernetes)|validate\s+(?:config|yaml|toml|json|schema|cron|manifest|terraform|nginx)|check\s+(?:config|json|yaml|toml|lint|terraform|nginx|k8s|kubernetes))\b/i,
  },
  {
    kind: 'repair-output',
    taskClass: 'receipt-draft',
    requiresLocalPackaging: false,
    pattern: /\b(repair\s+(?:malformed|broken|invalid)?\s*(?:json|sql|sqlite|yaml|toml|ini|diff|shell|regex|cron|output)|auto[- ]?repair|fix\s+(?:malformed|invalid)\s+(?:json|yaml|toml|sql|diff|syntax))\b/i,
  },
  {
    kind: 'rerank-candidates',
    taskClass: 'verify-draft',
    requiresLocalPackaging: false,
    pattern: /\b(rerank\s+candidates?|best[- ]of[- ]n|rank\s+candidate\s+(?:patches?|outputs?|answers?))\b/i,
  },
  {
    kind: 'verify-output',
    taskClass: 'verify-draft',
    requiresLocalPackaging: false,
    pattern: /\b(verify\s+(?:the\s+)?(?:output|response|patch|draft|receipt|json|sql|schema|unit[- ]?tests?|checks?|syntax|lint)|unit[- ]?test\s+verification|screen\s+(?:the\s+)?(?:draft|output|patch)|post[- ]?check|output\s+verification)\b/i,
  },
  {
    kind: 'eval-exact',
    taskClass: 'math-micro',
    requiresLocalPackaging: false,
    pattern: /\b(compare\s+semver|cidr|subnet|cron\s+expression|test\s+regex|base64|sha256|crc32|csv\s+to\s+json|deduplicate\s+lines?|sort\s+keys|exact\s+math|calculate|compute\s+\d)\b/i,
  },
  {
    kind: 'draft-tests',
    taskClass: 'verify-draft',
    requiresLocalPackaging: true,
    pattern: /\b(draft\s+(?:unit\s+)?tests?(?:\s+cases?|\s+plan|\s+matrix|\s+skeleton)?|generate\s+(?:unit\s+)?test\s+(?:cases?|plan|outline|scaffold|boilerplate)|outline\s+(?:unit\s+)?tests?|test\s+(?:scaffold|case\s+draft|matrix\s+draft))\b/i,
  },
  {
    kind: 'draft-docs',
    taskClass: 'summarize',
    requiresLocalPackaging: true,
    pattern: /\b(draft\s+(?:jsdoc|docstrings?|readme|changelog|release\s+notes|api\s+docs?|documentation|comments?)|generate\s+(?:jsdoc|docstrings?|readme\s+draft|changelog\s+draft|markdown\s+table)|summarize\s+(?:module|codebase|file|api)\s+(?:docs?|behavior|interface))\b/i,
  },
  {
    kind: 'format-boilerplate',
    taskClass: 'receipt-draft',
    requiresLocalPackaging: false,
    pattern: /\b(format\s+(?:json|yaml|toml|sql|markdown|table|boilerplate|config)|normalize\s+(?:json|yaml|toml|schema|config)|pretty[- ]?print\s+(?:json|yaml|toml)|boilerplate\s+(?:draft|template|schema))\b/i,
  },
  {
    kind: 'read-verify',
    taskClass: 'verify-draft',
    requiresLocalPackaging: true,
    pattern: /\b(read[- ]only\s+(?:audit|check|inspection|verification|summary|review)|check\s+(?:exports?|imports?|syntax|tests?|receipts?)|verify\s+(?:syntax|lint|formatting|json|schema))\b/i,
  },
]);

const STRUCTURED_ENVELOPE_RE = /"schema"\s*:\s*"(?:teci|tesi)\.(?:localize_context|rerank_candidates|verify_output|repair_output|route_effort)\.v1"/;

function normalizePreset(raw) {
  const s = String(raw || 'auto').trim().toLowerCase();
  if (s === 'off' || s === 'disabled' || s === 'none') return 'off';
  if (s === 'quota-saver' || s === 'quota_saver' || s === 'saver') return 'saver';
  if (s === 'frontier' || s === 'max-frontier') return 'frontier';
  return 'auto';
}

function normalizeTeciNodesCount(raw, teciApiEnabled) {
  if (!teciApiEnabled) return 0;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return 0;
  return Math.min(256, n);
}

function hasStrictSecretRisk(text) {
  return STRICT_READ_SECRETS_RE.test(String(text || ''));
}

function detectHighStakes(text, tags, isReadOnly = false) {
  const hay = `${String(text || '')} ${Array.isArray(tags) ? tags.join(' ') : ''}`;
  const markers = new Set();
  for (const rule of HIGH_STAKES_RULES) {
    if (isReadOnly && rule.marker === 'deploy') continue;
    if (isReadOnly && rule.marker === 'secrets') {
      if (STRICT_READ_SECRETS_RE.test(hay)) markers.add('secrets');
      continue;
    }
    if (rule.pattern.test(hay)) markers.add(rule.marker);
  }
  return [...markers];
}

/**
 * Classify one Fleet contract sub-task or graph node for TECI vs Frontier routing.
 * Strictly fail-closed: returns eligible=false whenever TECI API is off (0n), preset is frontier,
 * high-stakes markers are present, or the sub-task requires frontier write/architecture synthesis.
 */
function classifyFleetNodeForTeci(nodeOrTask = {}, opts = {}) {
  const rawPreset = normalizePreset(opts.preset ?? opts.activationPreset ?? 'auto');
  const teciApiEnabled = Boolean(opts.teciApiEnabled === true);
  const effectiveTeciNodes = normalizeTeciNodesCount(opts.teciNodes ?? opts.effectiveTeciNodes, teciApiEnabled);
  const tesiWorkflow = Boolean(opts.tesiWorkflow === true);
  const preset = (tesiWorkflow && rawPreset === 'auto' && teciApiEnabled && effectiveTeciNodes > 0) ? 'saver' : rawPreset;
  const title = String(nodeOrTask.title || nodeOrTask.name || nodeOrTask.id || '').trim();
  const objective = String(nodeOrTask.objective || nodeOrTask.text || nodeOrTask.prompt || title).trim();
  const combined = `${title} ${objective}`.trim();
  const scopeAccess = String(nodeOrTask.scope?.access || nodeOrTask.access || '').trim().toLowerCase();
  const explicitMode = String(nodeOrTask.mode || '').trim().toUpperCase();
  const touchedFiles = Array.isArray(nodeOrTask.touchedFiles) ? nodeOrTask.touchedFiles.filter(Boolean) : [];
  const tags = Array.isArray(nodeOrTask.tags) ? nodeOrTask.tags.filter(Boolean) : [];
  const explicitRoute = String(nodeOrTask.route || nodeOrTask.routing?.target || '').trim().toLowerCase();
  const modelPolicy = String(opts.modelPolicy || nodeOrTask?.modelPolicy || '').trim().toLowerCase();

  if (modelPolicy === 'local' || modelPolicy === 'turbo') {
    return {
      eligible: false,
      route: 'local',
      kind: null,
      taskClass: 'local-only',
      failClosed: false,
      failClosedReason: null,
      fallbackToFrontier: false,
      reason: 'model_policy_local',
      requiresLocalPackaging: false,
      score: 0,
    };
  }

  if (!teciApiEnabled || effectiveTeciNodes <= 0) {
    return {
      eligible: false,
      route: 'frontier',
      kind: null,
      taskClass: 'frontier-only',
      failClosed: false,
      failClosedReason: null,
      reason: 'teci_api_off_0n',
      requiresLocalPackaging: false,
      score: 0,
    };
  }

  if (preset === 'off' || (preset === 'frontier' && explicitRoute !== 'teci' && explicitRoute !== 'teci-api')) {
    return {
      eligible: false,
      route: 'frontier',
      kind: null,
      taskClass: 'frontier-only',
      failClosed: false,
      failClosedReason: null,
      reason: preset === 'off' ? 'tx_off' : 'frontier_preset',
      requiresLocalPackaging: false,
      score: 0,
    };
  }

  if (explicitRoute === 'frontier') {
    return {
      eligible: false,
      route: 'frontier',
      kind: null,
      taskClass: 'frontier-only',
      failClosed: false,
      failClosedReason: null,
      reason: 'explicit_frontier_route',
      requiresLocalPackaging: false,
      score: 0,
    };
  }

  const isStructuredEnvelope = STRUCTURED_ENVELOPE_RE.test(objective);
  const isReadDeclared = explicitMode === 'READ' || scopeAccess === 'read-only' || tags.includes('read-only') || isStructuredEnvelope;
  const highStakesMarkers = detectHighStakes(combined, tags, isReadDeclared && touchedFiles.length === 0);
  if (highStakesMarkers.length > 0 && !isStructuredEnvelope) {
    return {
      eligible: false,
      route: 'frontier',
      kind: null,
      taskClass: 'high-stakes',
      failClosed: true,
      failClosedReason: `HIGH_STAKES(${highStakesMarkers.join(',')})`,
      reason: `high_stakes_${highStakesMarkers[0]}`,
      requiresLocalPackaging: false,
      score: 0,
    };
  }

  if (touchedFiles.length > 3) {
    return {
      eligible: false,
      route: 'frontier',
      kind: null,
      taskClass: 'multi-file',
      failClosed: true,
      failClosedReason: 'HIGH_STAKES(multi-file)',
      reason: 'multi_file_frontier',
      requiresLocalPackaging: false,
      score: 0,
    };
  }

  if (isStructuredEnvelope) {
    return {
      eligible: true,
      route: 'teci',
      kind: 'verify-output',
      taskClass: 'verify-draft',
      failClosed: false,
      failClosedReason: null,
      reason: 'structured_teci_envelope',
      requiresLocalPackaging: false,
      score: 0.96,
    };
  }

  if (FRONTIER_SYNTHESIS_RE.test(combined)) {
    return {
      eligible: false,
      route: 'frontier',
      kind: null,
      taskClass: 'frontier-synthesis',
      failClosed: false,
      failClosedReason: null,
      reason: 'frontier_architecture_or_synthesis',
      requiresLocalPackaging: false,
      score: 0.1,
    };
  }

  let matched = null;
  for (const matcher of TECI_KIND_MATCHERS) {
    if (matcher.pattern.test(combined)) {
      matched = matcher;
      break;
    }
  }

  // Write verbs stay on frontier UNLESS the task is strictly inline deterministic output repair
  // (e.g., repair malformed JSON/YAML/SQL/diff) or explicitly read-only verification.
  const hasWriteVerb = WRITE_ACTION_RE.test(combined);
  if (hasWriteVerb && !isReadDeclared && matched?.kind !== 'repair-output') {
    return {
      eligible: false,
      route: 'frontier',
      kind: null,
      taskClass: 'frontier-write',
      failClosed: false,
      failClosedReason: null,
      reason: 'write_mutation_requires_frontier',
      requiresLocalPackaging: false,
      score: 0.15,
    };
  }

  if (matched) {
    // In quota-saver mode all matched read/verify/digest/localize/inspect/repair/eval kinds route to TECI.
    // In auto mode, self-contained / non-write verification & localization also qualify when explicitly read-only.
    const eligibleInPreset = preset === 'saver'
      || explicitRoute === 'teci'
      || explicitRoute === 'teci-api'
      || (preset === 'auto' && (!matched.requiresLocalPackaging || isReadDeclared));
    if (eligibleInPreset) {
      return {
        eligible: true,
        route: 'teci',
        kind: matched.kind,
        taskClass: matched.taskClass,
        failClosed: false,
        failClosedReason: null,
        reason: `teci_${matched.kind}`,
        requiresLocalPackaging: Boolean(matched.requiresLocalPackaging && !hasInlinePayload(objective)),
        score: preset === 'saver' ? 0.9 : 0.78,
      };
    }
  }

  if (preset === 'saver' && isReadDeclared && !hasWriteVerb) {
    return {
      eligible: true,
      route: 'teci',
      kind: 'read-verify',
      taskClass: 'summarize',
      failClosed: false,
      failClosedReason: null,
      reason: 'quota_saver_read_only_subtask',
      requiresLocalPackaging: !hasInlinePayload(objective),
      score: 0.75,
    };
  }

  return {
    eligible: false,
    route: 'frontier',
    kind: null,
    taskClass: 'frontier-general',
    failClosed: false,
    failClosedReason: null,
    reason: 'default_frontier',
    requiresLocalPackaging: false,
    score: 0.25,
  };
}

function hasInlinePayload(text) {
  const s = String(text || '');
  return s.includes('```') || (s.includes('@@') && s.includes('--- '))
    || s.includes('Traceback (most recent call last):')
    || /^\s*[\{\[]/.test(s);
}

const CONFIG_FILE_RE = /(?:^|\/)(?:Dockerfile|Containerfile|(?:docker-)?compose\.ya?ml)$|\.(?:ya?ml|toml|json|ndjson|jsonl|sql|graphql|gql|service|timer|socket|tf|hcl|conf)$/i;
const CODE_FILE_RE = /\.(?:mjs|js|cjs|ts|tsx|jsx|py)$/i;

function isSafeNonSecretFilePath(raw) {
  const clean = String(raw || '').replace(/^\.\//, '').trim();
  if (!clean || clean.startsWith('..') || clean.includes('..') || clean.includes('node_modules')) return false;
  if (/\.(?:env|pem|key|p12|pfx|crt|sqlite|db|lock)$/i.test(clean)) return false;
  if (/(?:^|[._/-])(?:env|secret|secrets|credential|credentials|password|passwd|token|tokens|apikey|api_key|oauth|vault)(?:[._/-]|$)/i.test(clean)) return false;
  return true;
}

function extractMentionedFiles(text) {
  const matches = String(text || '').match(/(?:\b[\w./-]+\.(?:mjs|js|cjs|ts|tsx|jsx|py|json|ndjson|jsonl|ya?ml|toml|sh|sql|graphql|gql|service|timer|socket|tf|hcl|conf)\b|(?:\b[\w./-]+\/)?(?:Dockerfile|Containerfile|(?:docker-)?compose\.ya?ml)\b)/g) || [];
  const seen = new Set();
  const out = [];
  for (const raw of matches) {
    const clean = raw.replace(/^\.\//, '');
    if (seen.has(clean) || !isSafeNonSecretFilePath(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 16) break;
  }
  return out;
}

function extractBulletedSteps(objective) {
  const lines = String(objective || '').split(/\r?\n/);
  const steps = [];
  for (const line of lines) {
    const m = /^\s*(?:[-*•]|\d+[.)])\s+(.{8,})$/.exec(line);
    if (m) steps.push(m[1].trim());
  }
  return steps.length >= 2 ? steps : [];
}

function buildWaves(nodes, effectiveTeciNodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const done = new Set();
  const remaining = new Set(nodes.map((n) => n.id));
  const waves = [];
  let guard = 0;

  while (remaining.size > 0 && guard < nodes.length + 4) {
    guard += 1;
    const ready = [];
    for (const id of remaining) {
      const node = byId.get(id);
      const deps = Array.isArray(node.dependsOn) ? node.dependsOn : [];
      if (deps.every((d) => done.has(d) || !byId.has(d))) {
        ready.push(node);
      }
    }
    if (ready.length === 0) {
      // Defensive cycle break: flush remaining in order.
      for (const id of remaining) ready.push(byId.get(id));
    }
    const teciReady = ready.filter((n) => n.route === 'teci');
    const frontierReady = ready.filter((n) => n.route !== 'teci');
    const maxTeci = Math.max(0, effectiveTeciNodes);

    if (teciReady.length > 0 && maxTeci > 0) {
      for (let i = 0; i < teciReady.length; i += maxTeci) {
        const chunk = teciReady.slice(i, i + maxTeci);
        waves.push({
          wave: waves.length + 1,
          teciNodes: chunk.map((n) => n.id),
          frontierNodes: i === 0 ? frontierReady.map((n) => n.id) : [],
          teciConcurrencyUsed: chunk.length,
          teciConcurrencyLimit: maxTeci,
        });
      }
    } else {
      waves.push({
        wave: waves.length + 1,
        teciNodes: [],
        frontierNodes: ready.map((n) => n.id),
        teciConcurrencyUsed: 0,
        teciConcurrencyLimit: maxTeci,
      });
    }
    for (const n of ready) {
      done.add(n.id);
      remaining.delete(n.id);
    }
  }
  return waves;
}

/**
 * Plan a Fleet contract or graph split for Quota-Saver TECI routing.
 *
 * Accepts:
 *   - Fleet graph `{ nodes: [...] }`
 *   - Composed Fleet contract `{ compose: [...], catalog: [...] }`
 *   - Coarse Fleet contract `{ objective, scope, subtasks?, checks?, touchedFiles? }`
 *
 * Returns a deterministic plan with `nodes`, `waves` (TECI chunks bounded to global `n`,
 * frontier NEVER bounded by `n`), and `summary`.
 */
function planQuotaSaverContractSplit(input = {}, opts = {}) {
  const rawPreset = normalizePreset(opts.preset ?? opts.activationPreset ?? 'auto');
  const teciApiEnabled = Boolean(opts.teciApiEnabled === true);
  const effectiveTeciNodes = normalizeTeciNodesCount(opts.teciNodes ?? opts.effectiveTeciNodes, teciApiEnabled);
  const tesiWorkflow = Boolean(opts.tesiWorkflow === true);
  const preset = (tesiWorkflow && rawPreset === 'auto' && teciApiEnabled && effectiveTeciNodes > 0) ? 'saver' : rawPreset;
  const quotaSaverActive = Boolean((preset === 'saver' || (tesiWorkflow && rawPreset !== 'frontier')) && teciApiEnabled && effectiveTeciNodes > 0);
  const classifyFn = typeof opts.classifySubtask === 'function'
    ? opts.classifySubtask
    : (item, cOpts) => classifyFleetNodeForTeci(item, cOpts);

  const classifyOpts = {
    preset,
    tesiWorkflow,
    teciApiEnabled,
    teciNodes: effectiveTeciNodes,
    policyMode: opts.policyMode || (teciApiEnabled ? 'auto' : 'frontier-only'),
    isRemote: Boolean(opts.isRemote),
  };

  let mode = 'decomposed';
  const rawNodes = [];

  if (Array.isArray(input?.nodes) && input.nodes.length > 0) {
    mode = 'graph';
    for (let i = 0; i < input.nodes.length; i += 1) {
      const n = input.nodes[i] || {};
      const c = n.contract || n;
      const id = String(n.id || `node-${i + 1}`);
      rawNodes.push({
        id,
        title: String(n.title || c.title || id),
        objective: String(c.objective || n.objective || n.text || '').trim(),
        mode: c.mode || n.mode || (c.scope?.access === 'read-only' ? 'READ' : 'ACT'),
        scope: c.scope || n.scope || input.scope || null,
        touchedFiles: Array.isArray(c.touchedFiles) ? c.touchedFiles : (Array.isArray(n.touchedFiles) ? n.touchedFiles : []),
        checks: Array.isArray(c.checks) ? c.checks : (Array.isArray(n.checks) ? n.checks : []),
        tags: Array.isArray(c.tags) ? c.tags : (Array.isArray(n.tags) ? n.tags : []),
        dependsOn: Array.isArray(n.dependsOn) ? [...n.dependsOn] : [],
        routeHint: n.route || c.routing?.target || null,
        original: n,
      });
    }
  } else if (Array.isArray(input?.subtasks) && input.subtasks.length > 0) {
    mode = 'composed';
    for (let i = 0; i < input.subtasks.length; i += 1) {
      const st = input.subtasks[i] || {};
      const id = String(st.id || `task-${i + 1}`);
      rawNodes.push({
        id,
        title: String(st.title || id),
        objective: String(st.objective || st.text || st.prompt || '').trim(),
        mode: st.mode || (st.scope?.access === 'read-only' ? 'READ' : 'ACT'),
        scope: st.scope || input.scope || null,
        touchedFiles: Array.isArray(st.touchedFiles) ? st.touchedFiles : [],
        checks: Array.isArray(st.checks) ? st.checks : [],
        tags: Array.isArray(st.tags) ? st.tags : [],
        dependsOn: Array.isArray(st.dependsOn) ? [...st.dependsOn] : [],
        routeHint: st.route || st.routing?.target || null,
        original: st,
      });
    }
  } else if (Array.isArray(input?.compose) && Array.isArray(input?.catalog) && input.catalog.length > 0) {
    mode = 'composed';
    const byCatalogId = new Map(input.catalog.filter((b) => b && b.id).map((b) => [b.id, b]));
    let idx = 0;
    for (const ref of input.compose) {
      const bundle = byCatalogId.get(ref?.use);
      if (!bundle || bundle.role !== 'task') continue;
      idx += 1;
      const id = String(bundle.id || `task-${idx}`);
      const checks = Array.isArray(bundle.semantics?.completion?.checks) ? bundle.semantics.completion.checks : [];
      const readOnly = bundle.permissions?.access === 'read-only'
        || (Array.isArray(bundle.labels) && bundle.labels.some((l) => /readonly|read-only|verify|localize|inspect|digest|triage/i.test(String(l))));
      rawNodes.push({
        id,
        title: String(bundle.title || id),
        objective: String(bundle.text || '').trim(),
        mode: readOnly ? 'READ' : (input.scope?.access === 'read-only' ? 'READ' : 'ACT'),
        scope: input.scope || null,
        touchedFiles: Array.isArray(bundle.touchedFiles) ? bundle.touchedFiles : [],
        checks,
        tags: Array.isArray(bundle.labels) ? bundle.labels : [],
        dependsOn: Array.isArray(bundle.dependsOn) ? [...bundle.dependsOn] : [],
        routeHint: bundle.routing?.target || null,
        original: bundle,
      });
    }
  }

  // Case: Coarse single contract -> decompose into fine-grained TECI pre/post sub-tasks + frontier core
  if (rawNodes.length === 0) {
    mode = 'decomposed';
    const objective = String(input?.objective || input?.text || input?.title || '').trim();
    const scope = input?.scope || null;
    const checks = Array.isArray(input?.checks) ? input.checks : [];
    const touchedFiles = Array.isArray(input?.touchedFiles) ? input.touchedFiles : [];
    const tags = Array.isArray(input?.tags) ? input.tags : [];
    const bulletSteps = extractBulletedSteps(objective);
    const highStakesMarkers = detectHighStakes(objective, tags, false);

    if (bulletSteps.length >= 2) {
      // Decompose explicit bulleted/numbered steps into individual sub-tasks!
      for (let i = 0; i < bulletSteps.length; i += 1) {
        const stepText = bulletSteps[i];
        const prev = i > 0 ? [`step-${i}`] : [];
        // Independent read/inspect/localize/digest steps can fan out in parallel (no artificial dependency on each other)
        const preClass = classifyFleetNodeForTeci({ objective: stepText, mode: 'READ', scope }, { ...classifyOpts, preset: 'saver', teciApiEnabled: true, teciNodes: Math.max(1, effectiveTeciNodes) });
        const stepDeps = (i === 0 || (preClass.eligible && preClass.kind !== 'verify-output' && preClass.kind !== 'digest-diff'))
          ? []
          : prev;
        rawNodes.push({
          id: `step-${i + 1}`,
          title: stepText.slice(0, 72),
          objective: stepText,
          mode: preClass.eligible ? 'READ' : 'ACT',
          scope: preClass.eligible ? { ...(scope || {}), access: 'read-only' } : scope,
          touchedFiles: preClass.eligible ? [] : touchedFiles,
          checks: i === bulletSteps.length - 1 ? checks : [],
          tags,
          dependsOn: stepDeps,
          routeHint: null,
        });
      }
    } else if (quotaSaverActive && highStakesMarkers.length === 0 && objective) {
      // Automatically carve read-only pre-work (localize + per-file AST inspection + diff/log digest)
      // and post-work verification around the core frontier step so TECI handles the heavy read/verify share!
      const directCls = classifyFn({ title: input?.title || 'task', objective, mode: input?.mode || 'ACT', scope, touchedFiles, checks, tags }, classifyOpts);
      const previewMentioned = [...new Set([...extractMentionedFiles(objective), ...touchedFiles.filter((f) => typeof f === 'string' && isSafeNonSecretFilePath(f))])];
      const hasCompoundWork = previewMentioned.length >= 2
        || (previewMentioned.length >= 1 && /\b(diff|patch|traceback|failing\s+tests?|unit\s+tests?|docs?|documentation)\b/i.test(objective));
      if (directCls?.eligible && !hasCompoundWork) {
        rawNodes.push({
          id: 'task-1',
          title: String(input?.title || objective.slice(0, 72)),
          objective,
          mode: 'READ',
          scope: { ...(scope || {}), access: 'read-only' },
          touchedFiles: [],
          checks,
          tags,
          dependsOn: [],
          routeHint: null,
        });
      } else {
        const preIds = [];
        const hasFolder = Boolean(scope?.folder || opts.workspaceDir);
        const mentioned = [...new Set([...extractMentionedFiles(objective), ...touchedFiles.filter((f) => typeof f === 'string' && !/(?:secret|credential|password|token|\.env$)/i.test(f))])];

        if (hasFolder) {
          rawNodes.push({
            id: 'teci-localize',
            title: 'Localize relevant workspace context',
            objective: `Localize relevant files and symbols for: ${objective}`,
            mode: 'READ',
            scope: { ...(scope || {}), access: 'read-only' },
            touchedFiles: [],
            checks: [],
            tags: ['read-only', 'localize'],
            dependsOn: [],
            routeHint: 'teci',
            teciKindHint: 'localize',
          });
          preIds.push('teci-localize');
        }

        const mentionedCode = mentioned.filter((f) => CODE_FILE_RE.test(f));
        const mentionedConfigs = mentioned.filter((f) => !CODE_FILE_RE.test(f) && CONFIG_FILE_RE.test(f));
        const shardCap = Math.max(1, Math.min(effectiveTeciNodes, 16));

        // Fan out per-file AST/syntax inspection in parallel (bounded by global n in wave scheduler!)
        for (let i = 0; i < Math.min(mentionedCode.length, shardCap); i += 1) {
          const filePath = mentionedCode[i];
          const id = `teci-inspect-${i + 1}`;
          rawNodes.push({
            id,
            title: `Inspect symbols & syntax: ${filePath}`,
            objective: `Inspect exports, functions, classes, and syntax in ${filePath}`,
            mode: 'READ',
            scope: { ...(scope || {}), access: 'read-only' },
            touchedFiles: [],
            targetFile: filePath,
            checks: [],
            tags: ['read-only', 'inspect-code'],
            dependsOn: [],
            routeHint: 'teci',
            teciKindHint: 'inspect-code',
          });
          preIds.push(id);
        }

        // Fan out parallel config/manifest linting for mentioned non-secret config files
        for (let i = 0; i < Math.min(mentionedConfigs.length, shardCap); i += 1) {
          const cfgPath = mentionedConfigs[i];
          const id = `teci-lint-config-${i + 1}`;
          rawNodes.push({
            id,
            title: `Lint config & schema: ${cfgPath}`,
            objective: `Lint config and validate schema for ${cfgPath}`,
            mode: 'READ',
            scope: { ...(scope || {}), access: 'read-only' },
            touchedFiles: [],
            targetFile: cfgPath,
            checks: [],
            tags: ['read-only', 'lint-config'],
            dependsOn: [],
            routeHint: 'teci',
            teciKindHint: 'lint-config',
          });
          preIds.push(id);
        }

        if (/\b(traceback|stack\s*trace|failing\s+tests?|test\s+failure|not ok \d+|FAILED )\b/i.test(objective)) {
          rawNodes.push({
            id: 'teci-digest-log',
            title: 'Digest test failure log / traceback',
            objective: `Digest test log and extract failing tests and root cause:\n${objective}`,
            mode: 'READ',
            scope: { ...(scope || {}), access: 'read-only' },
            touchedFiles: [],
            checks: [],
            tags: ['read-only', 'digest-test-log'],
            dependsOn: [],
            routeHint: 'teci',
            teciKindHint: 'digest-test-log',
          });
          preIds.push('teci-digest-log');
        }
        if (hasFolder && /\b(diff|patch|review|regression|changed)\b/i.test(objective)) {
          rawNodes.push({
            id: 'teci-digest-diff',
            title: 'Digest current git diff',
            objective: 'Summarize the current git diff and changed hunks in this workspace.',
            mode: 'READ',
            scope: { ...(scope || {}), access: 'read-only' },
            touchedFiles: [],
            checks: [],
            tags: ['read-only', 'digest-diff'],
            dependsOn: [],
            routeHint: 'teci',
            teciKindHint: 'digest-diff',
          });
          preIds.push('teci-digest-diff');
        }

        if (tesiWorkflow && /\b(unit\s+tests?|test\s+cases?|test\s+coverage|add\s+tests?|write\s+tests?)\b/i.test(objective)) {
          rawNodes.push({
            id: 'teci-draft-tests',
            title: 'Draft bounded unit test cases & assertions',
            objective: `Draft unit test cases and edge-case checklist for: ${objective.slice(0, 320)}`,
            mode: 'READ',
            scope: { ...(scope || {}), access: 'read-only' },
            touchedFiles: [],
            checks: [],
            tags: ['read-only', 'draft-tests'],
            dependsOn: [],
            routeHint: 'teci',
            teciKindHint: 'draft-tests',
          });
          preIds.push('teci-draft-tests');
        }
        if (tesiWorkflow && /\b(docs?|documentation|readme|jsdoc|changelog|docstrings?)\b/i.test(objective)) {
          rawNodes.push({
            id: 'teci-draft-docs',
            title: 'Draft bounded documentation & JSDoc updates',
            objective: `Draft documentation and JSDoc summary for: ${objective.slice(0, 320)}`,
            mode: 'READ',
            scope: { ...(scope || {}), access: 'read-only' },
            touchedFiles: [],
            checks: [],
            tags: ['read-only', 'draft-docs'],
            dependsOn: [],
            routeHint: 'teci',
            teciKindHint: 'draft-docs',
          });
          preIds.push('teci-draft-docs');
        }

        rawNodes.push({
          id: 'frontier-core',
          title: String(input?.title || 'Execute core synthesis & edits'),
          objective,
          mode: 'ACT',
          scope,
          touchedFiles,
          checks,
          tags,
          dependsOn: preIds,
          routeHint: 'frontier',
        });

        rawNodes.push({
          id: 'teci-verify-final',
          title: 'Verify final output & diff checks',
          objective: `Verify output quality, syntax, and checks for: ${objective.slice(0, 240)}`,
          mode: 'READ',
          scope: { ...(scope || {}), access: 'read-only' },
          touchedFiles: [],
          checks: [],
          tags: ['read-only', 'verify-output'],
          dependsOn: ['frontier-core'],
          routeHint: 'teci',
          teciKindHint: 'verify-output',
        });
      }
    } else {
      rawNodes.push({
        id: 'task-1',
        title: String(input?.title || objective.slice(0, 72) || 'Contract task'),
        objective,
        mode: input?.mode || (scope?.access === 'read-only' ? 'READ' : 'ACT'),
        scope,
        touchedFiles,
        checks,
        tags,
        dependsOn: [],
        routeHint: null,
      });
    }
  }

  const planModelPolicy = String(opts.modelPolicy || input?.modelPolicy || '').trim().toLowerCase() || null;
  const localOnlyPlan = planModelPolicy === 'local';
  const classifiedNodes = rawNodes.map((node) => {
    const nodeId = localOnlyPlan && node.id === 'frontier-core' ? 'local-core' : node.id;
    const nodeDeps = localOnlyPlan
      ? (node.dependsOn || []).map((d) => (d === 'frontier-core' ? 'local-core' : d))
      : node.dependsOn;
    const cls = classifyFn({
      id: nodeId,
      title: node.title,
      objective: node.objective,
      mode: node.mode,
      scope: node.scope,
      touchedFiles: node.touchedFiles,
      checks: node.checks,
      tags: node.tags,
      route: localOnlyPlan ? 'local' : node.routeHint,
      ...(planModelPolicy ? { modelPolicy: planModelPolicy } : {}),
    }, { ...classifyOpts, ...(planModelPolicy ? { modelPolicy: planModelPolicy } : {}) });
    if (localOnlyPlan) {
      return {
        id: nodeId,
        title: node.title,
        objective: node.objective,
        mode: node.mode,
        scope: node.scope,
        touchedFiles: node.touchedFiles,
        ...(node.targetFile ? { targetFile: node.targetFile } : {}),
        checks: node.checks,
        tags: node.tags,
        dependsOn: nodeDeps,
        route: 'local',
        teciKind: null,
        taskClass: 'local-only',
        requiresLocalPackaging: false,
        failClosed: false,
        failClosedReason: null,
        reason: 'model_policy_local',
        score: 0,
        fallbackToFrontier: false,
      };
    }
    const eligible = Boolean(cls?.eligible && teciApiEnabled && effectiveTeciNodes > 0 && !cls?.failClosed);
    return {
      id: nodeId,
      title: node.title,
      objective: node.objective,
      mode: node.mode,
      scope: node.scope,
      touchedFiles: node.touchedFiles,
      ...(node.targetFile ? { targetFile: node.targetFile } : {}),
      checks: node.checks,
      tags: node.tags,
      dependsOn: nodeDeps,
      route: eligible ? 'teci' : 'frontier',
      teciKind: eligible ? (node.teciKindHint || cls.kind || cls.offloadKind || 'read-verify') : null,
      taskClass: cls?.taskClass || (eligible ? 'verify-draft' : 'frontier-general'),
      requiresLocalPackaging: Boolean(eligible && cls?.requiresLocalPackaging),
      failClosed: Boolean(cls?.failClosed),
      failClosedReason: cls?.failClosedReason || null,
      reason: cls?.reason || (eligible ? 'teci_eligible' : 'default_frontier'),
      score: typeof cls?.score === 'number' ? cls.score : (eligible ? 0.85 : 0.2),
      fallbackToFrontier: true,
    };
  });

  const waves = buildWaves(classifiedNodes, localOnlyPlan ? 0 : effectiveTeciNodes);
  const teciCount = classifiedNodes.filter((n) => n.route === 'teci').length;
  const localCount = classifiedNodes.filter((n) => n.route === 'local').length;
  const frontierCount = classifiedNodes.length - teciCount - localCount;
  const teciSharePct = classifiedNodes.length > 0 ? Math.round((teciCount / classifiedNodes.length) * 100) : 0;

  return {
    schema: 'teharness.fleet.quota_saver_split.v1',
    mode,
    preset,
    ...(planModelPolicy ? { modelPolicy: planModelPolicy } : {}),
    tesiWorkflow,
    teciApiEnabled: localOnlyPlan ? false : teciApiEnabled,
    effectiveTeciNodes: localOnlyPlan ? 0 : effectiveTeciNodes,
    quotaSaverActive: localOnlyPlan ? false : quotaSaverActive,
    nodes: classifiedNodes,
    waves,
    summary: {
      totalNodes: classifiedNodes.length,
      teciNodesCount: teciCount,
      frontierNodesCount: frontierCount,
      ...(localOnlyPlan ? { localNodesCount: localCount } : {}),
      teciSharePct,
      maxConcurrentTeciNodes: effectiveTeciNodes,
    },
  };
}

module.exports = Object.freeze({
  TECI_SUBTASK_KINDS,
  hasStrictSecretRisk,
  classifyFleetNodeForTeci,
  planQuotaSaverContractSplit,
});

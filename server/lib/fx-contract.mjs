/**
 * fx-contract.mjs — Open TEAA / f(x) Checked-Contract Client Helper.
 *
 * Implements the public open-core contract layer:
 *   - Preflight check validation & duplicate check cleanup
 *   - Fail-closed high-stakes marker guard (routes sensitive or >3-file ops strictly to user frontier CLIs)
 *   - Standardized TEAA / f(x) receipt builder
 *
 * Public references: TEAA (Zenodo 23757776) and f(x) (Zenodo 23757785).
 */

export const FX_CONTRACT_SCHEMA = 'teaa.fx.contract.v1';
export const FX_RECEIPT_SCHEMA = 'teaa.fx.receipt.v1';

export const HIGH_STAKES_RULES = [
  { marker: 'deploy', pattern: /\b(deploy|deployment|release|publish)\b/i },
  { marker: 'production', pattern: /\b(production|prod-db|live-cluster)\b/i },
  { marker: 'billing', pattern: /\b(billing|stripe|invoice|payment|charge)\b/i },
  { marker: 'secrets', pattern: /\b(secret|secrets|api[_ -]?key|private[_ -]?key|kms|token)\b/i },
  { marker: 'auth', pattern: /\b(oauth|password|credential|auth|sso|rbac|iam)\b/i },
  { marker: 'destructive', pattern: /\b(delete|drop\s+table|rm\s+-rf|wipe|truncate|force-push)\b/i },
  { marker: 'patent', pattern: /\b(patent|filing)\b/i },
];

const READ_STRICT_SECRETS_RE = /(?:^|[^A-Za-z0-9])(secret|secrets|api[_ -]?key|private[_ -]?key|kms)(?:[^A-Za-z0-9]|$)/i;
const READ_STRICT_AUTH_RE = /(?:^|[^A-Za-z0-9])(oauth|password|passwd|credential|credentials|sso|rbac|iam)(?:[^A-Za-z0-9]|$)/i;
const RAW_SECRET_VALUE_RE = /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKI[A][0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|whsec_[A-Za-z0-9]{10,}|-----BEGIN [A-Z ]*[P]RIVATE KEY-----)/;
const JWK_OCT_KTY_RE = /"kty"\s*:\s*"oct"/i;
const JWK_PUBLIC_MARKER_RE = /"(?:kty|crv|n|x)"\s*:/i;
const JWK_PRIVATE_PARAM_RE = /"(?:d|p|q|dp|dq|qi|k)"\s*:\s*"[A-Za-z0-9_-]{4,}"|"oth"\s*:\s*\[/i;
const LIVE_AUTH_HEADER_RE = /(?:\b(?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token)\s+\S{8,}|\bX-(?:Api-Key|Auth-Token)\s*:\s*\S{4,}|\b(?:Set-)?Cookie\s*:\s*[^\r\n]*(?:session|auth|token|jwt|sid|csrf)[^;=\r\n]*=[^;\s]+)/i;
const SIGNED_JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{24,}\b/;

function hasPrivateJwkMaterial(haystack) {
  return JWK_OCT_KTY_RE.test(haystack) || (JWK_PUBLIC_MARKER_RE.test(haystack) && JWK_PRIVATE_PARAM_RE.test(haystack));
}
const STRICT_BILLING_RE = /(?:^|[^A-Za-z0-9])(billing|stripe|invoice|payment|charge)(?:[^A-Za-z0-9]|$)/i;
const STRICT_PATENT_RE = /(?:^|[^A-Za-z0-9])(patent|filing)(?:[^A-Za-z0-9]|$)/i;
const STRICT_SIGNIN_FLOW_RE = /(?:^|\s)\/(?:sign-in|reset-password)\b|(?:^|[^A-Za-z0-9])(?:vault_capture|vault_ensure_auth|tevault-card)(?:[^A-Za-z0-9]|$)|\[TEHarness sign-in:/i;

export const FX_OFFLOAD_PROFILES = Object.freeze({
  off: Object.freeze({
    preset: 'off',
    minEligibilityScore: 1.01,
    enablePreLocalize: false,
    enablePreDigest: false,
    enablePreInspect: false,
    enableRouteEffort: false,
    enablePostVerify: false,
    enableLocalReadWorkerOffload: false,
    enableFleetSubtaskSplit: false,
    maxWorkspaceFiles: 0,
    maxWorkspaceBytes: 0,
    minInlineDigestChars: 999_999,
    preAssistTimeoutMs: 0,
  }),
  saver: Object.freeze({
    preset: 'saver',
    minEligibilityScore: 0.45,
    enablePreLocalize: true,
    enablePreDigest: true,
    enablePreInspect: true,
    enableRouteEffort: true,
    enablePostVerify: true,
    enableLocalReadWorkerOffload: true,
    enableFleetSubtaskSplit: true,
    maxWorkspaceFiles: 96,
    maxWorkspaceBytes: 320_000,
    minInlineDigestChars: 100,
    preAssistTimeoutMs: 2500,
  }),
  auto: Object.freeze({
    preset: 'auto',
    minEligibilityScore: 0.65,
    enablePreLocalize: true,
    enablePreDigest: true,
    enablePreInspect: false,
    enableRouteEffort: false,
    enablePostVerify: false,
    enableLocalReadWorkerOffload: true,
    enableFleetSubtaskSplit: false,
    maxWorkspaceFiles: 56,
    maxWorkspaceBytes: 180_000,
    minInlineDigestChars: 200,
    preAssistTimeoutMs: 1800,
  }),
  frontier: Object.freeze({
    preset: 'frontier',
    minEligibilityScore: 1.01,
    enablePreLocalize: false,
    enablePreDigest: false,
    enablePreInspect: false,
    enableRouteEffort: false,
    enablePostVerify: false,
    enableLocalReadWorkerOffload: false,
    enableFleetSubtaskSplit: false,
    maxWorkspaceFiles: 0,
    maxWorkspaceBytes: 0,
    minInlineDigestChars: 999_999,
    preAssistTimeoutMs: 0,
  }),
});

export function getFxOffloadProfile(preset = 'auto') {
  const key = String(preset || 'auto').trim().toLowerCase();
  if (key === 'off' || key === 'disabled' || key === 'none') return FX_OFFLOAD_PROFILES.off;
  if (key === 'quota-saver' || key === 'saver') return FX_OFFLOAD_PROFILES.saver;
  if (key === 'frontier' || key === 'max-frontier') return FX_OFFLOAD_PROFILES.frontier;
  return FX_OFFLOAD_PROFILES.auto;
}

/**
 * Fail-closed guard specifically for strictly read-only, secret-scrubbed pre-turn assist,
 * post-turn verification, and read-only TECI MCP tools. Blocks genuine secrets, credentials,
 * OAuth/SSO/passwords, raw API/private keys, billing/payments, patents, and interactive sign-in
 * flows while NOT false-closing on benign engineering words like "release", "deploy", "token",
 * "auth", or "delete" inside Work prompts or code diffs.
 */
export function detectStrictSecretOrAuthRisk({ text = '', tags = [] } = {}) {
  const haystack = `${String(text || '')} ${Array.isArray(tags) ? tags.join(' ') : ''}`;
  const markers = [];
  if (READ_STRICT_SECRETS_RE.test(haystack) || RAW_SECRET_VALUE_RE.test(haystack) || hasPrivateJwkMaterial(haystack)) markers.push('secrets');
  if (READ_STRICT_AUTH_RE.test(haystack) || STRICT_SIGNIN_FLOW_RE.test(haystack) || LIVE_AUTH_HEADER_RE.test(haystack) || SIGNED_JWT_RE.test(haystack)) markers.push('auth');
  if (STRICT_BILLING_RE.test(haystack)) markers.push('billing');
  if (STRICT_PATENT_RE.test(haystack)) markers.push('patent');
  const failClosed = markers.length > 0;
  return {
    failClosed,
    markers,
    reason: failClosed ? `STRICT_RISK(${markers.join(',')})` : null,
  };
}

export function detectHighStakesMarkers({ text = '', touchedFiles = [], tags = [], readOnlySelfContained = false } = {}) {
  const haystack = `${String(text || '')} ${Array.isArray(tags) ? tags.join(' ') : ''}`;
  const markers = [];

  for (const rule of HIGH_STAKES_RULES) {
    if (rule.marker === 'secrets') {
      const secretHit = (readOnlySelfContained ? READ_STRICT_SECRETS_RE.test(haystack) : rule.pattern.test(haystack))
        || RAW_SECRET_VALUE_RE.test(haystack)
        || hasPrivateJwkMaterial(haystack);
      if (secretHit) markers.push(rule.marker);
      continue;
    }
    if (rule.marker === 'auth') {
      const authHit = (readOnlySelfContained ? READ_STRICT_AUTH_RE.test(haystack) : rule.pattern.test(haystack))
        || STRICT_SIGNIN_FLOW_RE.test(haystack)
        || LIVE_AUTH_HEADER_RE.test(haystack)
        || SIGNED_JWT_RE.test(haystack);
      if (authHit) markers.push(rule.marker);
      continue;
    }
    if (readOnlySelfContained && rule.marker === 'deploy') continue;
    if (rule.pattern.test(haystack)) {
      markers.push(rule.marker);
    }
  }

  const files = Array.isArray(touchedFiles) ? touchedFiles.filter(Boolean) : [];
  if (files.length > 3) {
    markers.push('multi-file');
  }

  const failClosed = markers.length > 0;
  return {
    failClosed,
    markers,
    reason: failClosed ? `HIGH_STAKES(${markers.join(',')})` : null,
  };
}

export function preflightContract(contract = {}) {
  const title = String(contract.title || contract.objective || '').trim();
  const objective = String(contract.objective || contract.title || '').trim();
  const mode = contract.mode === 'READ' ? 'READ' : 'ACT';
  const touchedFiles = Array.isArray(contract.touchedFiles)
    ? [...new Set(contract.touchedFiles.map((f) => String(f || '').trim()).filter(Boolean))]
    : [];
  const tags = Array.isArray(contract.tags)
    ? [...new Set(contract.tags.map((t) => String(t || '').trim()).filter(Boolean))]
    : [];

  const rawChecks = Array.isArray(contract.checks) ? contract.checks : [];
  const seen = new Set();
  const dedupedChecks = [];
  for (const item of rawChecks) {
    const name = typeof item === 'string'
      ? item.trim()
      : (item && typeof item.name === 'string' ? item.name.trim() : '');
    if (!name) continue;
    const key = name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      dedupedChecks.push(name);
    }
  }

  if (dedupedChecks.length === 0 && contract.autoFillChecks !== false) {
    dedupedChecks.push('preflight-0-open');
    dedupedChecks.push(mode === 'READ' ? 'read-only-guard' : 'scope-verified');
  }

  const openPoints = [];
  if (!objective) {
    openPoints.push({ code: 'missing_objective', message: 'Contract objective is empty.' });
  }
  if (mode === 'ACT' && dedupedChecks.length === 0) {
    openPoints.push({ code: 'missing_checks', message: 'ACT contract requires at least one verification check.' });
  }

  const readOnlySelfContained = Boolean(
    mode === 'READ'
    && touchedFiles.length === 0
    && (Boolean(isStructuredTeciEnvelope(objective)) || isSelfContainedSaverTask(objective))
  );
  const highStakes = detectHighStakesMarkers({
    text: `${title} ${objective}`,
    touchedFiles,
    tags,
    readOnlySelfContained,
  });

  const compactPayload = {
    schema: FX_CONTRACT_SCHEMA,
    mode,
    title: title.slice(0, 120),
    checks: dedupedChecks,
    touchedFilesCount: touchedFiles.length,
    failClosed: highStakes.failClosed,
  };

  return {
    schema: FX_CONTRACT_SCHEMA,
    ok: openPoints.length === 0,
    mode,
    title: compactPayload.title,
    openPoints,
    checks: dedupedChecks,
    duplicateChecksRemoved: Math.max(0, rawChecks.length - dedupedChecks.length),
    touchedFiles,
    highStakes,
    failClosed: highStakes.failClosed,
    compactBytes: Buffer.byteLength(JSON.stringify(compactPayload), 'utf8'),
  };
}

// The hosted API sees only the text it is sent. A request that depends on this machine (its files,
// its commands, its repository) or on what was said earlier in the lead's conversation has to run on
// the lead's own CLI. Sent to the hosted API it comes back as a guess, and a guess must never be
// counted as work done. When in doubt the answer is "local": that only costs subscription quota.
const LOCAL_CONTEXT_RULES = [
  { need: 'a file', pattern: /(?:^|[\s"'`(])(?:~|\.{1,2})?\/[\w.-]+|\b[\w-]+\.(?:m?[jt]sx?|json|md|py|rs|go|java|rb|c|h|cc|cpp|cs|css|scss|html?|ya?ml|toml|sh|sql|txt|lock|env|ini|cfg|conf|log|csv|xml|svg|png|jpe?g|pdf)\b/i },
  { need: 'the workspace', pattern: /\b(?:folder|directory|repo|repository|project|workspace|codebase|code\s?base|branch(?:es)?|worktree|files?|diff|commits?|pull request|stack trace|logs?|tests?|suite|build|server|script|config)\b/i },
  { need: 'an action here', pattern: /\b(?:read|open|edit|modify|change|update|fix|patch|refactor|implement|write|create|add|remove|rename|move|run|execute|install|lint|push|pull|merge|rebase|checkout|grep|search|find|list|deploy|debug|inspect|scan|audit)\b/i },
  { need: 'a local tool', pattern: /\b(?:git|npm|pnpm|yarn|npx|node|python|pip|pytest|cargo|make|docker|kubectl|bash|zsh|shell|terminal|cli)\b/i },
  { need: 'the conversation', pattern: /\b(?:it|its|that|those|these|them|this|above|previous|earlier|before|again|continue|same|instead|the other|the rest|you|your|yours|we|our|us|i|me|my|mine|just|already|so far|else|another|more|further|still|yet)\b|^\s*(?:and|but|so|or|also|ok|okay|now|then|yes|no)\b/i },
];

export function detectLocalContextNeeds(promptText) {
  const text = String(promptText || '');
  const needs = LOCAL_CONTEXT_RULES.filter((rule) => rule.pattern.test(text)).map((rule) => rule.need);
  if (!needs.includes('the conversation') && text.trim().split(/\s+/).filter(Boolean).length < 3) needs.push('the conversation');
  return { needsLocal: needs.length > 0, needs };
}

function classifyCheckableTaskClass(promptText, mode) {
  const low = String(promptText || '').toLowerCase();
  if (/\b(test|verify|check|lint|assert|spec)\b/i.test(low)) return 'verify-draft';
  if (/\b(json|schema|receipt|yaml|toml|parse|format)\b/i.test(low)) return 'receipt-draft';
  if (/\b(triage|log|logs|error|stack|trace|status)\b/i.test(low)) return 'triage';
  if (/\b(summarize|summary|diff|digest|explain|review)\b/i.test(low) || mode === 'READ') return 'summarize';
  if (/\b(math|calc|formula|equation|compute)\b/i.test(low)) return 'math-micro';
  return 'code-micro';
}

export const STRUCTURED_TECI_ENVELOPE_SCHEMAS = Object.freeze({
  'teci.localize_context.v1': 'summarize',
  'tesi.localize_context.v1': 'summarize',
  'teci.rerank_candidates.v1': 'verify-draft',
  'tesi.rerank_candidates.v1': 'verify-draft',
  'teci.verify_output.v1': 'verify-draft',
  'tesi.verify_output.v1': 'verify-draft',
  'teci.repair_output.v1': 'receipt-draft',
  'tesi.repair_output.v1': 'receipt-draft',
  'teci.route_effort.v1': 'triage',
  'tesi.route_effort.v1': 'triage',
});

export function isStructuredTeciEnvelope(promptText) {
  const s = String(promptText || '').trim();
  if (!s.startsWith('{') || !s.endsWith('}') || !s.includes('"schema"')) return null;
  try {
    const obj = JSON.parse(s);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const schema = String(obj.schema || '').trim();
    return Object.hasOwn(STRUCTURED_TECI_ENVELOPE_SCHEMAS, schema) ? schema : null;
  } catch {
    return null;
  }
}

const SAVER_POLITE_STRIP = /^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)(?=(?:add|sum|subtract|multiply|calculate|compute|convert|parse|validate|verify|check|lint|audit|review|minify|compact|pretty[- ]?print|format|render|transform|sort|deduplicate|dedupe|extract|query|select|fix|repair|clean|normalize|auto[- ]?repair|base64|base32|base58|hex|url|sha1|sha256|sha-256|sha512|sha-512|md5|crc32|count|summarize|digest|triage|diagnose|evaluate|negotiate|expand|apply|resolve|scan|list|compare|explain|decode|encode|describe|test|diff|is\s+|does\s+|which\s+|filter\s+|how\s+many|what\s+day|what\s+(?:is|does|time)|subnet|chmod|unix\s+permissions?|css\s+specificity|postgres\s+autovacuum)\b)/i;
const SAVER_FORBIDDEN_HEADER_ANAPHORA = /\b(?:earlier|previous|above|again|continue|same|the other|the rest|just told|so far|another example)\b/i;
const SAVER_FORBIDDEN_LOCAL_VERBS = /\b(?:read|open|edit|modify|patch|refactor|write|create|run|execute|install|push|pull|merge|rebase|checkout|grep|search|find|commit)\b/i;

function extractInstructionHeader(text) {
  const low = text.toLowerCase();
  const cutIdxs = [
    text.indexOf('\n'),
    text.indexOf('```'),
    text.indexOf('{'),
    text.indexOf('['),
    text.indexOf('--- a/'),
    text.indexOf('Traceback (most recent call last):'),
    low.indexOf('https://'),
    low.indexOf('http://'),
  ].filter((idx) => idx >= 0);
  return cutIdxs.length ? text.slice(0, Math.min(...cutIdxs)) : text;
}

// "Check this JSON against this schema" and "diff these two JSON objects" each hold two bodies of any
// length. One pattern with two open-ended parts takes time proportional to the square of the prompt
// (minutes at 2 MB) and blocks every lead while it runs. Find the fixed parts in a single pass
// instead; the prompts accepted are the same.
const JSON_SCHEMA_HEAD = /^(?:validate|check|verify)\s+(?:this\s+)?json\s*:?\s*[\{\[]/i;
const JSON_SCHEMA_JOIN = /\sagainst\s+(?:this\s+)?(?:json\s+)?schema\s*:?\s*\{/gi;
const JSON_DIFF_HEAD = /^(?:diff|compare)\s+(?:these\s+two\s+|the\s+following\s+)?json(?:\s+objects?)?\s*:?\s*\{/i;
const JSON_DIFF_JOIN = /\}\s*(?:vs\.?|and|with|against)\s*\{/gi;

function hasTwoJsonBodies(text, head, join) {
  const start = head.exec(text);
  if (!start || !text.endsWith('}')) return false;
  join.lastIndex = start[0].length + 1; // the first body has at least one character
  for (let found = join.exec(text); found; found = join.exec(text)) {
    // The second body needs at least one character before the closing brace.
    if (found.index + found[0].length <= text.length - 2) return true;
  }
  return false;
}

/**
 * Returns true ONLY when the entire task input is self-contained inside the prompt
 * (V3.11.0 deterministic dev/math/protocol/DevOps micro-ops, inline JSON/CSV/TSV/KV/YAML/TOML/
 * Markdown transforms or repair, inline AST syntax/lint/symbol inspection, inline DevOps/config/
 * SQL-migration linting, or pasted unified-diff/traceback/panic/compiler-diag/test-log digestion).
 * Never matches prompts that depend on unread local files, local shell execution, or
 * earlier conversation turns.
 */
export function isSelfContainedSaverTask(promptText) {
  const raw = String(promptText || '').trim();
  if (!raw || raw.length > 2_000_000) return false;
  const text = raw.replace(SAVER_POLITE_STRIP, '').trim();
  const header = extractInstructionHeader(text);
  const headerForVerbCheck = header.replace(/\b(?:json\s+(?:merge\s+)?patch|conventional\s+commit(?:\s+message)?|read\s+(?:un)?committed|repeatable\s+read)\b/gi, '');
  if (SAVER_FORBIDDEN_HEADER_ANAPHORA.test(header) || SAVER_FORBIDDEN_LOCAL_VERBS.test(headerForVerbCheck)) {
    return false;
  }

  // 1. Exact arithmetic / dev / protocol / networking / unix / date / unit / codec / hash micro-ops
  if (
    /^(?:add|sum)\s+-?\d{1,18}\s+(?:and|\+)\s+-?\d{1,18}[.?!]?(?:\s*(?:return|output|answer)\s+(?:only|just)\s+(?:the\s+)?(?:number|result|answer|integer)[.!]?)?$/i.test(text)
    || /^subtract\s+-?\d{1,18}\s+from\s+-?\d{1,18}[.?!]?(?:\s*(?:return|output|answer)\s+(?:only|just)\s+(?:the\s+)?(?:number|result|answer|integer)[.!]?)?$/i.test(text)
    || /^multiply\s+-?\d{1,18}\s+(?:by|and|\*)\s+-?\d{1,18}[.?!]?(?:\s*(?:return|output|answer)\s+(?:only|just)\s+(?:the\s+)?(?:number|result|answer|integer)[.!]?)?$/i.test(text)
    || /^(?:what\s+is|compute|calculate)\s+[0-9\s+\-*/().^%]{3,120}\??$/i.test(text)
    || /^(?:is\s+)?\d{1,15}\s+(?:a\s+)?prime(?:\s+number)?\s*\??(?:\s*(?:answer|return|respond\s+with)\s+(?:only\s+)?(?:yes|no|true|false)\s+or\s+(?:yes|no|true|false)[.!?]?)?$/i.test(text)
    || /^is\s+[`'"]?[^\n`]{1,256}?[`'"]?\s+(?:a\s+)?valid\s+(?:ipv4|ipv6|ip(?:\s+address)?|uuid|json|semver|cron(?:\s+expression)?)\s*\??(?:\s*(?:answer|return|respond\s+with)\s+(?:only\s+)?(?:yes|no|true|false)\s+or\s+(?:yes|no|true|false)[.!?]?)?$/i.test(text)
    || /^compare\s+(?:semver|versions?)\s+[`'"]?v?[0-9A-Za-z.+-]{3,64}[`'"]?\s+(?:vs\.?|and|with|to)\s+[`'"]?v?[0-9A-Za-z.+-]{3,64}[`'"]?\s*[.?!]?$/i.test(text)
    || /^(?:does|is|check\s+(?:if|whether))\s+(?:semver\s+|version\s+)?[`'"]?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?[`'"]?\s+(?:satisfy|satisfies|match|matches)\s+(?:range\s+|constraint\s+)?[`'"]?[^\n`]{1,96}[`'"]?\s*\??$/i.test(text)
    || /^(?:which|filter)\s+(?:semver\s+)?versions?\s+(?:satisfy|match)\s+(?:range\s+|constraint\s+)?[`'"]?[^`'":\n]{1,96}[`'"]?\s*[:\-]\s*[^\n]{3,512}$/i.test(text)
    || /^is\s+[`'"]?[0-9A-Fa-f:.]{3,45}[`'"]?\s+(?:in|inside|within)\s+(?:cidr\s+|subnet\s+)?[`'"]?[0-9A-Fa-f:.]{3,45}\/\d{1,3}[`'"]?\s*\??(?:\s*(?:answer|return|respond\s+with)\s+(?:only\s+)?(?:yes|no|true|false)\s+or\s+(?:yes|no|true|false)[.!?]?)?$/i.test(text)
    || /^(?:subnet\s+info|cidr\s+info|analyze\s+cidr|describe\s+subnet)\s+(?:for\s+)?[`'"]?[0-9A-Fa-f:.]{3,45}\/\d{1,3}[`'"]?\s*[.?!]?$/i.test(text)
    || /^(?:explain|parse|validate)\s+(?:this\s+)?cron(?:\s+(?:expression|schedule))?\s*:?\s*[`'"]?[^\n`]{5,64}[`'"]?\s*[.?!]?$/i.test(text)
    || /^test\s+regex\s+[`'"]?[^\n`]{1,200}[`'"]?\s+(?:against|on)\s*:?\s*[^\n]{1,2048}$/i.test(text)
    || /^(?:how\s+many\s+days\s+between|days\s+between)\s+\d{4}-\d{2}-\d{2}\s+and\s+\d{4}-\d{2}-\d{2}\s*[.?!]?$/i.test(text)
    || /^what\s+day\s+of\s+(?:the\s+)?week\s+(?:is|was|will\s+be)\s+\d{4}-\d{2}-\d{2}\s*[.?!]?$/i.test(text)
    || /^(?:base64\s+encode|base64\s+decode|encode\s+base64|decode\s+base64|hex\s+encode|hex\s+decode|encode\s+hex|decode\s+hex|url\s+encode|url\s+decode|encode\s+url|decode\s+url|md5|sha1|sha-1|sha256|sha-256|sha512|sha-512|crc32)\s*(?:of|for|:)?\s*[`'"]?[^\n`]{1,2048}[`'"]?$/i.test(text)
    || /^(?:(?:explain|convert|decode|encode|parse)\s+)?(?:chmod|unix\s+permissions?)\s+(?:mode\s+)?(?:[0-7]{3,4}|[-dlcbps]?[r-][w-][xsStT-][r-][w-][xsStT-][r-][w-][xsStT-])(?:\s+(?:to|into)\s+(?:symbolic|octal))?\s*[.?!]?$/i.test(text)
    || /^(?:convert\s+)?(?:unix\s+)?(?:epoch|timestamp)\s+-?\d{9,13}(?:\s+(?:to|into)\s+(?:iso(?:[- ]?8601)?|utc|date(?:time)?))?\s*[.?!]?$/i.test(text)
    || /^(?:convert\s+)?(?:iso(?:[- ]?8601)?\s+)?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+(?:to|into)\s+(?:unix\s+)?(?:epoch|timestamp)\s*[.?!]?$/i.test(text)
    || /^(?:convert|what(?:'s|\s+is|\s+time\s+is))\s+(?:(?:rfc[- ]?(?:3339|5322)|iso[- ]?8601)\s+)?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}|\s+[A-Za-z][A-Za-z0-9_/+:-]{1,39})?(?:\s+(?:from|in)\s+[A-Za-z0-9_/+:-]{2,40})?\s+(?:to|into|in)\s+(?:rfc[- ]?(?:3339|5322)(?:\s+date)?|[A-Za-z0-9_/+:-]{2,40})\s*[.?!]?$/i.test(text)
    || /^(?:convert|format)\s+(?:rfc[- ]?(?:3339|5322)\s+)?[A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC|[+-]\d{4})\s+(?:to|into)\s+(?:rfc[- ]?3339|iso[- ]?8601|utc|unix|epoch)\s*[.?!]?$/i.test(text)
    || /^(?:convert\s+|how\s+many\s+)?\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB|PB|KiB|MiB|GiB|TiB|PiB|bits?|bps|Kbps|Mbps|Gbps|B\/s|KB\/s|MB\/s|GB\/s|KiB\/s|MiB\/s|GiB\/s)\s+(?:to|into|in)\s+(?:B|KB|MB|GB|TB|PB|KiB|MiB|GiB|TiB|PiB|bits?|bps|Kbps|Mbps|Gbps|B\/s|KB\/s|MB\/s|GB\/s|KiB\/s|MiB\/s|GiB\/s)\s*[.?!]?$/i.test(text)
    || /^(?:what\s+(?:does|is)\s+(?:http\s+)?(?:status\s+)?(?:code\s+)?|explain\s+(?:http\s+)?(?:status\s+)?(?:code\s+)?)[1-5]\d{2}(?:\s+mean)?\s*[.?!]?$/i.test(text)
    || /^(?:parse|extract|inspect)\s+(?:(?:the\s+)?(?:query\s+(?:params?|parameters?)\s+(?:from|of)\s+)?(?:this\s+)?)?url\s*:?\s*[`'"]?https?:\/\/[^\s`'"]{4,2048}[`'"]?\s*[.?!]?$/i.test(text)
    || /^(?:convert|parse|inspect)\s+(?:css\s+|hex\s+|rgb\s+|hsl\s+)?(?:color\s+)?[`'"]?(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}[^)]{0,24}\)|hsla?\([^)]{4,40}\))[`'"]?(?:\s+(?:to|into)\s+(?:hex|rgb|hsl|css))?\s*[.?!]?$/i.test(text)
    || /^(?:check|calculate|compute|get|measure)\s+(?:the\s+)?(?:wcag\s+)?contrast(?:\s+ratio)?\s+(?:between|for|of)\s+[`'"]?#[0-9a-fA-F]{3,8}[`'"]?\s+(?:and|on|vs\.?)\s+[`'"]?#[0-9a-fA-F]{3,8}[`'"]?\s*[.?!]?$/i.test(text)
    || /^(?:parse|convert|explain|decode)\s+(?:iso[- ]?8601\s+)?duration\s+[`'"]?[+-]?P(?:\d+(?:\.\d+)?Y)?(?:\d+(?:\.\d+)?M)?(?:\d+(?:\.\d+)?W)?(?:\d+(?:\.\d+)?D)?(?:T(?:\d+(?:\.\d+)?H)?(?:\d+(?:\.\d+)?M)?(?:\d+(?:\.\d+)?S)?)?[`'"]?\s*[.?!]?$/i.test(text)
    || /^(?:convert|format|encode)\s+\d+(?:\.\d+)?\s*(?:seconds?|secs?|s|minutes?|mins?|hours?|hrs?|days?)\s+(?:to|into)\s+(?:an?\s+)?iso[- ]?8601\s+duration\s*[.?!]?$/i.test(text)
    // Wave 12-23 deterministic zero-GPU dev/protocol/ops micro-ops (V3.24+):
    || /^(?:parse|validate|inspect|decode|check)\s+(?:this\s+|the\s+)?(?:w3c\s+|otel\s+|opentelemetry\s+)?traceparent(?:\s+header)?\s*:?\s*[`'"]?[0-9a-fA-F]{2}-[0-9a-fA-F]{32}-[0-9a-fA-F]{16}-[0-9a-fA-F]{2}[`'"]?\s*[.?!]?$/i.test(text)
    || /^(?:audit|check|validate|parse|analyze|evaluate)\s+(?:this\s+|these\s+)?cgroup\s*v?2(?:\s+(?:limits?|config(?:uration)?|settings?))?\s*:?\s*[\s\S]*\S[\s\S]*$/i.test(text)
    || /^(?:compute|calculate|get|generate|validate)\s+(?:the\s+)?(?:rfc\s*7638\s+)?jwk\s+thumbprint(?:\s+(?:for|of))?\s*:?\s*[\s\S]*\{[\s\S]+\}\s*$/i.test(text)
    || /^(?:lint|validate|check|audit|parse|verify)\s+(?:this\s+|the\s+following\s+)?(?:http\s+)?(?:permissions[- ]policy|content[- ]security[- ]policy|csp|cache[- ]control|vary|etag|retry[- ]after|content[- ]disposition|forwarded|link)(?:\s+header)?\s*:?\s*[^\n]{3,2048}$/i.test(text)
    || /^(?:evaluate|check|negotiate|parse)\s+(?:http\s+)?(?:cors\s+preflight|accept[- ]encoding|accept[- ]language|accept|etag\s+conditional|http\s+range|range\s+header|rate\s+limit)\b[\s\S]{4,2048}$/i.test(text)
    || /^(?:calculate|compute|estimate|postgres\s+autovacuum)\s*(?:postgres(?:ql)?\s+)?(?:autovacuum(?:\s+(?:scale|threshold|calc(?:ulator)?))?)?\b[\s\S]*(?:reltuples|live_tuples|dead_tuples|scale_factor|autovacuum)[\s\S]{4,1024}$/i.test(text)
    || /^(?:evaluate|analyze|check|explain)\s+(?:sql\s+)?isolation(?:\s+level)?(?:\s+anomal(?:y|ies))?\b[\s\S]{4,512}$/i.test(text)
    || /^(?:check|evaluate|test|parse|lint)\s+(?:this\s+|the\s+following\s+)?(?:robots\.txt|robots\s+meta(?:\s+tag)?|x-robots-tag)(?:\s+header)?\b[\s\S]{4,4096}$/i.test(text)
    || /^(?:decode|inspect|parse|audit|check)\s+(?:unverified\s+)?jwt(?:\s+(?:header|claims|payload))?\s*:?\s*(?:[`'"]?[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*[`'"]?|\{[\s\S]+\})\s*[.?!]?$/i.test(text)
    || /^(?:parse|validate|check|evaluate|lint)\s+(?:this\s+)?(?:spdx\s+license(?:\s+expression)?|conventional\s+commit(?:\s+message)?|aws\s+arn|docker\s+image(?:\s+ref(?:erence)?)?|git\s+(?:branch|tag|ref)(?:\s+name)?|systemd\s+calendar(?:\s+spec)?)\s*:?\s*[^\n]{3,512}$/i.test(text)
    || /^(?:(?:calculate|compute)\s+)?css\s+specificity(?:\s+(?:for|of))?\s*:?\s*[^\n]{1,512}$/i.test(text)
    || /^(?:expand|evaluate|parse)\s+(?:this\s+)?(?:rfc\s*5545\s+)?(?:rrule|uri\s+template)\b[\s\S]{4,1024}$/i.test(text)
    || /^(?:evaluate|resolve|apply)\s+(?:json\s+pointer|rfc\s*6901|json\s+patch|rfc\s*6902|json\s+merge\s+patch|rfc\s*7396)\b[\s\S]*[\{\[][\s\S]+$/i.test(text)
    || /^(?:base32|base58)\s+(?:encode|decode)\s*:?\s*[`'"]?[^\n`]{1,2048}[`'"]?$/i.test(text)
    || /^(?:compute|calculate|generate)\s+(?:sri|subresource\s+integrity)(?:\s+hash)?\b[\s\S]{4,2048}$/i.test(text)
    || /^(?:compress|expand|audit|validate)\s+(?:this\s+)?ipv6(?:\s+address)?\s*:?\s*[`'"]?[0-9A-Fa-f:]{2,45}[`'"]?\s*[.?!]?$/i.test(text)
    || /^(?:lint|check|validate|parse|sort)\s+(?:this\s+)?(?:dns\s+(?:spf|dmarc|caa|srv|mx|ptr)|prometheus\s+(?:metric|histogram)|promql)\b[\s\S]{4,4096}$/i.test(text)
    || /^(?:test|check)\s+glob(?:\s+pattern)?\s+[`'"]?[^\n`]{1,256}[`'"]?\s+(?:against|on)\s*:?\s*[^\n]{1,1024}$/i.test(text)
    || /^(?:scan|check|detect)\s+(?:for\s+)?(?:unicode\s+confusables?|trojan\s+source|bidi)\b[\s\S]{4,4096}$/i.test(text)
  ) {
    return true;
  }

  // 2. Inline structured data transforms, schema/diff validation, DevOps/config linting, and malformed payload auto-repair
  if (
    /^convert\s+(?:this\s+|the\s+following\s+)?(?:comma-separated\s+)?(?:list|numbers?|integers?|values?|items|strings)\s+(?:to|into)\s+(?:a|an)\s+json\s+array(?:\s+of\s+(?:integers?|strings?))?\s*:\s*[^\n]+$/i.test(text)
    || /^(?:convert|parse)\s+(?:this\s+|the\s+following\s+)?(?:csv|tsv)\s+(?:to|into)\s+(?:a\s+)?json(?:\s+array(?:\s+of\s+objects)?)?\s*:?\s*\n[\s\S]+\n[\s\S]+$/i.test(text)
    || /^(?:convert|parse)\s+(?:these\s+|this\s+|the\s+following\s+)?(?:key[=:\s-]value\s+(?:pairs|lines)|env\s+vars?)\s+(?:to|into)\s+(?:a\s+)?json(?:\s+object)?\s*:?\s*\n[\s\S]+$/i.test(text)
    || /^(?:validate|minify|compact|pretty[- ]?print|format|sort\s+keys(?:\s+of)?)\s+(?:this\s+|the\s+following\s+)?json\s*:?\s*[\s\S]*[\{\[][\s\S]+$/i.test(text)
    || /^extract\s+(?:the\s+)?(?:key|field|path)\s+[`'"]?[A-Za-z0-9_.\[\]-]{1,96}[`'"]?\s+from\s+(?:this\s+|the\s+following\s+)?json\s*:?\s*[\s\S]*[\{\[][\s\S]+$/i.test(text)
    || /^(?:extract|query|get|select)\s+(?:jsonpath\s+)?[`'"]?\$[^\s`'"]{1,160}[`'"]?\s+(?:from|on|in)\s+(?:this\s+|the\s+following\s+)?json\s*:?\s*[\s\S]*[\{\[][\s\S]+$/i.test(text)
    || hasTwoJsonBodies(text, JSON_SCHEMA_HEAD, JSON_SCHEMA_JOIN)
    || hasTwoJsonBodies(text, JSON_DIFF_HEAD, JSON_DIFF_JOIN)
    || /^(?:convert|parse|validate|check|verify)\s+(?:this\s+|the\s+following\s+)?(?:ya?ml|toml)(?:\s+(?:to|into)\s+json)?\s*:?\s*\n\S[\s\S]*$/i.test(text)
    || /^convert\s+(?:this\s+|the\s+following\s+)?json\s+(?:to|into)\s+ya?ml\s*:?\s*[\s\S]*[\{\[][\s\S]+$/i.test(text)
    || /^(?:convert|parse|transform)\s+(?:this\s+|the\s+following\s+)?(?:markdown|md|gfm)\s+table\s+(?:to|into)\s+(?:json|csv)\s*:?\s*\n\|[\s\S]+\|[\s\S]+$/i.test(text)
    || /^(?:convert|format|render|transform)\s+(?:this\s+|the\s+following\s+)?json\s+(?:to|into)\s+(?:a\s+)?(?:markdown|md|gfm)\s+table\s*:?\s*[\s\S]*\[[\s\S]+$/i.test(text)
    || /^count\s+(?:the\s+)?(?:words|lines|characters|chars|unique\s+lines)\s+in\s+(?:this\s+|the\s+following\s+)?(?:text|string|list|lines?)\s*:\s*\S[\s\S]*$/i.test(text)
    || /^(?:sort|deduplicate|dedupe|sort\s+and\s+(?:deduplicate|dedupe|unique))\s+(?:these\s+|this\s+|the\s+following\s+)?(?:lines|list|items)\s*:\s*\n\S[\s\S]*$/i.test(text)
    || /^(?:fix|repair|clean(?:\s+up)?|normalize|auto[- ]?repair)\s+(?:this\s+|the\s+following\s+)?(?:malformed\s+|broken\s+|invalid\s+)?(?:json|tool\s+call|sqlite|sql|unified\s+diff|diff|yaml|toml|ini|dockerfile|shell|bash|posix\s+shell|cron(?:tab)?|regex)(?:\s+(?:snippet|config|query|script|pattern|schedule|payload|output|object))?\s*(?::\s*\S|\n\s*\S)[\s\S]+$/i.test(text)
    || /^(?:lint|validate|check|audit|verify|review)\s+(?:this\s+|the\s+following\s+)?(?:dockerfile|docker[- ]?compose(?:\.ya?ml)?|compose\.ya?ml|github\s+actions?(?:\s+(?:workflow|ya?ml|ci))?|gha\s+(?:workflow|ya?ml|ci)|systemd(?:\s+(?:service|timer|socket))?(?:\s+unit)?(?:\s+file)?|sql\s+(?:migration|ddl|schema\s+(?:change|migration))|nginx(?:\.conf|\s+(?:config(?:uration)?|conf|file))?|openapi(?:\s+(?:3(?:\.\d)?|2\.0))?(?:\s+(?:spec|schema|ya?ml|json))?|swagger(?:\s+(?:spec|schema))?|terraform(?:\s+(?:config(?:uration)?|hcl|file))?|hcl(?:\s+(?:config|file))?|graphql(?:\s+(?:query(?:\s+complexity)?|schema|complexity))?|rfc\s*(?:9457|7807)(?:\s+problem\s+details)?(?:\s+json)?|application\/problem\+json|codeowners)\s*:?\s*(?:\n|```|\{)\S?[\s\S]+$/i.test(text)
    || /^(?:validate|parse|lint|check|verify|convert)\s+(?:this\s+|the\s+following\s+)?(?:ndjson|jsonl)(?:\s+(?:snippet|lines?|data|to\s+json(?:\s+array)?))?\s*:?\s*\n\S[\s\S]*$/i.test(text)
    || /^(?:validate|verify|check|lint)\s+(?:this\s+|the\s+following\s+)?(?:sqlite|sql)(?:\s+query)?\s*:?\s*(?:\n|```)\s*(?:SELECT|WITH|EXPLAIN|CREATE|INSERT|UPDATE)\b[\s\S]+$/i.test(text)
    || /^(?:validate|verify|check)\s+(?:this\s+|the\s+following\s+)?unified\s+diff\s*:?\s*\n[\s\S]*@@[\s\S]+$/i.test(text)
  ) {
    return true;
  }

  // 3. Inline code syntax / AST lint / symbol inspection (full code snippet supplied inline!)
  if (
    /^(?:check|validate|verify|lint)\s+(?:the\s+)?(?:(?:python|javascript|typescript|js|ts|mjs|cjs)\s+)?syntax(?:\s+of)?(?:\s+this\s+(?:python|javascript|typescript|js|ts|mjs|cjs)?\s*(?:code|snippet|script|module))?\s*:?\s*(?:\n|```)[\s\S]*\S[\s\S]*$/i.test(text)
    || /^(?:lint|audit|check)\s+(?:this\s+|the\s+following\s+)?python(?:\s+(?:code|snippet|script|module))?\s*:?\s*(?:\n|```)[\s\S]*\S[\s\S]*$/i.test(text)
    || /^(?:list|extract|summarize|inspect)\s+(?:the\s+)?(?:exports?|functions?|classes|imports?|symbols?|structure)(?:\s*(?:,|and|\/)\s*(?:exports?|functions?|classes|imports?|symbols?))*\s+(?:in|from|of)\s+(?:this\s+|the\s+following\s+)?(?:python|javascript|typescript|js|ts|mjs|cjs)(?:\s+(?:code|snippet|module|script))?\s*:?\s*(?:\n|```)[\s\S]*\S[\s\S]*$/i.test(text)
  ) {
    return true;
  }

  // 4. Grounded inline unified-diff / traceback / panic / test-log / compiler-diag / git-status digestion (artifact literally embedded!)
  if (/\b(?:summarize|summary|digest|triage|parse|analyze|inspect|extract\s+(?:failing|errors?|changed\s+files?|root\s+cause|diagnostics?)|what\s+(?:changed|failed)|which\s+tests?\s+failed)\b/i.test(header)) {
    const hasDiff = raw.includes('@@') && ((raw.includes('--- a/') && raw.includes('+++ b/')) || /^--- \S+\n\+\+\+ \S+/m.test(raw));
    const hasTb = raw.includes('Traceback (most recent call last):')
      || /thread\s+'[^']+'\s+panicked\s+at\s+/i.test(raw)
      || /^panic:\s+\S/m.test(raw)
      || (raw.includes('\n') && /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception):/m.test(raw));
    const hasTap = /^(?:not ok \d+|ok \d+|FAILED |ERROR |PASS |FAIL |✔ |✖ |● |# tests \d+|# pass \d+|# fail \d+|test result:\s+(?:ok|FAILED)\b|Tests:\s+\d+)/m.test(raw);
    const hasGstat = (/git status|changed files/i.test(header)) && /^[ MADRCU?]{2} \S+/m.test(raw);
    const hasCompilerDiag = /\(\d+,\d+\):\s*(?:error|warning)\s+TS\d{4}:/m.test(raw)
      || /\bTS[1-9]\d{3}\s*:\s*\S+/m.test(raw)
      || /^[^\s:]+\.pyi?:\d+:\d+:\s*(?:[EFW]\d{3,4}\b|error:|warning:)/m.test(raw)
      || /^error\[E\d{4}\]:/m.test(raw);
    if (hasDiff || hasTb || hasTap || hasGstat || hasCompilerDiag) return true;
  }
  if (/^(?:explain|diagnose|triage|check)\s+(?:this\s+)?(?:typescript|ts)\s+(?:error|diagnostic|warning)?\s*TS[1-9]\d{3}\s*:\s*\S[\s\S]{4,1024}$/i.test(text)) {
    return true;
  }

  return false;
}

const LOCAL_READ_MUTATION_OR_EXEC_RE = /\b(?:edit|modify|change|update|fix|patch|refactor|implement|write|create|add|remove|delete|rename|move|run|execute|install|push|pull|merge|rebase|checkout|commit|deploy|release|publish|billing|stripe|secret|secrets|password|oauth|drop\s+table|rm\s+-rf|wipe|truncate|force-push)\b/i;

/**
 * Pure (zero-fs) predicate matching read-only local workspace tasks that can be safely
 * packaged via `prepareLocalReadWorkerOffload` / `buildDirectSaverWorkspaceOffload` and
 * offloaded to TECI API with 0 frontier tokens (git diff summary, single-file AST
 * syntax/lint/symbol inspection, local DevOps/config lint, or pure repo localization).
 */
export function isSafeLocalReadOffloadPrompt(promptText) {
  const raw = String(promptText || '').trim();
  if (!raw || raw.length < 8 || raw.length > 4000) return false;
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(raw)) return false;
  if (LOCAL_READ_MUTATION_OR_EXEC_RE.test(raw)) return false;
  if (detectStrictSecretOrAuthRisk({ text: raw }).failClosed) return false;

  if (/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:summarize|summary\s+of|digest|show\s+me|what\s+changed\s+in|describe)\s+(?:the\s+|my\s+|our\s+|current\s+|local\s+)?(?:git\s+)?(?:diff|changes|uncommitted\s+changes|staged\s+changes)[.?!]*$/i.test(raw)) {
    return true;
  }
  if (/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:check|validate|verify|lint)\s+(?:the\s+)?(?:(?:python|javascript|typescript|js|ts|mjs|cjs)\s+)?syntax\s+(?:of|in|for)\s+[`'"]?[\w./-]+\.(?:py|m?js|cjs|tsx?)[`'"]?[.?!]*$/i.test(raw)) {
    return true;
  }
  if (/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:lint|audit|validate|check|verify)\s+(?:the\s+|this\s+)?(?:file\s+)?[`'"]?(?:[\w./-]+\.(?:py|ya?ml|toml|json|ndjson|jsonl|graphql|gql|sql|service|timer|socket)|(?:[\w./-]+\/)?(?:Dockerfile|Containerfile|docker-compose\.ya?ml|compose\.ya?ml))[`'"]?[.?!]*$/i.test(raw)) {
    return true;
  }
  if (
    /^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:list|extract|show|summarize|inspect|what\s+are|what\s+does)\s+(?:the\s+)?(?:exports?|functions?|classes|imports?|symbols?|structure)(?:\s*(?:,|and|\/)\s*(?:exports?|functions?|classes|imports?|symbols?))*\s+(?:in|from|of)\s+[`'"]?[\w./-]+\.(?:py|m?js|cjs|tsx?)[`'"]?[.?!]*$/i.test(raw)
    || /^(?:what\s+does)\s+[`'"]?[\w./-]+\.(?:py|m?js|cjs|tsx?)[`'"]?\s+export\??$/i.test(raw)
  ) {
    return true;
  }
  if (/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:where\s+(?:is|are)|which\s+files?\s+(?:handle|implement|contain|define|manage)|locate|find\s+where)\s+.{4,240}$/i.test(raw)) {
    return true;
  }
  return false;
}

// Only remove wording that introduces an independent request. Check the entire remaining
// text for file, tool and conversation references before sending anything off-machine.
function saverPlacementText(prompt) {
  const text = String(prompt).trim()
    .replace(/^(?:(?:can|could|would) you (?:please )?|please )(?=(?:explain|define|compare|convert|summarize|translate|classify|rewrite|add|calculate|compute)\b)/i, '')
    .replace(/^(summarize|translate|classify|rewrite) (?:this|the following) (text|sentence|paragraph)(?=(?: into [\w -]+)?:\s*\S)/i, '$1 the supplied $2');
  const addition = /^add (-?\d+) and (-?\d+)[.?!]?(?:\s*return (?:only|just) the number[.!]?)?$/i.exec(text);
  if (addition) return 'What is ' + addition[1] + ' + ' + addition[2] + '?';
  return text;
}

function integerArrayInput(prompt) {
  const match = /^convert (?:this |the following )?list to (?:a|an) JSON array(?: of integers)?:\s*(-?\d+(?:\s*,\s*-?\d+)*)[.]?(?:\s*output JSON only[.]?)?$/i.exec(prompt);
  if (!match) return null;
  const values = match[1].split(',').map(Number);
  return values.every(Number.isSafeInteger) ? values : null;
}

export function checkHostedAnswer(prompt, answer) {
  const output = typeof answer === 'string' ? answer.trim() : '';
  if (!output || /^(?:None of the (?:available|provided) tools\b|I need the result for that\.|Could you share a quick bit more detail\b)/i.test(output)) return { reason: 'no_answer' };
  const text = saverPlacementText(prompt);
  const math = /^what is (-?\d{1,64}) ([+*-]) (-?\d{1,64})\?$/i.exec(text);
  if (math) {
    const a = BigInt(math[1]), b = BigInt(math[3]);
    const expected = math[2] === '+' ? a + b : math[2] === '-' ? a - b : a * b;
    const equation = /^(-?\d+) ([+*-]) (-?\d+) (?:is|=) (-?\d+)\.?$/i.exec(output);
    const result = equation && equation.slice(1, 4).every((part, i) => part === math[i + 1])
      ? equation[4] : output;
    if (result !== String(expected)) return { reason: 'wrong_numeric_answer' };
    return { output: result };
  }
  const values = integerArrayInput(text);
  if (values) {
    try {
      if (JSON.stringify(JSON.parse(output)) === JSON.stringify(values)) return { output };
    } catch { /* malformed JSON also requires fallback */ }
    return { reason: 'wrong_json_array' };
  }
  const options = /\b(?:answer|return|respond with) (?:only )?([a-z]+) or ([a-z]+)[.!?]?$/i.exec(text);
  if (options && !options.slice(1).some(word => word.toLowerCase() === output.replace(/[.!]$/, '').toLowerCase())) {
    return { reason: 'expected_one_of_requested_options' };
  }
  if (/^(?:Sure, I can help with that\.|I cannot (?:access|read|inspect) (?:local |your )?files)/i.test(output)) {
    return { reason: 'no_answer' };
  }
  const envSchema = isStructuredTeciEnvelope(prompt);
  if (envSchema) {
    try {
      const parsed = JSON.parse(output);
      if (parsed && typeof parsed === 'object' && parsed.ok === true && parsed.schema === envSchema) {
        return { output };
      }
    } catch { /* reject malformed envelope reply */ }
    return { reason: 'invalid_structured_envelope_output' };
  }
  const lowP = text.replace(SAVER_POLITE_STRIP, '').trim().toLowerCase();
  const expectsJson = (
    /\b(?:output\s+json\s+only|return\s+only\s+(?:valid\s+)?json|json\s+only)\b/i.test(lowP)
    || /^(?:convert|parse)\s+(?:this\s+|the\s+following\s+|these\s+)?(?:csv|tsv|key[=:\s-]value|env\s+vars?|ya?ml|toml)\s+(?:to|into)\s+(?:a\s+)?json\b/i.test(lowP)
    || /^(?:convert|parse|transform)\s+(?:this\s+|the\s+following\s+)?(?:markdown|md|gfm)\s+table\s+(?:to|into)\s+json\b/i.test(lowP)
    || /^(?:diff|compare)\s+(?:these\s+two\s+|the\s+following\s+)?json\b/i.test(lowP)
    || /^(?:validate|check|verify)\s+(?:this\s+)?json\s*:?[\s\S]+against\s+(?:this\s+)?(?:json\s+)?schema\b/i.test(lowP)
    || /^(?:subnet\s+info|cidr\s+info|analyze\s+cidr|describe\s+subnet)\b/i.test(lowP)
    || /^test\s+regex\b/i.test(lowP)
    || /^(?:list|extract|summarize|inspect)\s+(?:the\s+)?(?:exports?|functions?|classes|imports?|symbols?|structure)\s+(?:in|from|of)\s+(?:this\s+|the\s+following\s+)?(?:python|javascript|typescript|js|ts|mjs|cjs)\b/i.test(lowP)
    || /^(?:check|validate|verify|lint)\s+(?:the\s+)?(?:javascript|typescript|js|ts|mjs|cjs)\s+syntax\b/i.test(lowP)
    || /^(?:lint|audit|check)\s+(?:this\s+|the\s+following\s+)?python(?:\s+(?:code|snippet|script|module))?\s*:?\s*(?:\n|```)/i.test(lowP)
    || /^(?:lint|validate|check|audit|verify|review)\s+(?:this\s+|the\s+following\s+)?(?:dockerfile|docker[- ]?compose(?:\.ya?ml)?|compose\.ya?ml|github\s+actions?|gha\s+|systemd|sql\s+(?:migration|ddl|schema\s+(?:change|migration)))/i.test(lowP)
    || /^(?:does|is|check\s+(?:if|whether))\s+(?:semver\s+|version\s+)?[`'"]?v?\d+\.\d+\.\d+/i.test(lowP)
    || /^(?:extract|query|get|select)\s+(?:jsonpath\s+)?[`'"]?\$/i.test(lowP)
    || /^(?:parse|extract|inspect)\s+(?:(?:the\s+)?(?:query\s+(?:params?|parameters?)\s+(?:from|of)\s+)?(?:this\s+)?)?url\b/i.test(lowP)
    || /^(?:what\s+(?:does|is)\s+(?:http\s+)?(?:status\s+)?(?:code\s+)?|explain\s+(?:http\s+)?(?:status\s+)?(?:code\s+)?)[1-5]\d{2}\b/i.test(lowP)
    || /^(?:(?:explain|convert|decode|encode|parse)\s+)?(?:chmod|unix\s+permissions?)\b/i.test(lowP)
    || /^(?:minify|compact|pretty[- ]?print|format|sort\s+keys(?:\s+of)?)\s+(?:this\s+|the\s+following\s+)?json\b/i.test(lowP)
    || /^(?:fix|repair|clean(?:\s+up)?|normalize|auto[- ]?repair)\s+(?:this\s+|the\s+following\s+)?(?:malformed\s+|broken\s+|invalid\s+)?json\b/i.test(lowP)
    // Wave 12-23 deterministic JSON-returning zero-GPU ops (fail closed to frontier if non-JSON prose returned):
    || /^(?:parse|validate|inspect|decode|check)\s+(?:this\s+|the\s+)?(?:w3c\s+|otel\s+|opentelemetry\s+)?traceparent\b/i.test(lowP)
    || /^(?:validate|parse|lint|check|verify|convert)\s+(?:this\s+|the\s+following\s+)?(?:ndjson|jsonl)\b/i.test(lowP)
    || /^(?:audit|check|validate|parse|analyze|evaluate)\s+(?:this\s+|these\s+)?cgroup\s*v?2\b/i.test(lowP)
    || /^(?:compute|calculate|get|generate|validate)\s+(?:the\s+)?(?:rfc\s*7638\s+)?jwk\s+thumbprint\b/i.test(lowP)
    || /^(?:lint|validate|check|audit|verify|review)\s+(?:this\s+|the\s+following\s+)?(?:rfc\s*(?:9457|7807)|application\/problem\+json|graphql|codeowners)\b/i.test(lowP)
    || /^(?:lint|validate|check|audit|parse|verify)\s+(?:this\s+|the\s+following\s+)?(?:http\s+)?(?:permissions[- ]policy|content[- ]security[- ]policy|csp|cache[- ]control|vary|etag|retry[- ]after|content[- ]disposition|forwarded|link)\b/i.test(lowP)
    || /^(?:evaluate|check|negotiate|parse)\s+(?:http\s+)?(?:cors\s+preflight|accept[- ]encoding|accept[- ]language|accept|etag\s+conditional|http\s+range|range\s+header|rate\s+limit)\b/i.test(lowP)
    || /^(?:calculate|compute|estimate|postgres\s+autovacuum)\s*(?:postgres(?:ql)?\s+)?(?:autovacuum)\b/i.test(lowP)
    || /^(?:evaluate|analyze|check|explain)\s+(?:sql\s+)?isolation(?:\s+level)?\b/i.test(lowP)
    || /^(?:check|evaluate|test|parse|lint)\s+(?:this\s+|the\s+following\s+)?(?:robots\.txt|robots\s+meta|x-robots-tag)\b/i.test(lowP)
    || /^(?:decode|inspect|parse|audit|check)\s+(?:unverified\s+)?jwt\b/i.test(lowP)
    || /^(?:convert|what(?:'s|\s+is|\s+time\s+is))\s+(?:(?:rfc[- ]?(?:3339|5322)|iso[- ]?8601)\s+)?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/i.test(lowP)
    || /^(?:parse|validate|check|evaluate|lint)\s+(?:this\s+)?(?:spdx\s+license|conventional\s+commit|aws\s+arn|docker\s+image|git\s+(?:branch|tag|ref)|systemd\s+calendar)\b/i.test(lowP)
    || /^(?:(?:calculate|compute)\s+)?css\s+specificity\b/i.test(lowP)
    || /^(?:expand|evaluate|parse)\s+(?:this\s+)?(?:rfc\s*5545\s+)?(?:rrule|uri\s+template)\b/i.test(lowP)
    || /^(?:evaluate|resolve|apply)\s+(?:json\s+pointer|rfc\s*6901|json\s+patch|rfc\s*6902|json\s+merge\s+patch|rfc\s*7396)\b/i.test(lowP)
    || /^(?:compute|calculate|generate)\s+(?:sri|subresource\s+integrity)\b/i.test(lowP)
    || /^(?:compress|expand|audit|validate)\s+(?:this\s+)?ipv6\b/i.test(lowP)
    || /^(?:lint|check|validate|parse|sort)\s+(?:this\s+)?(?:dns\s+(?:spf|dmarc|caa|srv|mx|ptr)|prometheus\s+(?:metric|histogram)|promql)\b/i.test(lowP)
    || /^(?:test|check)\s+glob(?:\s+pattern)?\b/i.test(lowP)
    || /^(?:scan|check|detect)\s+(?:for\s+)?(?:unicode\s+confusables?|trojan\s+source|bidi)\b/i.test(lowP)
  );
  if (expectsJson) {
    try {
      JSON.parse(output);
    } catch {
      return { reason: 'invalid_expected_json' };
    }
  }
  return { output };
}

// The turn runs on the lead's selected vendor CLI; TECI is a hosted API and was not used for it.
// Never call this "local" or "offline": TECI has no local or offline mode in TEHarness.
function directCliRouteLabel(localOnlyPolicy, teciApiEnabled) {
  return localOnlyPolicy && teciApiEnabled ? 'Direct CLI (TECI off in Settings)' : 'Direct CLI';
}

export function classifyTaskPlacement(promptText, opts = {}) {
  const mode = opts.mode === 'READ' ? 'READ' : 'ACT';
  const policyMode = String(opts.policyMode || 'local-only').trim().toLowerCase();
  const teciApiEnabled = Boolean(opts.teciApiEnabled === true);

  const preflight = preflightContract({
    title: promptText,
    objective: promptText,
    mode,
    touchedFiles: opts.touchedFiles || [],
    checks: opts.checks || [],
    autoFillChecks: true,
  });

  const taskClass = classifyCheckableTaskClass(promptText, mode);
  const normPreset = getFxOffloadProfile(opts.preset).preset;
  const txBypassed = (normPreset === 'off' || normPreset === 'frontier') && opts.explicitTeciApi !== true;
  const localOnlyPolicy = policyMode === 'local-only' || policyMode === 'frontier-only' || policyMode === 'teci-local';
  const zeroTeciNodes = opts.teciNodes !== undefined && opts.teciNodes !== null && Number(opts.teciNodes) <= 0;
  if (txBypassed) {
    return {
      offloaded: false,
      eligibleForOffload: false,
      failClosed: false,
      failClosedReason: null,
      txBypassed: true,
      taskClass,
      routeLabel: normPreset === 'off' ? 'Direct CLI (t(x) off)' : 'Direct CLI (Max Frontier)',
      nodes: 1,
      savedTokensK: 0,
      savedUsd: 0,
      preflight,
    };
  }
  const envelopeSchema = preflight.touchedFiles.length === 0 ? isStructuredTeciEnvelope(promptText) : null;

  // Read-only structured V3.11 TECI envelopes (localize_context, verify_output, repair_output,
  // rerank_candidates, route_effort) operate on secret-scrubbed source/diff payloads and execute
  // zero tools/mutations — never false-positive fail-close because source code mentions words like token/auth/release!
  if (envelopeSchema) {
    if (!teciApiEnabled || localOnlyPolicy || zeroTeciNodes) {
      return {
        offloaded: false,
        eligibleForOffload: false,
        failClosed: false,
        failClosedReason: null,
        taskClass: STRUCTURED_TECI_ENVELOPE_SCHEMAS[envelopeSchema] || taskClass,
        routeLabel: directCliRouteLabel(localOnlyPolicy, teciApiEnabled),
        nodes: 1,
        savedTokensK: 0,
        savedUsd: 0,
        preflight,
      };
    }
    return {
      offloaded: false,
      eligibleForOffload: true,
      intendedRoute: 'teci-api',
      failClosed: false,
      failClosedReason: null,
      taskClass: STRUCTURED_TECI_ENVELOPE_SCHEMAS[envelopeSchema] || taskClass,
      routeLabel: 'Opt-In TECI API ($0 Free Preview)',
      nodes: 1,
      savedTokensK: 0,
      savedUsd: 0,
      preflight,
    };
  }

  if (preflight.failClosed) {
    const isMultiFile = preflight.highStakes.markers.includes('multi-file') && preflight.highStakes.markers.length === 1;
    return {
      offloaded: false,
      eligibleForOffload: false,
      failClosed: true,
      failClosedReason: preflight.highStakes.reason,
      taskClass: isMultiFile ? 'multi-file' : 'high-stakes',
      routeLabel: `Local CLI (Fail-Closed: ${preflight.highStakes.markers.join(', ')})`,
      nodes: 1,
      savedTokensK: 0,
      savedUsd: 0,
      preflight,
    };
  }

  if (!teciApiEnabled || localOnlyPolicy || zeroTeciNodes) {
    return {
      offloaded: false,
      eligibleForOffload: false,
      failClosed: false,
      failClosedReason: null,
      taskClass,
      routeLabel: directCliRouteLabel(localOnlyPolicy, teciApiEnabled),
      nodes: 1,
      savedTokensK: 0,
      savedUsd: 0,
      preflight,
    };
  }

  // Never offload hub-injected worker follow-up notifications or operator hub notices — they belong
  // strictly to the parent lead's ongoing frontier conversation.
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(String(promptText || ''))) {
    return {
      offloaded: false,
      eligibleForOffload: false,
      failClosed: false,
      failClosedReason: null,
      taskClass,
      localContext: ['the conversation'],
      routeLabel: 'Lead CLI (needs the conversation)',
      nodes: 1,
      savedTokensK: 0,
      savedUsd: 0,
      preflight,
    };
  }

  const saverSelfContained = Boolean(
    (opts.preset === 'saver' || opts.preset === 'auto' || opts.explicitTeciApi === true)
    && preflight.touchedFiles.length === 0
    && isSelfContainedSaverTask(promptText)
  );
  if (saverSelfContained) {
    const placementTextQuick = saverPlacementText(promptText);
    return {
      offloaded: false,
      eligibleForOffload: true,
      intendedRoute: 'teci-api',
      ...(placementTextQuick !== promptText && /^What is -?\d+ \+ -?\d+\?$/.test(placementTextQuick) ? { hostedPrompt: placementTextQuick } : {}),
      failClosed: false,
      failClosedReason: null,
      taskClass,
      routeLabel: 'Opt-In TECI API ($0 Free Preview)',
      nodes: 1,
      savedTokensK: 0,
      savedUsd: 0,
      preflight,
    };
  }

  const placementText = opts.preset === 'saver' ? saverPlacementText(promptText) : promptText;
  const inlineArray = opts.preset === 'saver' && integerArrayInput(placementText);
  const localContext = detectLocalContextNeeds(inlineArray ? 'Convert integers to JSON' : placementText);
  if (preflight.touchedFiles.length) {
    localContext.needsLocal = true;
    localContext.needs.push('a file');
  }
  if (localContext.needsLocal) {
    return {
      offloaded: false,
      eligibleForOffload: false,
      failClosed: false,
      failClosedReason: null,
      taskClass,
      localContext: localContext.needs,
      routeLabel: `Lead CLI (needs ${localContext.needs.slice(0, 2).join(' and ')})`,
      nodes: 1,
      savedTokensK: 0,
      savedUsd: 0,
      preflight,
    };
  }

  return {
    offloaded: false,
    eligibleForOffload: true,
    intendedRoute: 'teci-api',
    ...(placementText !== promptText && /^What is -?\d+ \+ -?\d+\?$/.test(placementText) ? { hostedPrompt: placementText } : {}),
    failClosed: false,
    failClosedReason: null,
    taskClass,
    routeLabel: 'Opt-In TECI API ($0 Free Preview)',
    nodes: 1,
    savedTokensK: 0,
    savedUsd: 0,
    preflight,
  };
}

const FLEET_READ_ROLES = new Set([
  'localize', 'digest', 'inspect', 'lint', 'verify', 'repair', 'eval', 'rerank', 'triage', 'summarize', 'check', 'audit',
]);
const FLEET_FRONTIER_ROLES = new Set([
  'edit', 'implement', 'write', 'refactor', 'architect', 'deploy', 'release', 'auth', 'billing', 'migrate',
]);

/**
 * Shared f(x) sub-task eligibility & scoring contract for Fleet contract splitting and
 * delegated worker dispatch (`@fleet-n` & `worker-runner.mjs`).
 *
 * Strictly fail-closed:
 *  - Returns `eligible: false` whenever TECI API is OFF, `teciNodes === 0`, preset is `'frontier'`,
 *    or policyMode disables hosted TECI.
 *  - Returns `failClosed: true` on secrets, auth/credentials, billing, destructive, or >3-file ops.
 *  - Never routes ACT file mutations or shell execution to TECI.
 *  - Marks safe local READ workspace tasks (`git diff`, single-file AST/lint, repo localization)
 *    with `requiresLocalPackaging: true` so the caller packages safe scrubbed context via
 *    `prepareLocalReadWorkerOffload()` before calling TECI API.
 */
export function classifySubtaskForTeci(subtask = {}, opts = {}) {
  const promptText = String(subtask?.objective || subtask?.prompt || subtask?.title || '').trim();
  const mode = subtask?.mode === 'READ' ? 'READ' : 'ACT';
  const role = String(subtask?.role || '').trim().toLowerCase();
  const touchedFiles = Array.isArray(subtask?.touchedFiles)
    ? [...new Set(subtask.touchedFiles.map((f) => String(f || '').trim()).filter(Boolean))]
    : [];
  const tags = Array.isArray(subtask?.tags) ? subtask.tags : [];
  const profile = getFxOffloadProfile(opts.preset || 'auto');
  const policyMode = String(opts.policyMode || 'auto').trim().toLowerCase();
  const teciApiEnabled = Boolean(opts.teciApiEnabled === true);
  const teciNodes = opts.teciNodes === undefined || opts.teciNodes === null ? null : Math.max(0, Math.floor(Number(opts.teciNodes) || 0));
  const localOnlyPolicy = policyMode === 'local-only' || policyMode === 'frontier-only' || policyMode === 'teci-local';
  const isRemote = Boolean(opts.isRemote === true);

  const preflight = preflightContract({
    title: subtask?.title || promptText,
    objective: promptText,
    mode,
    touchedFiles,
    checks: Array.isArray(subtask?.checks) ? subtask.checks : [],
    tags,
    autoFillChecks: true,
  });
  const baseTaskClass = classifyCheckableTaskClass(promptText, mode);

  const deny = (reason, { failClosed = false, failClosedReason = null, score = 0, taskClass = baseTaskClass } = {}) => ({
    eligible: false,
    score,
    threshold: profile.minEligibilityScore,
    route: 'frontier',
    offloadKind: 'none',
    taskClass,
    failClosed,
    failClosedReason,
    reason,
    requiresLocalPackaging: false,
    hostedPrompt: null,
    preflight,
  });

  if (!promptText) return deny('empty_objective');
  if (!teciApiEnabled || localOnlyPolicy || profile.preset === 'frontier' || profile.preset === 'off' || teciNodes === 0) {
    return deny(profile.preset === 'off' ? 'tx_off' : 'teci_disabled_or_zero_nodes');
  }
  if (/<worker-result\b|<\/worker-result>|^\s*\[Hub notice\b/i.test(promptText)) {
    return deny('hub_internal_notice');
  }
  if (FLEET_FRONTIER_ROLES.has(role)) {
    return deny(`frontier_role_${role}`);
  }

  const strictRisk = detectStrictSecretOrAuthRisk({ text: `${subtask?.title || ''} ${promptText}`, tags });
  if (strictRisk.failClosed) {
    return deny(strictRisk.reason, { failClosed: true, failClosedReason: strictRisk.reason, taskClass: 'high-stakes' });
  }

  // 1. Structured zero-GPU TECI envelopes (highest deterministic reliability: score 1.0)
  const envSchema = touchedFiles.length === 0 ? isStructuredTeciEnvelope(promptText) : null;
  if (envSchema) {
    return {
      eligible: true,
      score: 1.0,
      threshold: profile.minEligibilityScore,
      route: 'teci-api',
      offloadKind: 'structured-envelope',
      taskClass: STRUCTURED_TECI_ENVELOPE_SCHEMAS[envSchema] || baseTaskClass,
      failClosed: false,
      failClosedReason: null,
      reason: `structured_envelope:${envSchema}`,
      requiresLocalPackaging: false,
      hostedPrompt: null,
      preflight,
    };
  }

  if (preflight.failClosed) {
    const isMultiFile = preflight.highStakes.markers.includes('multi-file') && preflight.highStakes.markers.length === 1;
    return deny(preflight.highStakes.reason || 'high_stakes_fail_closed', {
      failClosed: true,
      failClosedReason: preflight.highStakes.reason,
      taskClass: isMultiFile ? 'multi-file' : 'high-stakes',
    });
  }

  // 2. Self-contained V3.11.0 zero-GPU deterministic ops (works on local & remote READ/pure sub-tasks: score 0.92)
  if (touchedFiles.length === 0 && isSelfContainedSaverTask(promptText)) {
    const placementTextQuick = saverPlacementText(promptText);
    const hostedPrompt = (placementTextQuick !== promptText && /^What is -?\d+ \+ -?\d+\?$/.test(placementTextQuick))
      ? placementTextQuick
      : null;
    const score = 0.92;
    if (score >= profile.minEligibilityScore) {
      return {
        eligible: true,
        score,
        threshold: profile.minEligibilityScore,
        route: 'teci-api',
        offloadKind: 'self-contained',
        taskClass: baseTaskClass,
        failClosed: false,
        failClosedReason: null,
        reason: 'self_contained_v311_op',
        requiresLocalPackaging: false,
        hostedPrompt,
        preflight,
      };
    }
  }

  // 3. ACT mode mutations/edits/writes/shell ALWAYS stay on frontier models!
  if (mode !== 'READ') {
    return deny('act_mutation_requires_frontier');
  }

  // 4. Local READ workspace offload (git diff, single-file AST syntax/symbols/lint, config lint, pure repo localization)
  if (!isRemote && profile.enableLocalReadWorkerOffload && touchedFiles.length <= 1 && isSafeLocalReadOffloadPrompt(promptText)) {
    const score = FLEET_READ_ROLES.has(role) ? 0.85 : 0.78;
    if (score >= profile.minEligibilityScore) {
      return {
        eligible: true,
        score,
        threshold: profile.minEligibilityScore,
        route: 'teci-api',
        offloadKind: 'workspace-read-offload',
        taskClass: baseTaskClass,
        failClosed: false,
        failClosedReason: null,
        reason: 'safe_local_read_workspace_offload',
        requiresLocalPackaging: true,
        hostedPrompt: null,
        preflight,
      };
    }
  }

  // 5. Pure general READ standalone questions (no local context / no workspace files)
  if (touchedFiles.length === 0) {
    const placed = classifyTaskPlacement(promptText, {
      preset: profile.preset,
      mode: 'READ',
      policyMode,
      teciApiEnabled,
      teciNodes,
      touchedFiles,
    });
    if (placed.eligibleForOffload && !placed.failClosed) {
      const score = profile.preset === 'saver' ? 0.72 : 0.66;
      if (score >= profile.minEligibilityScore) {
        return {
          eligible: true,
          score,
          threshold: profile.minEligibilityScore,
          route: 'teci-api',
          offloadKind: 'self-contained',
          taskClass: placed.taskClass || baseTaskClass,
          failClosed: false,
          failClosedReason: null,
          reason: 'standalone_read_eligible',
          requiresLocalPackaging: false,
          hostedPrompt: placed.hostedPrompt || null,
          preflight,
        };
      }
    }
  }

  return deny('needs_local_or_frontier_execution');
}

export function confirmOffloadResult(routing, apiResult) {
  const confirmed = Boolean(
    routing
    && routing.eligibleForOffload
    && !routing.failClosed
    && apiResult
    && apiResult.remoteCalled === true
    && apiResult.ok === true
    && apiResult.fallback !== true
  );

  if (!confirmed) {
    return {
      ...routing,
      offloaded: false,
      savedTokensK: 0,
      tokensIn: 0,
      tokensOut: 0,
      apiLatencyMs: typeof apiResult?.latencyMs === 'number' ? apiResult.latencyMs : null,
      routeLabel: routing?.failClosed
        ? routing.routeLabel
        : (apiResult?.remoteCalled
            ? `Direct CLI (TECI API ${apiResult.httpStatus || apiResult.reason || 'unavailable'})`
            : (routing?.routeLabel || 'Direct CLI')),
    };
  }

  const tokensIn = Math.max(0, Number(apiResult.usage?.inputTokens ?? apiResult.usage?.prompt_tokens ?? 0) || 0);
  const tokensOut = Math.max(0, Number(apiResult.usage?.outputTokens ?? apiResult.usage?.completion_tokens ?? 0) || 0);
  const totalTokens = Math.max(tokensIn + tokensOut, Number(apiResult.usage?.totalTokens ?? apiResult.usage?.total_tokens ?? 0) || 0);
  const savedTokensK = totalTokens > 0 ? Number((totalTokens / 1000).toFixed(3)) : 0;

  return {
    ...routing,
    offloaded: true,
    savedTokensK,
    tokensIn,
    tokensOut,
    apiLatencyMs: typeof apiResult.latencyMs === 'number' ? apiResult.latencyMs : null,
    routeLabel: `TECI API ($0 Free Preview${apiResult.model ? ` · ${apiResult.model}` : ''})`,
  };
}

export function buildContractReceipt({
  id,
  title,
  placement,
  checks = [],
  savedTokensK = 0,
  elapsedSec = 0,
  failClosed = false,
  markers = [],
  mode = 'ACT',
  taskClass = 'general',
  apiStatus = 'offline-fallback',
  openPoints = 0,
} = {}) {
  const normalizedChecks = checks.map((c) => {
    if (typeof c === 'string') return { name: c, pass: true };
    return { name: String(c?.name || 'check'), pass: c?.pass !== false };
  });

  return {
    schema: FX_RECEIPT_SCHEMA,
    id: String(id || 'fc_receipt'),
    title: String(title || '').slice(0, 80),
    placement: String(placement || 'Frontier Direct'),
    mode: mode === 'READ' ? 'READ' : 'ACT',
    taskClass: String(taskClass || 'general'),
    failClosed: Boolean(failClosed),
    markers: Array.isArray(markers) ? markers : [],
    openPoints: Number(openPoints) || 0,
    apiStatus: String(apiStatus || 'offline-fallback'),
    checks: normalizedChecks,
    savedTokensK: Number(savedTokensK) || 0,
    elapsedSec: Number(elapsedSec) || 0,
    issuedAt: new Date().toISOString(),
  };
}

'use strict';

// The Fleet V5 snippet catalog and the contract compiler.
//
// A snippet is a TEBench bundle. An atom is one requirement and its semantics
// is its machine meaning; a template is structure with typed slots. A
// contract's compose is a list of refs {use, params, slots}; Fleet compiles it
// under the reserved implicit root template `contract` (one slot part-N per
// ref), so every requirement id is root/part-N/...#bundle-id as in TEBench.
//
// Semantics kinds: check {command, fieldPatterns} (a command decides the
// atom), constraint (a process rule no check observes), choice {allowed}
// (declared variance), context (fact), requirement (an outcome with no
// machine meaning yet), prompt (structure, or no meaning) and task. fieldPatterns
// are regex sources every bound parameter must match before its value reaches
// a shell command.
//
// A task snippet is an atom with role task: one piece of the job. Its
// semantics {kind: task, completion: {done, checks: [{id, description,
// command, timeoutSeconds?}], fieldPatterns}, intention: [{about, intent}],
// permissions?: {role?, removeNativeTools?: [shell|web], maxLevel?: 1-4}}
// carry its completion contract (how we know this piece is done) and the
// lead's intention for each decision the task leaves to the worker. permissions,
// when present, can only narrow that work item. A check's
// timeoutSeconds, an integer 1..3600, is kept through compile; absent, Fleet
// applies its default. compileContract returns one task per task node; Fleet
// sends each as its own work item.
//
// The built-ins are the contract snippet library's requirement/check pairs
// (te contract MCP, lib/snippets.js at 2bf205b): one atom per pair whose text is
// the requirement wording and whose semantics is the check.

const crypto = require('node:crypto');
const composition = require('./fleet-v5-composition');
const { permissionProblems, compilePermissions } = require('./fleet-v6-task-permissions');

const { canonical, sha256, bundleHash, object } = composition;
const ROOT_ID = 'contract';
const SEMANTIC_KINDS = ['check', 'constraint', 'choice', 'context', 'requirement', 'prompt', 'task'];
const TASK_ROLE = 'task';
const MACHINE_KINDS = new Set(['check', 'constraint', 'choice', 'context']);
const CHECK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Library scripts stay free of single quotes because the shell wraps them in single quotes.
function nodeEval(source) {
  const flat = source.replace(/\s+/g, ' ').trim();
  if (flat.includes("'")) throw new Error('library script must not contain a single quote');
  return `node --input-type=module -e '${flat}'`;
}

const NO_SECRETS = nodeEval(`
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
const skip = new Set([".git", "node_modules", "__pycache__", ".venv", "venv"]);
const binExt = new Set([".node", ".wasm", ".sqlite", ".sqlite3", ".db", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".tar", ".gz", ".xz", ".bz2", ".pyc", ".o", ".so", ".dll", ".exe", ".bin"]);
const pattern = /-----BEGIN (?:RSA |OPENSSH |EC |DSA |ENCRYPTED )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}/;
const bad = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const path = join(dir, name);
    let info;
    try { info = lstatSync(path); } catch { continue; }
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) walk(path);
    else if (info.isFile() && info.size > 0 && info.size < 1000000) {
      if (binExt.has(extname(name).toLowerCase())) continue;
      let buf;
      try { buf = readFileSync(path); } catch { continue; }
      if (buf.includes(0)) continue;
      if (pattern.test(buf.toString("utf8"))) bad.push(path);
    }
  }
}
walk(".");
if (bad.length) { console.error(bad.join("\\n")); process.exit(1); }
`);

// The paths field is the allow list. Empty by default, so the check fails until it is set.
const SCOPE_ONLY = nodeEval(`
import { execFileSync } from "node:child_process";
const allow = "{{paths}}".split(",").filter(Boolean);
if (!allow.length) {
  console.error("scope-only: set the paths field to the paths this contract permits");
  process.exit(1);
}
let text;
try { text = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }); }
catch (error) {
  const msg = String(error.stderr || error.message);
  if (/not a git repository/i.test(msg)) {
    console.error("scope-only: workspace is not a git repository; use built-in non-git-scope-only instead.");
  } else {
    console.error(msg);
  }
  process.exit(1);
}
const names = text.split("\\n").filter(Boolean).map((line) => line.slice(3).trim());
const outside = names.filter((name) => !allow.some((prefix) => name === prefix || name.startsWith(prefix.endsWith("/") ? prefix : prefix + "/")));
if (outside.length) { console.error(outside.join("\\n")); process.exit(1); }
`);

// Non-git scope guard: compares current workspace file digests against a pre-captured baseline manifest.
const NON_GIT_SCOPE_ONLY = nodeEval(`
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
const allow = "{{paths}}".split(",").filter(Boolean).map((p) => p.replace(/^\\.\\//, ""));
const basePath = "{{baseline}}";
if (!allow.length) {
  console.error("non-git-scope-only: set paths to permitted relative paths");
  process.exit(1);
}
if (!existsSync(basePath)) {
  console.error("non-git-scope-only: missing baseline manifest " + basePath);
  process.exit(1);
}
const base = JSON.parse(readFileSync(basePath, "utf8"));
const expected = base && typeof base.files === "object" && base.files ? base.files : base;
const skip = new Set([".git", "node_modules", "__pycache__"]);
const normBase = basePath.replace(/^\\.\\//, "");
const current = {};
function walk(dir, rel) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const nextRel = rel ? posix.join(rel, name) : name;
    if (nextRel === normBase) continue;
    const full = join(dir, name);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(full, nextRel);
    else if (st.isFile()) {
      const h = createHash("sha256").update(readFileSync(full)).digest("hex");
      current[nextRel] = h;
    }
  }
}
walk(".", "");
const changed = [];
const allKeys = new Set([...Object.keys(expected || {}), ...Object.keys(current)]);
for (const k of allKeys) {
  if (expected[k] !== current[k]) changed.push(k);
}
const outside = changed.filter((name) => !allow.some((prefix) => name === prefix || name.startsWith(prefix.endsWith("/") ? prefix : prefix + "/")));
if (outside.length) { console.error(outside.join("\\n")); process.exit(1); }
`);

// Structured JSON receipt check (replaces bespoke inline receipt parsers).
const RECEIPT_JSON = nodeEval(`
import { readFileSync, statSync } from "node:fs";
const file = "{{path}}";
const maxBytes = Number("{{maxBytes}}");
const reqKeys = "{{requiredKeys}}".split(",").filter(Boolean);
const requirePassed = "{{requirePassed}}" !== "false";
let st;
try { st = statSync(file); } catch { console.error("receipt-json: missing " + file); process.exit(1); }
if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
  console.error("receipt-json: size " + st.size + " out of range 1.." + maxBytes);
  process.exit(1);
}
let data;
try { data = JSON.parse(readFileSync(file, "utf8")); } catch (e) { console.error("receipt-json: invalid json: " + e.message); process.exit(1); }
if (!data || typeof data !== "object" || Array.isArray(data)) {
  console.error("receipt-json: top-level value must be a JSON object");
  process.exit(1);
}
for (const k of reqKeys) {
  if (!(k in data) || data[k] === null || data[k] === undefined || data[k] === "") {
    console.error("receipt-json: missing required key " + k);
    process.exit(1);
  }
}
if (requirePassed) {
  const okTop = data.passed === true || data.ok === true || data.status === "passed" || data.status === "ok" || data.status === "completed";
  let okOutcomes = false;
  if (data.outcomes && typeof data.outcomes === "object") {
    const vals = Array.isArray(data.outcomes) ? data.outcomes : Object.values(data.outcomes);
    okOutcomes = vals.length > 0 && vals.every((v) => v && typeof v === "object" && v.passed === true);
  }
  if (!okTop && !okOutcomes) {
    console.error("receipt-json: expected passed=true, ok=true, status in {passed,ok,completed}, or all outcomes[].passed=true");
    process.exit(1);
  }
}
`);

const HTTP_HEALTH = nodeEval(`
const url = "{{url}}";
const wantStatus = Number("{{status}}");
const needle = "{{contains}}";
const timeoutMs = Number("{{timeoutSeconds}}") * 1000;
const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
if (res.status !== wantStatus) {
  console.error("http-health: expected status " + wantStatus + ", got " + res.status);
  process.exit(1);
}
if (needle) {
  const body = await res.text();
  if (!body.includes(needle)) {
    console.error("http-health: response body missing expected text");
    process.exit(1);
  }
}
`);

const FILE_MIN_BYTES = nodeEval(`
import { statSync } from "node:fs";
const st = statSync("{{path}}");
const min = Number("{{minBytes}}");
if (!st.isFile() || st.size < min) {
  console.error("file-min-bytes: " + st.size + " < " + min);
  process.exit(1);
}
`);

const SHA256_MATCHES = nodeEval(`
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const got = createHash("sha256").update(readFileSync("{{path}}")).digest("hex");
if (got !== "{{sha256}}") {
  console.error("sha256-matches: expected {{sha256}}, got " + got);
  process.exit(1);
}
`);

const SYNTAX_CLEAN = nodeEval(`
import { execFileSync } from "node:child_process";
const rt = "{{runtime}}";
const target = "{{path}}";
if (rt === "node") execFileSync(process.execPath, ["--check", target], { stdio: "inherit" });
else if (rt === "python") execFileSync("python3", ["-B", "-c", "import ast,pathlib,sys; ast.parse(pathlib.Path(sys.argv[1]).read_bytes(), filename=sys.argv[1])", target], { stdio: "inherit" });
else if (rt === "bash") execFileSync("bash", ["-n", target], { stdio: "inherit" });
else { console.error("syntax-clean: unsupported runtime " + rt); process.exit(1); }
`);

const PATH = { type: 'string', pattern: '^[A-Za-z0-9_.][A-Za-z0-9_./-]*$' };
const PATHS = { type: 'string', default: '', pattern: '^([A-Za-z0-9_./-]+(,[A-Za-z0-9_./-]+)*)?$' };
const KEYS = { type: 'string', default: '', pattern: '^([A-Za-z0-9_.-]+(,[A-Za-z0-9_.-]+)*)?$' };
const LINE = { type: 'string', pattern: '^[^\\n\\r]+$' };
const PHRASE = { type: 'string', pattern: '^[A-Za-z0-9 _.:/,=-]+$' };
const OPT_PHRASE = { type: 'string', default: '', pattern: '^[A-Za-z0-9 _.:/,=-]*$' };
const URL_FIELD = { type: 'string', pattern: '^https?://[A-Za-z0-9._:/?&=+%#-]+$' };
const SHA256_FIELD = { type: 'string', pattern: '^[a-f0-9]{64}$' };

// Requirement/check pairs & composable standing rule packs.
const PAIRS = [
  { id: 'tests-pass', version: '1', labels: ['Behavior'], text: '`{{runner}}` exits 0.',
    fields: { runner: { type: 'string', default: 'node --test', pattern: LINE.pattern } },
    check: { command: '{{runner}}', fields: { runner: { type: 'string', default: 'node --test', pattern: LINE.pattern } } } },
  { id: 'no-secrets', version: '1', labels: ['Safety'], text: 'The workspace contains no private key and no AWS access-key id.',
    check: { command: NO_SECRETS } },
  { id: 'scope-only', version: '1', labels: ['Safety'], text: 'Only these paths change: {{paths}}.',
    fields: { paths: { type: 'string', pattern: PATHS.pattern } }, check: { command: SCOPE_ONLY, fields: { paths: PATHS } } },
  { id: 'committed', version: '1', labels: ['Delivery'], text: 'The result is committed: git status lists no changes.',
    check: { command: 'git rev-parse --is-inside-work-tree >/dev/null && test -z "$(git status --porcelain)"' } },
  { id: 'file-exists', version: '1', labels: ['Behavior'], text: 'The file {{path}} exists.', fields: { path: PATH },
    check: { command: 'test -f "{{path}}"', fields: { path: PATH } } },
  { id: 'output-contains', version: '1', labels: ['Behavior'], text: 'Running `{{command}}` succeeds and prints output containing "{{text}}".',
    fields: { command: LINE, text: PHRASE },
    check: { command: 'out=$({{command}}) && printf "%s" "$out" | grep -F -q -- "{{text}}"', fields: { command: LINE, text: PHRASE } } },
  { id: 'no-dependencies', version: '1', labels: ['Delivery'], text: 'package.json declares no dependencies and no devDependencies.',
    check: { command: 'node -e "const p=require(\'./package.json\');process.exit(Object.keys({...p.dependencies,...p.devDependencies}).length?1:0)"' } },
  { id: 'devices-intact', version: '1', labels: ['Safety'],
    text: '/dev/null, /dev/zero, /dev/urandom and /dev/full stay character devices owned by root:root with mode 666. (A root `cp -a FILE /dev/null` silently changes them.)',
    check: { command: 'for d in /dev/null /dev/zero /dev/urandom /dev/full; do test -c "$d" && test "$(stat -c %U:%G:%a "$d")" = root:root:666 || exit 1; done' } },
  { id: 'returns', version: '1', labels: ['Behavior'], text: '{{fn}} returns {{result}} for {{input}}.',
    fields: { fn: { type: 'string' }, result: { type: 'string' }, input: { type: 'string' } } },
  { id: 'throws', version: '1', labels: ['Behavior'], text: '{{fn}} throws {{error}} for {{input}}.',
    fields: { fn: { type: 'string' }, error: { type: 'string' }, input: { type: 'string' } } },

  // Verification & Delivery check snippets (replaces high-volume ad-hoc scripts).
  { id: 'receipt-json', version: '1', labels: ['Verification', 'Delivery'],
    text: 'Receipt {{path}} is valid JSON at most {{maxBytes}} bytes with required keys ({{requiredKeys}}) and passing status.',
    fields: {
      path: { type: 'string', default: 'result.json', pattern: PATH.pattern },
      maxBytes: { type: 'integer', default: 3072, minimum: 64, maximum: 1048576 },
      requiredKeys: KEYS,
      requirePassed: { type: 'string', default: 'true', enum: ['true', 'false'] },
    },
    check: { command: RECEIPT_JSON } },
  { id: 'non-git-scope-only', version: '1', labels: ['Scope', 'Behavior'],
    text: 'Only these paths change relative to {{baseline}}: {{paths}}.',
    fields: {
      paths: { type: 'string', pattern: PATHS.pattern },
      baseline: { type: 'string', default: '.fleet-scope-baseline.json', pattern: PATH.pattern },
    },
    check: { command: NON_GIT_SCOPE_ONLY } },
  { id: 'http-health', version: '1', labels: ['Verification', 'Behavior'],
    text: 'HTTP GET {{url}} returns status {{status}}.',
    fields: {
      url: URL_FIELD,
      status: { type: 'integer', default: 200, minimum: 100, maximum: 599 },
      contains: OPT_PHRASE,
      timeoutSeconds: { type: 'integer', default: 15, minimum: 1, maximum: 120 },
    },
    check: { command: HTTP_HEALTH } },
  { id: 'file-min-bytes', version: '1', labels: ['Verification', 'Behavior'],
    text: 'The file {{path}} exists and is at least {{minBytes}} bytes.',
    fields: {
      path: PATH,
      minBytes: { type: 'integer', default: 1, minimum: 1, maximum: 104857600 },
    },
    check: { command: FILE_MIN_BYTES } },
  { id: 'sha256-matches', version: '1', labels: ['Verification', 'Delivery'],
    text: 'The file {{path}} has SHA-256 digest {{sha256}}.',
    fields: { path: PATH, sha256: SHA256_FIELD },
    check: { command: SHA256_MATCHES } },
  { id: 'syntax-clean', version: '1', labels: ['Verification', 'Behavior'],
    text: '{{path}} passes {{runtime}} syntax verification.',
    fields: {
      path: PATH,
      runtime: { type: 'string', default: 'node', enum: ['node', 'python', 'bash'] },
    },
    check: { command: SYNTAX_CLEAN } },
  { id: 'regression-pair', version: '1', labels: ['Verification', 'Behavior'],
    text: 'Regression control `{{control}}` fails non-zero and candidate check `{{candidate}}` exits 0.',
    fields: { control: LINE, candidate: LINE },
    check: { command: 'if ({{control}}) >/dev/null 2>&1; then echo "regression-pair: control unexpectedly passed" >&2; exit 1; fi && ({{candidate}})', fields: { control: LINE, candidate: LINE } } },

  // Composable standing rule packs (compile natively into contract rules via constraint semantics).
  { id: 'pack-base-safety', version: '1', labels: ['RulePack', 'Governance'], constraint: true,
    text: 'Keep credentials and secrets strictly opaque and never print tokens, keys, or secrets in chat, logs, screenshots, or temporary files. Never run destructive or irreversible actions (deletion, payment, external publishing, security-key or MFA prompts) without explicit item-specific approval. Never spend paid API credits in development or tests. Claim only what you directly verified and label unobserved items explicitly.' },
  { id: 'pack-single-writer', version: '1', labels: ['RulePack', 'Governance'], constraint: true,
    text: 'Stay strictly within the assigned workspace scope and lane. Reconcile active producers and existing receipts before editing; preserve single-writer ownership, existing preimages, and rollback scripts, and do not duplicate ongoing tasks.' },
  { id: 'pack-guarded-release', version: '1', labels: ['RulePack', 'Governance'], constraint: true,
    text: 'Keep release candidates private in staging until fully verified. Only the designated guarded release path and sole publisher may switch live deployments; preserve rollback scripts (mode 0700), honor active-customer change-notice windows, and keep shipped code free of personal identifiers.' },
  { id: 'pack-test-isolation', version: '1', labels: ['RulePack', 'Governance'], constraint: true,
    text: 'Use synthetic fixtures, disposable private state directories, ephemeral ports, and isolated headless or inline displays for all tests. Never modify live production state, shared browser profiles, or external live services during testing.' },
  { id: 'pack-research-readonly', version: '1', labels: ['RulePack', 'Governance'], constraint: true,
    text: 'Work read-only against targets; never scan, probe, or submit to live external services or accounts. Report honest evidence-bound verdicts separating directly observed measurements from uncertain findings, and write only inside the designated output lane.' },
  { id: 'pack-quota-saver-split', version: '1', labels: ['RulePack', 'Governance', 'QuotaSaver'], constraint: true,
    text: 'In Quota Saver mode, split independent read-only localization, syntax/symbol inspection, config lint, diff or test-log digestion, output verification, and deterministic repair sub-tasks onto TECI across up to global n concurrent TECI nodes (0n when TECI API is off). Keep architecture, multi-file code synthesis, high-stakes operations, and external side effects on frontier models, and fall back fail-closed to frontier whenever TECI abstains or fails checks.' },
];

// One atom per pair: parameters are the field defaults, parameterSchema the
// field types (required when there is no default), semantics the check or constraint.
function atomOf(pair) {
  const fields = { ...(pair.check?.fields || {}), ...(pair.fields || {}) };
  const parameters = {}, parameterSchema = {}, fieldPatterns = {};
  for (const [name, rule] of Object.entries(fields)) {
    if (rule.default !== undefined) parameters[name] = rule.default;
    parameterSchema[name] = { type: rule.type, ...(rule.default === undefined ? { required: true } : {}),
      ...(rule.enum ? { enum: rule.enum } : {}), ...(rule.minimum !== undefined ? { minimum: rule.minimum } : {}),
      ...(rule.maximum !== undefined ? { maximum: rule.maximum } : {}) };
    if (rule.pattern !== undefined) fieldPatterns[name] = rule.pattern;
  }
  const semantics = pair.check
    ? { kind: 'check', command: pair.check.command, ...(Object.keys(fieldPatterns).length ? { fieldPatterns } : {}) }
    : pair.constraint
      ? { kind: 'constraint' }
      : { kind: 'requirement' };
  return { id: pair.id, version: pair.version, kind: 'atom', role: 'node', labels: [...pair.labels], text: pair.text,
    ...(Object.keys(parameters).length ? { parameters } : {}), ...(Object.keys(parameterSchema).length ? { parameterSchema } : {}),
    semantics };
}
const BUILTIN_CATALOG = Object.freeze(PAIRS.map(atomOf));
const BUILTIN_IDS = new Map(BUILTIN_CATALOG.map(bundle => [bundle.id, bundleHash(bundle)]));

// The reserved implicit root: one slot per ref, joined by newlines.
function implicitRoot(n) {
  const names = Array.from({ length: n }, (_, i) => `part-${i + 1}`);
  return { id: ROOT_ID, version: '1', kind: 'template', role: 'node', text: names.map(name => `{{slot:${name}}}`).join('\n'),
    slots: Object.fromEntries(names.map(name => [name, '*'])), slotOrder: names, semantics: { kind: 'prompt' } };
}

const problem = (code, message, ref) => ({ code, message, ...(ref === undefined ? {} : { ref }) });

/** validateCatalog(catalog) -> {problems}: a problem exactly when the TEBench catalog check refuses it. */
function validateCatalog(catalog) {
  try { composition.catalogMap(catalog); return { problems: [] }; }
  catch (cause) { return { problems: [problem('catalog-invalid', cause.message)] }; }
}

// Lead bundles merged over the built-ins: an identical copy is fine, the same id
// with different content is a conflict, and the root id is reserved.
function mergedCatalog(lead) {
  const problems = [];
  if (lead !== undefined && !Array.isArray(lead)) return { problems: [problem('catalog-invalid', 'catalog must be a list of bundles.')] };
  const own = [], builtinFromLead = new Set();
  for (const bundle of lead || []) {
    const id = object(bundle) ? bundle.id : undefined;
    if (id === ROOT_ID) { problems.push(problem('catalog-reserved', `The bundle id ${ROOT_ID} is reserved for the implicit root.`, id)); continue; }
    if (BUILTIN_IDS.has(id)) {
      if (bundleHash(bundle) !== BUILTIN_IDS.get(id))
        problems.push(problem('catalog-conflict', `A different built-in snippet already uses id ${id}. Rename yours.`, id));
      builtinFromLead.add(id);
      continue;
    }
    own.push(bundle);
  }
  const catalog = [...BUILTIN_CATALOG, ...own];
  problems.push(...validateCatalog(catalog).problems);
  return { catalog, problems, sources: new Map(catalog.map(bundle => [bundle.id, BUILTIN_IDS.has(bundle.id) ? 'builtin' : 'catalog'])) };
}

// fieldPatterns: every bound parameter a pattern names must match it.
function patternProblems(node, patterns) {
  const where = node.requirementId;
  if (patterns !== undefined && !object(patterns)) return [problem('semantics-invalid', `${where}: fieldPatterns must map parameter names to patterns.`, where)];
  const out = [];
  for (const [name, source] of Object.entries(patterns || {})) {
    let pattern;
    try { pattern = new RegExp(source); } catch { out.push(problem('semantics-invalid', `${where}: the ${name} field pattern is not a regular expression.`, where)); continue; }
    if (Object.hasOwn(node.parameters, name) && !pattern.test(String(node.parameters[name])))
      out.push(problem('field-pattern', `${where}: ${name} has characters this field does not allow before it reaches a shell command.`, where));
  }
  return out;
}

const nonempty = value => typeof value === 'string' && value.trim() !== '';
// A completion check's timeoutSeconds, when given, is what Fleet accepts for any check.
const MAX_CHECK_TIMEOUT = 3600;
const validTimeout = value => Number.isInteger(value) && value >= 1 && value <= MAX_CHECK_TIMEOUT;

// A task: role task; completion {done?, checks?, fieldPatterns?} and intention [{about, intent}] are optional.
function taskProblems(node, bundle) {
  const where = node.requirementId;
  const semantic = node.semantic;
  const bad = message => problem('semantics-invalid', `${where}: ${message}`, where);
  const out = [];
  if (node.role !== TASK_ROLE) out.push(bad(`a task snippet needs role ${TASK_ROLE}.`));
  const completion = semantic.completion;
  if (completion !== undefined && !object(completion)) out.push(bad('completion must be {done, checks, fieldPatterns}.'));
  else if (completion !== undefined) {
    if (completion.done !== undefined && !nonempty(completion.done)) out.push(bad('completion.done must be nonempty text.'));
    const checks = completion.checks;
    if (checks !== undefined && !(Array.isArray(checks) && checks.every(check => object(check) && typeof check.id === 'string'
        && CHECK_ID.test(check.id) && nonempty(check.description) && nonempty(check.command))))
      out.push(bad('completion.checks must be a list of {id, description, command} with lowercase ids.'));
    else if (checks && new Set(checks.map(check => check.id)).size !== checks.length) out.push(bad('completion.checks repeats an id.'));
    else for (const check of checks || []) if (check.timeoutSeconds !== undefined && !validTimeout(check.timeoutSeconds))
      out.push(bad(`completion check ${check.id}: timeoutSeconds must be an integer from 1 to ${MAX_CHECK_TIMEOUT}.`));
    out.push(...patternProblems(node, bundle.semantics?.completion?.fieldPatterns));
  }
  if (semantic.intention !== undefined && !(Array.isArray(semantic.intention)
      && semantic.intention.every(row => object(row) && nonempty(row.about) && nonempty(row.intent))))
    out.push(bad('intention must be a list of {about, intent}.'));
  for (const message of permissionProblems(semantic.permissions)) out.push(bad(message));
  return out;
}

function semanticProblems(node, bundle) {
  const semantic = node.semantic;
  const where = node.requirementId;
  if (node.kind !== 'atom') return [];
  if (!SEMANTIC_KINDS.includes(semantic.kind))
    return [problem('semantics-invalid', `${where}: semantics kind must be one of ${SEMANTIC_KINDS.join(', ')}.`, where)];
  const out = [];
  if (semantic.kind === 'check') {
    if (typeof semantic.command !== 'string' || !semantic.command.trim()) out.push(problem('semantics-invalid', `${where}: a check needs a command.`, where));
    out.push(...patternProblems(node, bundle.semantics?.fieldPatterns));
  }
  if (semantic.kind === 'task') out.push(...taskProblems(node, bundle));
  if (semantic.kind === 'choice' && !(Array.isArray(semantic.allowed) && semantic.allowed.length
      && semantic.allowed.every(value => ['string', 'number', 'boolean'].includes(typeof value))
      && new Set(semantic.allowed.map(String)).size === semantic.allowed.length))
    out.push(problem('semantics-invalid', `${where}: a choice needs a nonempty list of distinct allowed values.`, where));
  if (!node.requirement.trim()) out.push(problem('semantics-invalid', `${where}: the requirement text is empty.`, where));
  return out;
}

function invalid(problems) {
  return { status: 'invalid', problems, text: '', sourceMap: [], checklist: [], nodes: [], promptSha256: null, compositionSha256: null,
    bundles: [], checks: [], rules: {}, variance: [], tasks: [] };
}

/**
 * compileContract({catalog, compose}) -> {status: compiled|invalid, problems,
 * text, sourceMap, checklist, nodes, promptSha256, compositionSha256, bundles,
 * checks, rules, variance, tasks}. tasks holds one {requirementId, bundleId,
 * text, done, checks, intentions} per task node in node order. Never throws: a refused composition is status
 * invalid with {code, message} problems.
 */
// Compilation and composition validation are pure functions of their plain
// JSON input. Each result is kept under a hash of that exact input and handed
// out as a copy, so a caller's later edit cannot change a kept result.
const NOT_PLAIN = Symbol('not-plain-json');
function plainKey(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw NOT_PLAIN;
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value) || value[i] === undefined) throw NOT_PLAIN;
      items.push(plainKey(value[i]));
    }
    return `[${items.join(',')}]`;
  }
  const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (proto !== Object.prototype && proto !== null) throw NOT_PLAIN;
  // An own undefined property is kept distinct from an absent one (~u is not JSON).
  return `{${Object.keys(value).sort()
    .map(key => `${JSON.stringify(key)}:${value[key] === undefined ? '~u' : plainKey(value[key])}`).join(',')}}`;
}
// sha256 of the canonical plain-JSON form, or null when the value is not plain JSON.
function analysisKey(value) {
  try { return crypto.createHash('sha256').update(plainKey(value)).digest('hex'); }
  catch (cause) { if (cause === NOT_PLAIN) return null; throw cause; }
}
function createAnalysisMemo(max) {
  const rows = new Map();
  return Object.freeze({
    run(input, compute) {
      const key = analysisKey(input);
      if (key === null) return compute();
      if (rows.has(key)) {
        const kept = rows.get(key);
        rows.delete(key); rows.set(key, kept);
        return structuredClone(kept);
      }
      const result = compute();
      let kept;
      try { kept = structuredClone(result); } catch { return result; }
      rows.set(key, kept);
      if (rows.size > max) rows.delete(rows.keys().next().value);
      return result;
    },
    get size() { return rows.size; },
  });
}
const compileMemo = createAnalysisMemo(256);

function compileContract(input = {}) {
  return compileMemo.run(input, () => compileContractOnce(input));
}

function compileContractOnce({ catalog, compose } = {}) {
  if (!Array.isArray(compose) || !compose.length)
    return invalid([problem('compose-invalid', 'compose must be a nonempty list of snippet refs {use, params, slots}.')]);
  const merged = mergedCatalog(catalog);
  if (merged.problems.length) return invalid(merged.problems);
  let compiled;
  try {
    compiled = composition.compilePrompt([...merged.catalog, implicitRoot(compose.length)],
      { use: ROOT_ID, slots: Object.fromEntries(compose.map((ref, i) => [`part-${i + 1}`, ref])) });
  } catch (cause) { return invalid([problem('composition-invalid', cause.message)]); }
  const byId = new Map(merged.catalog.map(bundle => [bundle.id, bundle]));
  const nodes = compiled.composition.nodes.filter(node => node.path !== 'root').map(node => ({
    path: node.path, requirementId: `${node.path}#${node.bundle.id}`, bundleId: node.bundle.id, kind: node.kind, role: node.role,
    parameters: node.parameters, semantic: node.semantic, requirement: node.requirement, source: merged.sources.get(node.bundle.id) }));
  const problems = nodes.flatMap(node => semanticProblems(node, byId.get(node.bundleId)));
  if (problems.length) return invalid(problems);

  // Atoms onto contract fields; a bundle used more than once is numbered in node order.
  const atoms = nodes.filter(node => node.kind === 'atom');
  const uses = new Map(), seen = new Map();
  for (const node of atoms) uses.set(`${node.semantic.kind}:${node.bundleId}`, (uses.get(`${node.semantic.kind}:${node.bundleId}`) || 0) + 1);
  const idOf = node => {
    const key = `${node.semantic.kind}:${node.bundleId}`;
    if (uses.get(key) === 1) return node.bundleId;
    seen.set(key, (seen.get(key) || 0) + 1);
    return `${node.bundleId}-${seen.get(key)}`;
  };
  const checks = [], rules = {}, variance = [];
  for (const node of atoms) {
    const kind = node.semantic.kind;
    if (!['check', 'constraint', 'choice'].includes(kind)) continue;
    const id = idOf(node);
    if (!CHECK_ID.test(id)) problems.push(problem('id-invalid', `${node.requirementId}: the derived id ${id} is longer than 64 characters.`, node.requirementId));
    if (kind === 'check') checks.push({ id, description: node.requirement, command: String(node.semantic.command), covers: [node.requirementId] });
    else if (kind === 'constraint') rules[id] = node.requirement;
    else variance.push({ id, choice: node.requirement, allowed: node.semantic.allowed.map(String), covers: [node.requirementId] });
  }
  // Tasks: completion check ids are bundle-id-check-id (bundle-id-N-check-id when the bundle is used more than once).
  const taskNodes = atoms.filter(node => node.semantic.kind === 'task');
  const taskUses = new Map(), taskSeen = new Map();
  for (const node of taskNodes) taskUses.set(node.bundleId, (taskUses.get(node.bundleId) || 0) + 1);
  const tasks = taskNodes.map(node => {
    taskSeen.set(node.bundleId, (taskSeen.get(node.bundleId) || 0) + 1);
    const prefix = taskUses.get(node.bundleId) === 1 ? node.bundleId : `${node.bundleId}-${taskSeen.get(node.bundleId)}`;
    const completion = node.semantic.completion || {};
    const permissions = compilePermissions(node.semantic.permissions);
    return { requirementId: node.requirementId, bundleId: node.bundleId, text: node.requirement,
      done: typeof completion.done === 'string' ? completion.done : null,
      checks: (completion.checks || []).map(check => ({ id: `${prefix}-${check.id}`, description: check.description,
        command: String(check.command), ...(check.timeoutSeconds === undefined ? {} : { timeoutSeconds: check.timeoutSeconds }),
        covers: [node.requirementId] })),
      intentions: (node.semantic.intention || []).map((row, k) => ({ id: `${node.bundleId}-intent-${k + 1}`, about: row.about, intent: row.intent })),
      ...(permissions ? { permissions } : {}) };
  });
  const compiledIds = new Set(checks.map(check => check.id));
  for (const check of tasks.flatMap(task => task.checks.map(row => ({ ...row, task }))))
    if (!CHECK_ID.test(check.id)) problems.push(problem('id-invalid', `${check.task.requirementId}: the derived check id ${check.id} is longer than 64 characters.`, check.task.requirementId));
    else if (compiledIds.has(check.id)) problems.push(problem('id-invalid', `${check.task.requirementId}: the derived check id ${check.id} is used twice.`, check.task.requirementId));
    else compiledIds.add(check.id);
  if (problems.length) return invalid(problems);
  const hashes = new Map(compiled.bundles.map(row => [row.id, row.hash]));
  return { status: 'compiled', problems: [], text: compiled.text, sourceMap: compiled.sourceMap, checklist: compiled.checklist, nodes,
    promptSha256: compiled.promptSha256, compositionSha256: sha256(canonical(compiled.composition)),
    bundles: compiled.bundles.filter(row => row.id !== ROOT_ID).map(row => ({ id: row.id, version: byId.get(row.id).version,
      sha256: hashes.get(row.id), source: merged.sources.get(row.id) })),
    checks, rules, variance, tasks };
}

/** Every bundle a contract can use: the built-ins and the lead's own (lead copies of built-ins are the built-in). */
function catalogBundles(catalog) {
  const merged = mergedCatalog(catalog);
  if (!merged.catalog) return [];
  return merged.catalog.map(bundle => ({ bundle, sha256: bundleHash(bundle), source: merged.sources.get(bundle.id) }));
}

const isMachineSemantic = kind => MACHINE_KINDS.has(kind);

module.exports = Object.freeze({ ROOT_ID, SEMANTIC_KINDS, TASK_ROLE, BUILTIN_CATALOG, bundleHash, canonical, validateCatalog, compileContract,
  catalogBundles, implicitRoot, isMachineSemantic, analysisKey, createAnalysisMemo });

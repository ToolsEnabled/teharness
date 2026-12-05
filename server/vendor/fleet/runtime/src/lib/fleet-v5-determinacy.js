'use strict';

// Contract determinacy for Fleet V5: do a contract's checks decide its
// requirements? The review lists one structural omission row per unit; here
// Fleet runs real omission mutants against the finished work. A mutant is the
// work rewritten so that it no longer meets the units it omits and still meets
// everything else. The untouched work runs first as the control. Each mutant
// then runs in its own throwaway copy, with only the checks that cover the
// units it omits: it is observed when one of them fails and survives when all
// pass. A surviving mutant shows a weak check: it passes whether or not its
// requirement holds, so the result space is larger than the checks claim.
//
// Copies live under the OS temp directory and are removed after each run.
// A hardlink or reflink is preferred so the copy does not duplicate the
// workspace bytes; a full copy that would exceed the configured byte limit
// is refused with reason copy-byte-limit and is not created. Mutant paths
// are confined to the copy and the lead workspace is only read. A write into
// a hardlinked file replaces that link first, so the workspace is unchanged.
// A hung or unlaunchable check is not_run, never a pass.
//
// runDeterminacy is feedback only: it never refuses a contract or changes
// its status. runAbsenceGate is the enforcement check: a completion command
// passes only when it fails on an empty copy of the workspace and on an
// omitted workspace. Fleet stores that result by digest and will not mark
// the contract verified or accepted without a pass or a recorded waiver.

const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCHEMA = 'ai.toolsenabled/fleet-v5-determinacy/v1';
const GATE_SCHEMA = 'ai.toolsenabled/fleet-v5-determinacy-gate/v1';
const MUTANT_DIR = '.fleet/mutants';
const MAX_WORKER_MUTANTS = 200;
const MAX_MUTANT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_COPY_BYTES = 64 * 1024 * 1024;
const DEFAULT_MUTANT_TIMEOUT_MS = 30 * 1000;
const MUTANT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LINK_MISS = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'ENOSYS']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = value => (Array.isArray(value) ? value : []);
const ids = value => (typeof value === 'string' && value ? [value] : list(value).filter(id => typeof id === 'string' && id));

// The review's coverage as unit id -> covering check ids (declared covers,
// composed check atoms and inferred coverage alike), in review order.
function coverageOf(review) {
  return new Map(list(review?.coverage).filter(row => isObject(row) && typeof row.unitId === 'string')
    .map(row => [row.unitId, ids(row.checks)]));
}
function checkedUnits(review) { return [...coverageOf(review).keys()]; }

// A mutant may name a unit by its review id, or an expectation or output by
// its own id, as checks[].covers does.
function unitResolver(review) {
  const units = list(review?.units).filter(unit => isObject(unit) && typeof unit.id === 'string');
  const known = new Set(units.map(unit => unit.id));
  return raw => known.has(raw) ? raw : known.has(`expectation:${raw}`) ? `expectation:${raw}`
    : known.has(`output:${raw}`) ? `output:${raw}` : null;
}

/**
 * workerSection(contract, review) -> the Determinacy section of the worker
 * assignment when contract.determinacy.mutants is "worker", otherwise null.
 */
function workerSection(contract, review) {
  if (contract?.determinacy?.mutants !== 'worker') return null;
  const units = new Map(list(review?.units).filter(isObject).map(unit => [unit.id, unit.text]));
  const checked = checkedUnits(review);
  const shorten = value => { const flat = String(value || '').replace(/\s+/g, ' ').trim(); return flat.length <= 160 ? flat : `${flat.slice(0, 159).trimEnd()}…`; };
  return ['Determinacy (Fleet runs omission mutants of your finished work against the checks):',
    `For each checked unit below, write one mutant as ${MUTANT_DIR}/<id>.json containing {"omits": ["<unit id>"], "why": "<what no longer holds>", "files": {"<relative path>": "<full new text of the file>"}}: the files rewritten so the work no longer meets that unit and still meets everything else. Do not apply mutants to the work; Fleet runs each one in a throwaway copy and reports any check that still passes.`,
    ...(checked.length ? checked.map(id => `- ${id}${units.get(id) ? `: ${shorten(units.get(id))}` : ''}`) : ['- (the review found no checked unit; write one mutant per requirement a check covers)'])].join('\n');
}

/**
 * readWorkerMutants(workspace) -> the mutants a worker wrote as
 * .fleet/mutants/<id>.json, in name order; an unreadable file is a mutant
 * with a problem, reported as invalid.
 */
function readWorkerMutants(workspace) {
  const dir = path.join(workspace, MUTANT_DIR);
  let names;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return [];
    names = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort();
  } catch { return []; }
  return names.slice(0, MAX_WORKER_MUTANTS).map(name => {
    const id = name.slice(0, -'.json'.length);
    try {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) return { id, problem: 'not-a-file' };
      if (stat.size > MAX_MUTANT_BYTES) return { id, problem: 'too-large' };
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      return isObject(value) ? { ...value, id } : { id, problem: 'not-an-object' };
    } catch { return { id, problem: 'unreadable' }; }
  });
}

// A mutant path relative to the copy, or null when it would leave it.
function relativeInside(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel) || path.win32.isAbsolute(rel)) return null;
  const normal = path.normalize(rel);
  if (!normal || normal === '.' || normal.split(/[\\/]/).includes('..')) return null;
  return normal;
}

const INVALID = {
  'bad-id': 'The mutant id must be 1-128 letters, digits, dots, dashes or underscores.',
  'duplicate-id': 'Another mutant uses this id.',
  unreadable: 'The mutant file is not readable JSON.', 'not-an-object': 'The mutant file is not a JSON object.',
  'not-a-file': 'The mutant entry is not a regular file.', 'too-large': 'The mutant file is too large.',
  'no-omits': 'The mutant omits no unit.',
  'unknown-unit': 'The mutant omits a unit this contract\'s review does not have.',
  'no-files': 'The mutant changes no file, so it is the original and always survives.',
  'file-not-text': 'Every mutant file must be given as its full text.',
  'escapes-copy': 'A mutant path leaves the workspace copy.',
  'no-change': 'The mutant files equal the work, so nothing is omitted.'
};
function invalid(row, reason, detail) {
  return { ...row, result: 'invalid', reason, message: `${INVALID[reason]}${detail ? ` ${detail}` : ''}`, checks: [] };
}

// Lexical validation, before any copy is made.
function validate(mutant, n, seen, resolveUnit) {
  const id = typeof mutant?.id === 'string' && mutant.id ? mutant.id : `mutant-${n + 1}`;
  const row = { id, omits: ids(mutant?.omits), why: typeof mutant?.why === 'string' ? mutant.why : '' };
  if (mutant?.problem) return invalid(row, mutant.problem);
  if (!MUTANT_ID.test(id)) return invalid(row, 'bad-id');
  if (seen.has(id)) return invalid(row, 'duplicate-id');
  seen.add(id);
  if (!row.omits.length) return invalid(row, 'no-omits');
  const unknown = row.omits.filter(raw => !resolveUnit(raw));
  if (unknown.length) return invalid(row, 'unknown-unit', unknown.join(', '));
  row.omits = [...new Set(row.omits.map(resolveUnit))];
  const files = mutant?.files;
  if (!isObject(files) || !Object.keys(files).length) return invalid(row, 'no-files');
  if (Object.values(files).some(text => typeof text !== 'string')) return invalid(row, 'file-not-text');
  const escaping = Object.keys(files).filter(rel => !relativeInside(rel));
  if (escaping.length) return invalid(row, 'escapes-copy', escaping.join(', '));
  return { row, files };
}

function configuredCopyBytes(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  const fromEnv = Number(process.env.FLEET_DETERMINACY_MAX_COPY_BYTES);
  if (Number.isSafeInteger(fromEnv) && fromEnv >= 0) return fromEnv;
  return DEFAULT_MAX_COPY_BYTES;
}
function configuredMutantTimeout(value) {
  if (Number.isFinite(value) && value > 0) return value;
  const fromEnv = Number(process.env.FLEET_DETERMINACY_MUTANT_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_MUTANT_TIMEOUT_MS;
}

// Logical size of the tree, not following symlinks and not counting a target
// outside the workspace.
function measureTree(root) {
  let logical = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) logical += fs.lstatSync(target).size;
      else if (entry.isDirectory()) stack.push(target);
      else logical += fs.lstatSync(target).size;
    }
  }
  return logical;
}

function linkTree(source, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else if (entry.isDirectory()) linkTree(from, to);
    else if (entry.isFile()) fs.linkSync(from, to);
    else fs.copyFileSync(from, to);
  }
}

function tryReflink(source, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  let result;
  try { result = spawnSync('cp', ['-a', '--reflink=always', '--', source, dest], { stdio: 'ignore' }); }
  catch { return false; }
  if (result && result.status === 0 && fs.existsSync(dest)) return true;
  fs.rmSync(dest, { recursive: true, force: true });
  return false;
}

// A throwaway copy under the OS temp directory. Symlinks are copied as they
// are. Hardlink and reflink share the file bytes; a materialized copy above
// the configured limit is refused and removed instead of being written.
function makeCopy(workspace, tmpdir, { maxCopyBytes = DEFAULT_MAX_COPY_BYTES, copy = 'auto' } = {}) {
  const limit = configuredCopyBytes(maxCopyBytes);
  const mode = copy === 'copy' || copy === 'hardlink' ? copy : 'auto';
  const logical = measureTree(workspace);
  const parent = fs.mkdtempSync(path.join(tmpdir, 'fleet-v5-mutant-'));
  const root = path.join(parent, 'work');
  const discard = () => fs.rmSync(parent, { recursive: true, force: true });
  const limitError = () => Object.assign(new Error('Throwaway copy exceeds the configured byte limit.'), { code: 'copy-byte-limit', logical, maxCopyBytes: limit });
  try {
    if (mode !== 'copy') {
      try {
        linkTree(workspace, root);
        return { parent, root, method: 'hardlink', logical, charged: 0, maxCopyBytes: limit };
      } catch (cause) {
        fs.rmSync(root, { recursive: true, force: true });
        if (mode === 'hardlink' || !LINK_MISS.has(cause?.code)) throw cause;
      }
    }
    if (logical > limit) throw limitError();
    if (mode !== 'copy' && tryReflink(workspace, root)) return { parent, root, method: 'reflink', logical, charged: 0, maxCopyBytes: limit };
    fs.rmSync(root, { recursive: true, force: true });
    fs.cpSync(workspace, root, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    return { parent, root, method: 'copy', logical, charged: logical, maxCopyBytes: limit };
  } catch (cause) {
    discard();
    throw cause;
  }
}

// Write the mutant's files into the copy: 'escapes-copy' when a path reaches
// outside through a symlink, 'no-change' when every file already has that text.
function writeMutant(root, files) {
  const real = fs.realpathSync(root);
  let changed = 0;
  for (const [rel, text] of Object.entries(files)) {
    const target = path.join(root, relativeInside(rel));
    let ancestor = path.dirname(target);
    while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
    const where = fs.realpathSync(ancestor);
    if (where !== real && !where.startsWith(real + path.sep)) return 'escapes-copy';
    let current = null;
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile()) return 'escapes-copy';
      current = fs.readFileSync(target, 'utf8');
    } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
    if (current === text) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A hardlink shares the workspace inode. Replace the link, then write,
    // so the lead workspace keeps its bytes.
    try {
      const stat = fs.lstatSync(target);
      if (stat.isFile() && stat.nlink > 1) fs.unlinkSync(target);
    } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
    fs.writeFileSync(target, text);
    changed++;
  }
  return changed ? null : 'no-change';
}

// A check that timed out, was killed or could not start is not_run.
function checkStatus(result) {
  if (!result || result.timedOut || result.error || result.exitCode === null || result.exitCode === undefined) return 'not_run';
  return result.status === 'passed' && result.exitCode === 0 ? 'passed' : 'failed';
}

async function runIn(workspace, files, checks, { runChecks, tmpdir, env, maxCopyBytes, copy }) {
  let made;
  try { made = makeCopy(workspace, tmpdir, { maxCopyBytes, copy }); }
  catch (cause) { return { error: cause?.code === 'copy-byte-limit' ? 'copy-byte-limit' : 'copy-failed' }; }
  try {
    if (files) {
      const problem = writeMutant(made.root, files);
      if (problem) return { problem };
    }
    const results = await runChecks(checks, { cwd: made.root, env });
    const rows = checks.map((check, index) => ({ id: check.id, status: checkStatus(results?.[index]) }));
    return { checks: rows };
  } finally { fs.rmSync(made.parent, { recursive: true, force: true }); }
}

function notRun(reason, extra = {}) {
  return { schema: SCHEMA, status: 'not-run', reason, control: null, rows: [], survivors: [], underdetermined: [],
    undeterminable: [], unexercised: [], ...extra };
}

/**
 * runDeterminacy({workspace, review, checks, mutants, runChecks, tmpdir?, env?})
 * -> {schema, status, reason?, control, rows, survivors, underdetermined,
 * undeterminable, unexercised}. status is determinate when every mutant run is
 * observed, underdetermined when one survives, and not-run (with a reason)
 * when nothing could be judged. checks are Fleet verification checks; only
 * those with a command run, with Fleet's own runner and timeouts.
 */
async function runDeterminacy({ workspace, review, checks, mutants, runChecks, tmpdir = os.tmpdir(), env = { ...process.env }, maxCopyBytes, copy } = {}) {
  if (typeof workspace !== 'string' || !workspace) return notRun('no-workspace');
  try { if (!fs.statSync(workspace).isDirectory()) return notRun('no-workspace'); }
  catch { return notRun('no-workspace'); }
  const runnable = list(checks).filter(check => isObject(check) && typeof check.command === 'string' && check.command);
  const checked = checkedUnits(review);
  const options = { runChecks, tmpdir, env, maxCopyBytes, copy };
  if (!runnable.length) return notRun('no-checks', { unexercised: checked });

  const control = await runIn(workspace, null, runnable, options);
  if (control.error) return notRun(control.error, { unexercised: checked });
  const controlView = { allPassed: control.checks.every(check => check.status === 'passed'), checks: control.checks };
  if (!controlView.allPassed) return notRun('control-failed', { control: controlView, unexercised: checked });

  const coverage = coverageOf(review);
  const resolveUnit = unitResolver(review);
  const byId = new Map(runnable.map(check => [String(check.id), check]));
  const seen = new Set();
  const rows = [];
  const exercised = new Set();
  const undeterminable = new Set();
  for (const [n, mutant] of list(mutants).entries()) {
    const valid = validate(mutant, n, seen, resolveUnit);
    if (!valid.row) { rows.push(valid); continue; }
    const { row, files } = valid;
    const covering = [...new Set(row.omits.flatMap(id => coverage.get(id) || []))].filter(id => byId.has(id));
    const uncovered = row.omits.filter(id => !(coverage.get(id) || []).some(check => byId.has(check)));
    for (const id of uncovered) undeterminable.add(id);
    if (uncovered.length) row.uncovered = uncovered;
    if (!covering.length) {
      for (const id of row.omits) exercised.add(id);
      rows.push({ ...row, result: 'undeterminable', reason: 'no-covering-check', message: 'No check with a command covers the omitted units.', checks: [] });
      continue;
    }
    const run = await runIn(workspace, files, runnable.filter(check => covering.includes(String(check.id))), options);
    if (run.problem) { rows.push(invalid(row, run.problem)); continue; }
    for (const id of row.omits) exercised.add(id);
    if (run.error) { rows.push({ ...row, result: 'not-run', reason: run.error, checks: [] }); continue; }
    const result = run.checks.some(check => check.status === 'failed') ? 'observed'
      : run.checks.every(check => check.status === 'passed') ? 'survived' : 'not-run';
    rows.push({ ...row, result, ...(result === 'not-run' ? { reason: 'check-not-run' } : {}), checks: run.checks });
  }
  const survivors = rows.filter(row => row.result === 'survived');
  const underdetermined = [...new Set(survivors.flatMap(row => row.omits))];
  const ran = rows.filter(row => ['observed', 'survived'].includes(row.result));
  const status = survivors.length ? 'underdetermined' : rows.some(row => row.result === 'not-run') ? 'not-run'
    : ran.length ? 'determinate' : 'not-run';
  const reason = status !== 'not-run' ? null : rows.some(row => row.result === 'not-run') ? 'check-not-run'
    : list(mutants).length ? 'no-runnable-mutant' : 'no-mutants';
  return { schema: SCHEMA, status, ...(reason ? { reason } : {}), control: controlView, rows,
    survivors: survivors.map(row => row.id), underdetermined, undeterminable: [...undeterminable],
    unexercised: checked.filter(id => !exercised.has(id)) };
}

/**
 * weakCheckEvents(result, at) -> one weak-check review event per surviving
 * mutant and covering check that passed: resolves names the omitted units.
 */
function stableDigest(value) {
  if (Array.isArray(value)) return `[${value.map(stableDigest).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableDigest(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function runnableChecks(checks) {
  return list(checks).filter(check => isObject(check) && typeof check.command === 'string' && check.command);
}

/**
 * gateDigest({checks, taskText, inputs}) -> sha256 of the completion
 * commands, the task text and the input id/reference pairs. Workspace bytes
 * are not part of the digest: an empty or omitted mutant does not depend on
 * them, so resubmit, amend and rework reuse the result when this is unchanged.
 */
function gateDigest({ checks, taskText, inputs } = {}) {
  const body = {
    checks: runnableChecks(checks).map(check => ({
      id: String(check.id),
      command: check.command,
      timeoutSeconds: Number.isFinite(check.timeoutSeconds) ? check.timeoutSeconds : null
    })),
    taskText: typeof taskText === 'string' ? taskText : '',
    inputs: list(inputs).filter(isObject).map(input => ({
      id: typeof input.id === 'string' ? input.id : '',
      reference: typeof input.reference === 'string' ? input.reference : ''
    }))
  };
  return crypto.createHash('sha256').update(stableDigest(body)).digest('hex');
}

function absenceNotRun(reason, { digest, checks, taskText = '', inputs = [] } = {}) {
  const id = typeof digest === 'string' && digest ? digest : gateDigest({ checks, taskText, inputs });
  const rows = runnableChecks(checks).map(check => ({ id: String(check.id), status: 'not-run', reason, mutants: [] }));
  return { schema: GATE_SCHEMA, digest: id, status: rows.length ? 'not-run' : 'passed', ...(rows.length ? { reason } : {}),
    checks: rows, durationMs: 0, copy: { method: null, logical: 0, charged: 0, refused: reason } };
}

function storedGate(run, at) {
  return {
    schema: GATE_SCHEMA,
    digest: run.digest,
    at: at || null,
    durationMs: Number.isFinite(run.durationMs) ? run.durationMs : 0,
    copy: run.copy || null,
    run: { status: run.status, ...(run.reason ? { reason: run.reason } : {}), checks: Array.isArray(run.checks) ? run.checks : [] }
  };
}

function mutantStatus(result) {
  if (!result || result.timedOut) return { result: 'not-run', reason: 'mutant-timeout' };
  if (result.error || result.exitCode === null || result.exitCode === undefined) return { result: 'not-run', reason: 'check-not-run' };
  if (result.status === 'passed' && result.exitCode === 0) return { result: 'survived' };
  return { result: 'observed' };
}

async function runCapped(cwd, checks, { runChecks, env, mutantTimeoutMs }) {
  const timeoutMs = configuredMutantTimeout(mutantTimeoutMs);
  const capped = checks.map(check => ({
    ...check,
    timeoutSeconds: Math.min(Number(check.timeoutSeconds) > 0 ? Number(check.timeoutSeconds) : 600, timeoutMs / 1000)
  }));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs + 500);
  try {
    const results = await runChecks(capped, { cwd, env, signal: controller.signal });
    if (!results) return checks.map(check => ({ id: String(check.id), result: 'not-run', reason: 'mutant-timeout' }));
    return checks.map((check, index) => ({ id: String(check.id), ...mutantStatus(results[index]) }));
  } finally { clearTimeout(timer); }
}

function summarizeAbsence(id, mutants) {
  const survived = mutants.find(row => row.result === 'survived');
  if (survived) return { id, status: 'failed', mutant: survived.id, mutants };
  const missed = mutants.find(row => row.result !== 'observed');
  if (missed) return { id, status: 'not-run', reason: missed.reason || 'not-run', mutants };
  return { id, status: 'passed', mutants };
}

/**
 * runAbsenceGate({workspace, checks, taskText, inputs, runChecks, tmpdir?,
 * env?, maxCopyBytes?, mutantTimeoutMs?, copy?}) -> whether each completion
 * command still passes when the workspace is empty and when it is omitted.
 * A check passes only when both mutants are observed (the command fails).
 * A command that exits 0 on either mutant fails the gate; mutant names the
 * first survivor (empty, then omitted). Create the empty mutant directly:
 * copying and deleting the source bytes adds no absence evidence. Content
 * mutants retain their configured copy budget. Every workspace is removed.
 */
async function runAbsenceGate({ workspace, checks, taskText = '', inputs = [], runChecks, tmpdir = os.tmpdir(), env = { ...process.env }, maxCopyBytes, mutantTimeoutMs, copy = 'auto' } = {}) {
  const started = performance.now();
  const digest = gateDigest({ checks, taskText, inputs });
  const runnable = runnableChecks(checks);
  const finish = run => ({ ...run, durationMs: Math.round(performance.now() - started) });
  if (!runnable.length) return finish(absenceNotRun('no-checks', { digest, checks, taskText, inputs }));
  if (typeof workspace !== 'string' || !workspace) return finish(absenceNotRun('no-workspace', { digest, checks, taskText, inputs }));
  try { if (!fs.statSync(workspace).isDirectory()) return finish(absenceNotRun('no-workspace', { digest, checks, taskText, inputs })); }
  catch { return finish(absenceNotRun('no-workspace', { digest, checks, taskText, inputs })); }
  if (typeof runChecks !== 'function') return finish(absenceNotRun('not-run', { digest, checks, taskText, inputs }));
  const options = { runChecks, tmpdir, env, maxCopyBytes, mutantTimeoutMs, copy };
  const byId = new Map(runnable.map(check => [String(check.id), []]));
  let copyInfo = { method: null, logical: 0, charged: 0, maxCopyBytes: configuredCopyBytes(maxCopyBytes), refused: null };
  let made;
  try {
    const parent = fs.mkdtempSync(path.join(tmpdir, 'fleet-v5-mutant-'));
    const root = path.join(parent, 'work');
    try { fs.mkdirSync(root); }
    catch (cause) { fs.rmSync(parent, { recursive: true, force: true }); throw cause; }
    made = { parent, root, method: 'empty', logical: 0, charged: 0, maxCopyBytes: configuredCopyBytes(maxCopyBytes) };
  }
  catch (cause) {
    const reason = cause?.code === 'copy-byte-limit' ? 'copy-byte-limit' : 'copy-failed';
    copyInfo = { method: null, logical: Number.isFinite(cause?.logical) ? cause.logical : 0, charged: 0,
      maxCopyBytes: configuredCopyBytes(maxCopyBytes), refused: reason };
    const rows = runnable.map(check => ({ id: String(check.id), status: 'not-run', reason, mutants: [{ id: 'empty', result: 'not-run', reason }] }));
    return finish({ schema: GATE_SCHEMA, digest, status: 'not-run', reason, checks: rows, copy: copyInfo });
  }
  try {
    copyInfo = { method: made.method, logical: made.logical, charged: made.charged, maxCopyBytes: made.maxCopyBytes, refused: null };
    for (const row of await runCapped(made.root, runnable, options)) byId.get(row.id).push({ id: 'empty', result: row.result, ...(row.reason ? { reason: row.reason } : {}) });
  } finally { await fs.promises.rm(made.parent, { recursive: true, force: true }).catch(() => {}); }
  const omittedParent = fs.mkdtempSync(path.join(tmpdir, 'fleet-v5-mutant-'));
  const omittedRoot = path.join(omittedParent, 'work');
  fs.mkdirSync(omittedRoot);
  try {
    for (const row of await runCapped(omittedRoot, runnable, options)) byId.get(row.id).push({ id: 'omitted', result: row.result, ...(row.reason ? { reason: row.reason } : {}) });
  } finally { await fs.promises.rm(omittedParent, { recursive: true, force: true }).catch(() => {}); }
  const rows = runnable.map(check => summarizeAbsence(String(check.id), byId.get(String(check.id))));
  const status = rows.every(row => row.status === 'passed') ? 'passed' : rows.some(row => row.status === 'failed') ? 'failed' : 'not-run';
  const reason = status === 'failed' ? 'weak-check' : status === 'not-run' ? (rows.find(row => row.reason)?.reason || 'not-run') : null;
  return finish({ schema: GATE_SCHEMA, digest, status, ...(reason ? { reason } : {}), checks: rows, copy: copyInfo });
}

/**
 * projectGate({gate, checks, waivers, digest}) -> the inspect rows for the
 * current check set: passed, failed with the surviving mutant, waived with
 * the recorded reason, or not-run with a reason.
 */
function projectGate({ gate, checks, waivers, digest } = {}) {
  const raw = new Map(list(gate?.run?.checks).map(row => [String(row.id), row]));
  return runnableChecks(checks).map(check => {
    const id = String(check.id);
    const waiver = list(waivers).find(row => row && row.checkId === id && row.digest === digest && typeof row.reason === 'string' && row.reason.trim());
    if (waiver) return { id, status: 'waived', reason: waiver.reason.trim() };
    if (!gate || gate.digest !== digest || !gate.run?.status) {
      const reason = gate?.digest && digest && gate.digest !== digest ? 'stale-digest' : (gate?.run?.reason || 'not-run');
      return { id, status: 'not-run', reason };
    }
    const row = raw.get(id);
    if (!row) return { id, status: 'not-run', reason: 'not-run' };
    if (row.status === 'passed') return { id, status: 'passed' };
    if (row.status === 'failed') return { id, status: 'failed', mutant: typeof row.mutant === 'string' ? row.mutant : 'empty' };
    return { id, status: 'not-run', reason: row.reason || 'not-run' };
  });
}

function weakCheckEvents(result, at) {
  return list(result?.rows).filter(row => row.result === 'survived').flatMap(row => row.checks
    .filter(check => check.status === 'passed')
    .map(check => ({ type: 'weak-check', mutantId: row.id, checkId: check.id, resolves: [...row.omits], at })));
}

module.exports = Object.freeze({
  SCHEMA, GATE_SCHEMA, MUTANT_DIR, DEFAULT_MAX_COPY_BYTES, DEFAULT_MUTANT_TIMEOUT_MS,
  runDeterminacy, notRun, readWorkerMutants, workerSection, weakCheckEvents, checkedUnits,
  measureTree, gateDigest, runAbsenceGate, absenceNotRun, storedGate, projectGate,
  configuredCopyBytes, configuredMutantTimeout
});

// The Doctor's permanent fix route (server/lib/doctor-fix-route.mjs). Owner, 2026-12-16, TEHarness lead "Doctor
// fixes": "make sure everytime the doctor launches, that the problems and the fixes go through the github repo gates
// etc and become permanent real fixes, no gimmicky fixes". Before this change the Doctor's only answers to a problem
// were recovery actions (cancel, cooldown, re-probe, restart): nothing reached a repository and no fix was tracked.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFixRouteLines,
  createDoctorFixRoute,
  FIX_ROUTE_ALERT,
  normalizeFixRouteRepo,
  problemKey,
  problemMarker,
  readReleaseSource,
  releaseDigest,
} from '../server/lib/doctor-fix-route.mjs';
import { buildDoctorEscalationPrompt, createDoctorEngine } from '../server/lib/doctor-engine.mjs';

const REPO = 'owner/teharness-source';
const MAIN_COMMIT = 'a'.repeat(40);
const T0 = Date.UTC(2026, 11, 16, 12);
const HOUR = 60 * 60 * 1000;
const PROTECTED = {
  required_status_checks: { strict: true, contexts: ['gates'] },
  required_pull_request_reviews: { required_approving_review_count: 0 },
  enforce_admins: { enabled: true },
  allow_force_pushes: { enabled: false },
};

/** A fake gh: answers like the GitHub CLI, records every call and the most calls ever in flight at once. */
function fakeGh({ repo = { private: true, default_branch: 'main' }, protection = PROTECTED, existing = [], onMain = [MAIN_COMMIT],
  compare = 'ahead' } = {}) {
  const calls = [];
  let next = 41;
  let active = 0;
  const stats = { maxActive: 0 };
  const issues = new Map(existing.map((i) => [i.number, { ...i }]));
  let failing = null;
  const answer = (args) => {
    const [cmd, sub] = args;
    if (failing && failing.test(args.join(' '))) throw Object.assign(new Error('gh: HTTP 502 Bad Gateway'), { stderr: 'HTTP 502: Bad Gateway' });
    if (cmd === 'api' && /\/protection$/.test(sub)) {
      if (!protection) throw Object.assign(new Error('gh: Branch not protected (HTTP 404)'), { stderr: 'Branch not protected (HTTP 404)' });
      return JSON.stringify(protection);
    }
    if (cmd === 'api' && /\/compare\//.test(sub)) {
      const commit = sub.split('/compare/')[1].split('...')[0];
      if (!onMain.includes(commit)) throw Object.assign(new Error('gh: No commit found for SHA (HTTP 404)'), { stderr: 'No commit found for SHA (HTTP 404)' });
      return JSON.stringify({ status: compare });
    }
    if (cmd === 'api') return JSON.stringify(repo);
    if (cmd === 'label') return '';
    if (cmd === 'issue' && sub === 'list') {
      return JSON.stringify([...issues.values()].map((i) => ({ number: i.number, url: i.url, state: i.state, body: i.body, closedAt: i.closedAt || null })));
    }
    if (cmd === 'issue' && sub === 'create') {
      const n = next++;
      issues.set(n, { number: n, url: `https://github.com/${REPO}/issues/${n}`, state: 'OPEN', body: args[args.indexOf('--body') + 1] });
      return `https://github.com/${REPO}/issues/${n}\n`;
    }
    const issue = issues.get(Number(args[2]));
    if (cmd === 'issue' && sub === 'view') return JSON.stringify({ state: issue.state, closedAt: issue.closedAt || null });
    if (cmd === 'issue' && sub === 'reopen') { issue.state = 'OPEN'; issue.closedAt = null; return ''; }
    if (cmd === 'issue' && sub === 'comment') return `https://github.com/${REPO}/issues/${args[2]}#issuecomment-1\n`;
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  const run = async (args) => {
    calls.push(args);
    active += 1;
    stats.maxActive = Math.max(stats.maxActive, active);
    try {
      await new Promise((resolve) => setImmediate(resolve));   // a real gh call yields: overlapping calls would show
      return answer(args);
    } finally {
      active -= 1;
    }
  };
  const close = (n, closedAt) => { const i = issues.get(n); i.state = 'CLOSED'; i.closedAt = new Date(closedAt).toISOString(); };
  const count = (cmd, sub) => calls.filter((c) => c[0] === cmd && (!sub || c[1] === sub)).length;
  return { run, calls, issues, stats, close, count, onMain, setCompare: (v) => { compare = v; }, fail: (pattern) => { failing = pattern; } };
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Write a release's source record as .canonical/release.py does. */
async function writeSource(root, { repository = REPO, commit = MAIN_COMMIT, builtAt = new Date(T0 - 2 * HOUR).toISOString() } = {}) {
  const { digest, files } = await releaseDigest(root);
  fs.writeFileSync(path.join(root, '.release-source.json'), JSON.stringify({ repository, commit, builtAt, digest, files }));
}

/** A release folder built from REPO (or as given), 2 hours before T0. */
async function release(t, source = {}) {
  const root = tempDir(t, 'doctor-release-');
  fs.mkdirSync(path.join(root, 'server/lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server/lib/a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await writeSource(root, source);
  return root;
}

function route({ gh, repo = REPO, root = null, clock = { now: T0 }, ledger = {} }) {
  const journal = [];
  const board = [];
  const settings = { repo };
  const fr = createDoctorFixRoute({
    getRepo: () => settings.repo,
    runGh: gh?.run ?? null,
    releaseRoot: root,
    getLedger: () => ledger,
    nowMsFn: () => clock.now,
    hostLabel: 'test-host',
    onJournal: (summary) => journal.push(summary),
    onBoardNote: (note) => board.push(note),
  });
  return { fr, journal, board, ledger, clock, settings };
}

test('problem keys name a problem class, never a lead, ask, worker or contract', () => {
  assert.equal(problemKey('STALLED_LEAD:lead-abc123@400s_silent'), 'STALLED_LEAD');
  assert.equal(problemKey('STALLED_LEAD:lead-def456@900s_silent'), 'STALLED_LEAD');
  assert.equal(problemKey('UNRESOLVED_ASK_STALE:lead-api:ask_1'), 'UNRESOLVED_ASK_STALE', 'alphabetic lead ids are instances too');
  assert.equal(problemKey('UNRESOLVED_ASK_STALE:lead-decade:ask_2'), 'UNRESOLVED_ASK_STALE');
  assert.equal(problemKey('STORE_ERROR:disk full'), 'STORE_ERROR');
  assert.equal(problemKey('FLEET_CONTRACT_UNRECOVERED:fc_9a8b@timeout'), 'FLEET_CONTRACT_UNRECOVERED');
  assert.equal(problemKey('DRIVER_UNHEALTHY:claude'), 'DRIVER_UNHEALTHY:claude');
  assert.equal(problemKey('DRIVER_UNHEALTHY:codex'), 'DRIVER_UNHEALTHY:codex');
  assert.equal(problemKey('PROVIDER_EXHAUSTED:no_healthy_local_cli'), 'PROVIDER_EXHAUSTED:no_healthy_local_cli');
  assert.equal(problemKey(`${FIX_ROUTE_ALERT}:main-unprotected`), `${FIX_ROUTE_ALERT}:main-unprotected`);
  assert.equal(problemMarker('STALLED_LEAD'), '<!-- teharness-doctor-problem:STALLED_LEAD -->');
  assert.equal(normalizeFixRouteRepo(' owner/name '), 'owner/name');
  assert.equal(normalizeFixRouteRepo(''), '');
  assert.equal(normalizeFixRouteRepo('OFF'), 'off');
  for (const bad of ['owner', 'owner/name/x', '../x', 'owner/..', 'a b/c', 'owner/na;me', '-R/x', '--help/foo']) {
    assert.equal(normalizeFixRouteRepo(bad), null, bad);
  }
});

test('the release digest covers every file, its kind and path, and nothing generated at runtime', async (t) => {
  const root = await release(t);
  const src = await readReleaseSource(root);
  assert.equal(src.present, true);
  assert.equal(src.matches, true);
  assert.equal(src.repository, REPO);
  // the same value by hand: "<kind> <blob id> <path>" per file, sorted by path
  const blob = (b) => crypto.createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
  const lines = [['exec', blob(Buffer.from('#!/bin/sh\n')), 'run.sh'], ['file', blob(Buffer.from('export const a = 1;\n')), 'server/lib/a.mjs']];
  const expected = crypto.createHash('sha256').update(lines.map((l) => `${l.join(' ')}\n`).join('')).digest('hex');
  assert.deepEqual(await releaseDigest(root), { digest: expected, files: 2 });
  fs.mkdirSync(path.join(root, 'server/__pycache__'));
  fs.writeFileSync(path.join(root, 'server/__pycache__/x.cpython-312.pyc'), 'generated');
  assert.equal((await readReleaseSource(root)).matches, true, '__pycache__ written by the running hub does not count');
  fs.writeFileSync(path.join(root, 'server/lib/a.mjs'), 'export const a = 2; // edited in place\n');
  assert.equal((await readReleaseSource(root)).matches, false, 'an in-place edit of the release is detected');
  assert.equal((await readReleaseSource(tempDir(t, 'doctor-norelease-'))).present, false);
});

test('without a repository, or with the route off, nothing is called, hashed or raised', async (t) => {
  const gh = fakeGh();
  const { fr } = route({ gh, repo: '' });
  await fr.audit({ force: true });
  await fr.observe({ alerts: ['STALLED_LEAD:lead-a@400s'], trigger: 'startup' });
  assert.equal(fr.snapshot().status, 'unconfigured');
  assert.deepEqual(fr.alerts(), []);
  assert.equal(gh.calls.length, 0);
  assert.match(buildFixRouteLines(fr.promptContext([])).join('\n'), /no repository is configured/);

  const off = route({ gh, repo: 'off', root: await release(t) });
  await off.fr.audit({ force: true });
  await off.fr.observe({ alerts: ['STALLED_LEAD:lead-a@400s'], trigger: 'startup' });
  assert.equal(off.fr.snapshot().status, 'unconfigured');
  assert.equal(gh.calls.length, 0);
});

test('a release built from the repository names the route repository when the policy leaves it empty', async (t) => {
  const gh = fakeGh();
  const { fr } = route({ gh, repo: '', root: await release(t) });
  assert.equal(fr.snapshot().repo, REPO);
  await fr.audit({ force: true });
  assert.equal(fr.snapshot().status, 'gated');
});

test('a public repository is refused: problems carry host details and are never filed there', async (t) => {
  const gh = fakeGh({ repo: { private: false, default_branch: 'main' } });
  const { fr } = route({ gh, root: await release(t) });
  await fr.audit({ force: true });
  assert.equal(fr.snapshot().status, 'repo-public');
  assert.deepEqual(fr.alerts(), [`${FIX_ROUTE_ALERT}:repo-public`]);
  await fr.observe({ alerts: ['STALLED_LEAD:lead-a@400s'], trigger: 'startup' });
  assert.equal(gh.count('issue'), 0);
});

test('the route status shows what is wrong with the repository and with the running release', async (t) => {
  const check = async (options, root) => {
    const r = route({ gh: options.gh ?? fakeGh(options), root });
    await r.fr.audit({ force: true });
    const snap = r.fr.snapshot();
    return { status: snap.status, detail: snap.detail, alerts: r.fr.alerts(), lines: buildFixRouteLines(r.fr.promptContext([])) };
  };
  const good = await check({}, await release(t));
  assert.deepEqual([good.status, good.alerts], ['gated', []]);
  assert.match(good.detail, /required checks: gates/);

  const unprotected = await check({ protection: null }, await release(t));
  assert.deepEqual([unprotected.status, unprotected.alerts], ['main-unprotected', [`${FIX_ROUTE_ALERT}:main-unprotected`]]);
  assert.match(unprotected.detail, /no branch protection/);

  const weak = await check({ protection: { ...PROTECTED, enforce_admins: { enabled: false } } }, await release(t));
  assert.equal(weak.status, 'main-unprotected');
  assert.match(weak.detail, /admins can bypass/);

  const noGh = await check({ gh: { run: null } }, await release(t));
  assert.deepEqual([noGh.status, noGh.alerts], ['gh-unavailable', [`${FIX_ROUTE_ALERT}:gh-unavailable`]]);

  // the release's own record counts even when GitHub cannot be reached
  const noGhLane = await check({ gh: { run: null } }, tempDir(t, 'doctor-lane-'));
  assert.deepEqual(noGhLane.alerts, [`${FIX_ROUTE_ALERT}:gh-unavailable`, `${FIX_ROUTE_ALERT}:release-not-from-main`]);

  const lane = await check({}, tempDir(t, 'doctor-lane-'));
  assert.deepEqual([lane.status, lane.alerts], ['release-not-from-main', [`${FIX_ROUTE_ALERT}:release-not-from-main`]]);
  assert.match(lane.lines[0], /Route status: release-not-from-main/, 'the escalated Doctor is told, not shown "gated"');

  const other = await check({}, await release(t, { repository: 'someone/else' }));
  assert.equal(other.status, 'release-from-another-repository');

  const edited = await release(t);
  fs.writeFileSync(path.join(edited, 'server/lib/a.mjs'), 'hot patch\n');
  const hot = await check({}, edited);
  assert.deepEqual([hot.status, hot.alerts], ['release-changed-after-build', [`${FIX_ROUTE_ALERT}:release-changed-after-build`]]);

  const branch = await check({}, await release(t, { commit: 'b'.repeat(40) }));
  assert.equal(branch.status, 'release-not-from-main');
  assert.match(branch.detail, /bbbbbbbbbbbb is not in owner\/teharness-source/);

  const diverged = await check({ onMain: ['c'.repeat(40)], compare: 'diverged' }, await release(t, { commit: 'c'.repeat(40) }));
  assert.equal(diverged.status, 'release-not-from-main');
  assert.match(diverged.detail, /is not on main \(diverged\)/);

  const both = await check({ protection: null }, tempDir(t, 'doctor-lane-'));
  assert.equal(both.status, 'main-unprotected');
  assert.deepEqual(both.alerts, [`${FIX_ROUTE_ALERT}:main-unprotected`, `${FIX_ROUTE_ALERT}:release-not-from-main`]);
});

test('a request during a running audit of the same repository joins it instead of queueing another', async (t) => {
  const gh = fakeGh();
  const { fr } = route({ gh, root: await release(t) });
  const first = fr.audit({ force: true });
  await new Promise((resolve) => setImmediate(resolve));   // the first audit has started
  const joined = [fr.audit(), fr.audit({ force: true })];
  await Promise.all([first, ...joined]);
  assert.equal(gh.count('api'), 3, 'one audit: repository, protection, release commit');
});

test('GitHub not answering is retried within minutes and never confirms an unverified release', async (t) => {
  const gh = fakeGh();
  const { fr, clock } = route({ gh, root: await release(t, { commit: 'c'.repeat(40) }) });
  gh.onMain.push('c'.repeat(40));
  gh.fail(/\/compare\//);
  await fr.audit({ force: true });
  assert.equal(fr.snapshot().status, 'release-unverified');
  assert.match(fr.snapshot().detail, /could not confirm release commit cccccccccccc/);
  assert.deepEqual(fr.alerts(), [], 'one unanswered call is not an alert');
  gh.fail(null);
  // an alert raised before the retry is not filed once the retry finds the route fine
  await fr.observe({ alerts: [`${FIX_ROUTE_ALERT}:repo-unreachable`], trigger: 'watchdog' });
  assert.equal(gh.count('issue', 'create'), 0);
  clock.now += 6 * 60 * 1000;
  await fr.audit();
  assert.equal(fr.snapshot().status, 'gated', 'retried after five minutes, not an hour');
  gh.fail(/\/compare\//);
  clock.now += 61 * 60 * 1000;
  await fr.audit();
  assert.equal(fr.snapshot().status, 'gated', 'a commit once confirmed on main stays confirmed');
});

test('every gh call of the route runs one at a time, and an audit sees the repository as it is when it starts', async (t) => {
  const gh = fakeGh();
  const { fr, settings } = route({ gh, root: await release(t) });
  const filing = fr.observe({ alerts: ['STALLED_LEAD:lead-a@400s', 'DRIVER_UNHEALTHY:claude', 'DRIVER_UNHEALTHY:codex'], trigger: 'startup' });
  const audit = fr.audit({ force: true });
  await Promise.all([filing, audit, fr.recordDiagnosis({ alerts: ['STALLED_LEAD:x'], text: 'Root cause: y.' })]);
  assert.equal(gh.stats.maxActive, 1);
  assert.equal(gh.count('issue', 'create'), 3);

  settings.repo = 'owner/typo';
  const first = fr.audit({ force: true });
  settings.repo = REPO;
  const second = fr.audit({ force: true });
  await Promise.all([first, second]);
  assert.equal(fr.snapshot().repo, REPO);
  assert.equal(fr.snapshot().status, 'gated');
  assert.ok(!gh.calls.some((c) => c.join(' ').includes('owner/typo')), 'the queued audit ran for the repository it found when it started');
});

test('each problem class gets one issue, a daily comment while it persists, and a reopen only once its fix is running', async (t) => {
  const gh = fakeGh();
  const root = await release(t);   // built 2 hours before T0
  const { fr, ledger, clock, journal, board } = route({ gh, root });
  await fr.observe({ alerts: ['STALLED_LEAD:lead-a@400s', 'STALLED_LEAD:lead-b@900s', 'DRIVER_UNHEALTHY:claude'],
    remediations: ['[lead-doctor] Cleared silent stalled run on lead lead-a'], trigger: 'startup' });
  assert.equal(gh.count('issue', 'create'), 2, 'two problem classes, two issues');
  assert.equal(gh.count('issue', 'list'), 1, 'labelled issues listed once per pass');
  assert.ok(!gh.calls.some((c) => c.includes('--search')), 'GitHub search is not relied on');
  const stalled = ledger.problems.STALLED_LEAD;
  assert.equal(stalled.number, 41);
  const body = gh.issues.get(41).body;
  assert.match(body, /teharness-doctor-problem:STALLED_LEAD/);
  assert.match(body, /recovery, not a fix/);
  assert.match(body, /Fixes #<this issue>/);
  assert.match(body, /release from merged main/);
  assert.ok(journal.some((j) => /Problem STALLED_LEAD filed in owner\/teharness-source as #41/.test(j)));
  assert.ok(board.some((n) => /merged pull request/.test(n.text)));

  // a second class under the same code is its own problem
  await fr.observe({ alerts: ['DRIVER_UNHEALTHY:claude', 'DRIVER_UNHEALTHY:codex'], trigger: 'watchdog' });
  assert.equal(gh.count('issue', 'create'), 3);

  // persisting: counted on every pass, no GitHub call within the hour
  const before = gh.calls.length;
  for (let i = 0; i < 4; i++) {
    clock.now += 15_000;
    await fr.observe({ alerts: ['STALLED_LEAD:lead-c@400s'], trigger: 'watchdog' });
  }
  assert.equal(gh.calls.length, before);
  assert.equal(stalled.count, 5);

  // a day later, still there: one daily comment
  clock.now = T0 + 25 * HOUR;
  await fr.observe({ alerts: ['STALLED_LEAD:lead-d@400s'], trigger: 'watchdog' });
  assert.equal(gh.count('issue', 'comment'), 1);

  // a merged fix closes #41, but this hub still runs the release built before it (main is ahead of it): the problem
  // waits for the fix, with one comment, although the audit found the closure before the Doctor saw the problem again
  gh.close(41, T0 + 26 * HOUR);
  clock.now = T0 + 27 * HOUR;
  await fr.audit({ force: true });
  assert.equal(stalled.state, 'awaiting-release');
  await fr.observe({ alerts: ['STALLED_LEAD:lead-e@400s'], trigger: 'watchdog' });
  await fr.observe({ alerts: ['STALLED_LEAD:lead-e@400s'], trigger: 'watchdog' });
  assert.equal(gh.count('issue', 'reopen'), 0, 'not reopened while the fix is not running here');
  assert.equal(gh.count('issue', 'comment'), 2, 'one comment while it waits for this closure');
  assert.match(gh.calls.filter((c) => c[1] === 'comment').at(-1).at(-1), /the fix is not running here yet/);
  assert.deepEqual(fr.snapshot().openProblems.map((p) => p.key).sort(), ['DRIVER_UNHEALTHY:claude', 'DRIVER_UNHEALTHY:codex']);
  assert.equal(fr.snapshot().awaitingReleaseCount, 1);

  // the hub now runs a release built after the fix, and the problem is back: reopened
  await writeSource(root, { builtAt: new Date(T0 + 28 * HOUR).toISOString(), commit: 'f'.repeat(40) });
  gh.onMain.push('f'.repeat(40));
  clock.now = T0 + 29 * HOUR;
  await fr.audit({ force: true });
  assert.equal(stalled.state, 'closed');
  await fr.observe({ alerts: ['STALLED_LEAD:lead-f@400s'], trigger: 'watchdog' });
  assert.equal(gh.count('issue', 'reopen'), 1);
  const comment = gh.calls.filter((c) => c[0] === 'issue' && c[1] === 'comment').at(-1);
  assert.match(comment.at(-1), /came back after this issue was closed, on a release built after the fix/);
  assert.ok(journal.some((j) => /came back; reopened/.test(j)));
  assert.deepEqual(fr.snapshot().openProblems.map((p) => p.key).sort(), ['DRIVER_UNHEALTHY:claude', 'DRIVER_UNHEALTHY:codex', 'STALLED_LEAD']);
});

test('a hub running the tip of main has every merged fix: a problem seen after its issue closed reopens it', async (t) => {
  const gh = fakeGh({ compare: 'identical' });
  const { fr, ledger, clock } = route({ gh, root: await release(t, { builtAt: new Date(T0 - 1000).toISOString() }) });
  await fr.observe({ alerts: ['STORE_ERROR:disk'], trigger: 'startup' });
  gh.close(41, T0 + 10 * 60 * 1000);   // closed after the build, and main has nothing newer: closed without a fix
  clock.now = T0 + HOUR + 1000;
  await fr.observe({ alerts: ['STORE_ERROR:disk'], trigger: 'watchdog' });
  assert.equal(gh.count('issue', 'reopen'), 1);
  assert.equal(ledger.problems.STORE_ERROR.state, 'open');
});

test('a closure found on the issue itself waits for the fix, with one comment', async (t) => {
  const gh = fakeGh();
  const { fr, ledger, clock } = route({ gh, root: await release(t) });
  await fr.observe({ alerts: ['STORE_ERROR:disk'], trigger: 'startup' });
  clock.now = T0 + 23.5 * HOUR;
  await fr.audit({ force: true });   // still open at this audit
  gh.close(41, T0 + 23.6 * HOUR);
  clock.now = T0 + 24 * HOUR + 1000;   // the daily comment is due; the issue says it was closed since the audit
  await fr.observe({ alerts: ['STORE_ERROR:disk'], trigger: 'watchdog' });
  assert.equal(ledger.problems.STORE_ERROR.state, 'awaiting-release');
  const comment = gh.calls.filter((c) => c[0] === 'issue' && c[1] === 'comment').at(-1);
  assert.match(comment.at(-1), /the fix is not running here yet/);
  clock.now += 2 * HOUR;
  await fr.observe({ alerts: ['STORE_ERROR:disk'], trigger: 'watchdog' });
  assert.equal(gh.count('issue', 'comment'), 1, 'one comment while it waits');
  assert.equal(gh.count('issue', 'reopen'), 0);
});

test('a problem already filed (by an earlier hub or another person) is found by its marker, not filed twice', async (t) => {
  const gh = fakeGh({ existing: [{ number: 7, url: `https://github.com/${REPO}/issues/7`, state: 'OPEN', body: `${problemMarker('STALLED_LEAD')}\nolder report` }] });
  const { fr, ledger } = route({ gh, root: await release(t) });
  await fr.observe({ alerts: ['STALLED_LEAD:lead-x@400s'], trigger: 'startup' });
  assert.equal(gh.count('issue', 'create'), 0);
  assert.equal(ledger.problems.STALLED_LEAD.number, 7);
  assert.equal(gh.count('issue', 'comment'), 1);
});

test('the escalated Doctor is told the route and its issues, and its diagnosis is posted on them', async (t) => {
  const gh = fakeGh();
  const { fr } = route({ gh, root: await release(t) });
  await fr.observe({ alerts: ['STALLED_LEAD:lead-a@400s'], trigger: 'escalation' });
  const prompt = buildDoctorEscalationPrompt({ role: 'lead-doctor', reason: 'test', alerts: ['STALLED_LEAD:lead-a@400s'],
    fixRoute: fr.promptContext(['STALLED_LEAD:lead-a@400s']) });
  assert.match(prompt, /Permanent fix route \(required\).*owner\/teharness-source: STALLED_LEAD #41/);
  assert.match(prompt, /Route status: gated/);
  assert.match(prompt, /regression test that fails before the fix/);
  assert.match(prompt, /do not count a restart, cancel, cooldown or re-probe as a fix/);
  await fr.recordDiagnosis({ alerts: ['STALLED_LEAD:lead-a@400s'], text: 'Root cause: the turn timer ignores tool output.', route: { provider: 'codex', model: 'gpt-x' } });
  const comment = gh.calls.filter((c) => c[0] === 'issue' && c[1] === 'comment').at(-1);
  assert.equal(comment[2], '41');
  assert.match(comment.at(-1), /Diagnosis by an escalated Doctor session \(codex:gpt-x\)/);
  assert.match(comment.at(-1), /Root cause: the turn timer ignores tool output/);
});

function engineFor({ state, gh, root, clock, runs = new Map(), prompts = [] }) {
  return createDoctorEngine({
    getState: () => state,
    teloginsStore: {
      getPublicSnapshot: () => ({ detectedClis: { claude: { installed: true, healthy: true, version: '2.1.334' } },
        accounts: [{ provider: 'claude', enabled: true, health: 'healthy' }] }),
    },
    store: { getHealth: () => ({ healthy: true }) },
    getActiveRuns: () => runs,
    nowMsFn: () => clock.now,
    readHostMemory: () => ({ totalBytes: 32 * 1024 ** 3, availableBytes: 24 * 1024 ** 3 }),
    runGh: gh.run,
    releaseRoot: root,
    runDoctorAgent: async ({ prompt }) => { prompts.push(prompt); return { ok: true, mode: 'live-cli', text: 'Root cause: tool output does not count as activity.' }; },
  });
}

const hungRun = (now) => ({ startedAt: now - 600_000, lastActivityAt: now - 400_000, cancel: () => {} });

test('every Doctor launch audits the route and files what it sees; recovery is reported as recovery, not a fix', async (t) => {
  const clock = { now: T0 };
  const gh = fakeGh();
  const state = { execMode: 'live-cli', doctorPolicy: { fixRouteRepo: REPO }, leads: [{ id: 'lead_hung', asks: [], workers: [] }] };
  const runs = new Map([['lead_hung', hungRun(T0)]]);
  const engine = engineFor({ state, gh, root: await release(t), clock, runs });
  const snap = await engine.runDiagnostics({ trigger: 'startup', forceJournal: true });
  await engine.fixRoute.settled();
  assert.equal(gh.count('api'), 3, 'the launch audited the repository, its branch protection and the release commit');
  assert.equal(gh.count('issue', 'create'), 1);
  assert.equal(state.doctorState.fixRoute.problems.STALLED_LEAD.number, 41);
  const after = engine.getSnapshot();
  assert.equal(after.fixRoute.status, 'gated');
  assert.equal(after.fixRoute.openProblemsCount, 1);
  assert.ok(snap.recentJournal.some((j) => j.details.some((d) => /recovery actions, not fixes: each problem stays open in owner\/teharness-source/.test(d))));

  // the problem persists across watchdog passes a day later: it still reaches the route, and gets its daily comment
  for (const step of [25 * HOUR, 15_000]) {
    clock.now += step;
    runs.set('lead_hung', hungRun(clock.now));
    await engine.runDiagnostics({ trigger: 'watchdog' });
  }
  await engine.fixRoute.settled();
  assert.equal(state.doctorState.fixRoute.problems.STALLED_LEAD.count >= 3, true);
  assert.equal(gh.count('issue', 'comment'), 1, 'one daily comment for a problem that persists');
});

test('a wake is a launch: the route is audited before its checks, its alert counts for the Lead Doctor, and an escalation names the issue', async (t) => {
  const clock = { now: T0 };
  const lane = tempDir(t, 'doctor-lane-');   // a release that was not built from main
  const state = { execMode: 'live-cli', doctorPolicy: { fixRouteRepo: REPO }, leads: [] };
  const plain = engineFor({ state, gh: fakeGh(), root: lane, clock });
  await plain.wake({ reason: 'test' });
  const snap = plain.getSnapshot();
  assert.equal(snap.fixRoute.status, 'release-not-from-main', 'a plain wake waits for the audit');
  assert.ok(snap.activeAlerts.includes(`${FIX_ROUTE_ALERT}:release-not-from-main`));
  const lead = snap.roles.find((r) => r.id === 'lead-doctor');
  assert.ok(lead.alerts.includes(`${FIX_ROUTE_ALERT}:release-not-from-main`));
  assert.equal(lead.status, 'degraded');

  // with auto-heal on (the default) the recovery clears the stalled run before the escalation: the prompt still names
  // the issue, and the diagnosis is still posted on it
  const prompts = [];
  const gh2 = fakeGh();
  const state2 = { execMode: 'live-cli', doctorPolicy: { fixRouteRepo: REPO }, leads: [{ id: 'lead_hung', asks: [], workers: [] }] };
  const runs2 = new Map([['lead_hung', hungRun(T0)]]);
  runs2.get('lead_hung').cancel = () => runs2.delete('lead_hung');
  const escalating = engineFor({ state: state2, gh: gh2, root: await release(t), clock, runs: runs2, prompts });
  await escalating.wake({ reason: 'test', escalate: true });
  await escalating.fixRoute.settled();
  assert.equal(runs2.size, 0, 'the recovery ran');
  assert.match(prompts[0], /STALLED_LEAD #41/);
  assert.match(prompts[0], /Route status: gated/);
  const diagnosis = gh2.calls.filter((c) => c[1] === 'comment').at(-1);
  assert.equal(diagnosis[2], '41');
  assert.match(diagnosis.at(-1), /Root cause: tool output does not count as activity/);
});

test('the repository is set through the Doctor policy, and only a valid owner/name or off is accepted', async () => {
  const state = { execMode: 'preview', leads: [] };
  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore: { getPublicSnapshot: () => ({ detectedClis: {}, accounts: [] }) },
    store: { getHealth: () => ({ healthy: true }) },
  });
  assert.equal(engine.getSnapshot().policy.fixRouteRepo, '');
  engine.updatePolicy({ fixRouteRepo: 'not a repo' });
  assert.equal(engine.getSnapshot().policy.fixRouteRepo, '');
  engine.updatePolicy({ fixRouteRepo: REPO });
  assert.equal(engine.getSnapshot().policy.fixRouteRepo, REPO);
  assert.equal(engine.getSnapshot().fixRoute.repo, REPO);
  engine.updatePolicy({ fixRouteRepo: 'off' });
  assert.equal(engine.getSnapshot().fixRoute.repo, '');
  engine.updatePolicy({ fixRouteRepo: '' });
  assert.equal(engine.getSnapshot().policy.fixRouteRepo, '');
});

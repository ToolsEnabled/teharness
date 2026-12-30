/**
 * doctor-fix-route.mjs — the TEHarness Doctor's permanent fix route.
 *
 * Owner direction (2026-12-16, TEHarness lead "Doctor fixes"): every time the Doctor launches, the problems it finds
 * and their fixes go through the GitHub repository's gates and become permanent fixes, not runtime workarounds.
 *
 * The repository is the Doctor policy `fixRouteRepo` ("owner/name"); when that is empty, the repository named by the
 * running release's `.release-source.json` (every release built by `.canonical/release.py` names it, so the route
 * holds from the first launch); `off` turns the route off. With a repository:
 *   1. Audit. At every launch, wake and escalation (and at most hourly otherwise) the Doctor checks that the
 *      repository is reachable and private (problem reports carry host details), and that its default branch only
 *      changes through pull requests with required checks, admins included. It also checks that the release it is
 *      running was built from that repository: `.release-source.json` in the release names the repository and a
 *      commit on its default branch, and its digest still matches every file (an in-place edit breaks it). Anything
 *      else raises `DOCTOR_FIX_ROUTE_UNGATED:<reason>` and shows in the route's status.
 *   2. Problems. Each actionable alert becomes a GitHub issue (label `doctor`, one per problem class), commented on
 *      at most daily while it persists, and reopened when it comes back on a release built after its fix was merged
 *      (until the hub runs such a release, a recurrence waits for it).
 *   3. Fixes. The escalation prompt carries the route and the issue numbers: a fix is a pull request with a
 *      regression test that passes the required checks and is released from merged main. A restart, cancel,
 *      cooldown or re-probe is recovery, reported as such, and leaves the issue open. A diagnosis from an escalated
 *      Doctor session is posted on the issue.
 * Every gh call runs in one queue. Without a repository the route reports `unconfigured`, raises no alert, hashes no
 * release file and calls nothing.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scrubSecrets } from './safety-guard.mjs';

export const FIX_ROUTE_LABEL = 'doctor';
export const RELEASE_SOURCE_FILE = '.release-source.json';
export const FIX_ROUTE_ALERT = 'DOCTOR_FIX_ROUTE_UNGATED';
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/;
const AUDIT_TTL_MS = 60 * 60 * 1000;
// After an audit that GitHub could not answer (a timeout, an outage, rate limiting), the next one comes sooner.
const AUDIT_RETRY_MS = 5 * 60 * 1000;
const COMMENT_EVERY_MS = 24 * 60 * 60 * 1000;
const STATE_CHECK_EVERY_MS = 60 * 60 * 1000;
const MAX_NEW_ISSUES_PER_PASS = 5;
const MAX_PROBLEMS = 200;
const LABEL_LIST_LIMIT = 1000;
// Alert codes whose first detail names a class of problem (a vendor, a reason), not an instance: the problem key keeps
// that detail. Every other alert is keyed by its code alone (lead, ask, worker and contract ids, numbers, messages).
const CLASS_DETAIL_CODES = new Set(['DRIVER_UNHEALTHY', 'SINGLE_PROVIDER_UNAVAILABLE', 'PROVIDER_EXHAUSTED', 'DOCTOR_FIX_ROUTE_UNGATED']);

/** "owner/name" as given, '' for none, 'off' to turn the route off, null when invalid. */
export function normalizeFixRouteRepo(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  if (text.toLowerCase() === 'off') return 'off';
  return REPO_RE.test(text) && !text.split('/').some((part) => part === '.' || part === '..') ? text : null;
}

/** One problem class per alert: its code, plus its first detail for the codes in CLASS_DETAIL_CODES. */
export function problemKey(alert) {
  const parts = String(alert || '').split(':');
  const code = parts[0].trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 60) || 'UNKNOWN';
  const detail = (parts[1] || '').trim().toLowerCase().replace(/[^a-z0-9_,.-]/g, '').slice(0, 60);
  return CLASS_DETAIL_CODES.has(code) && detail ? `${code}:${detail}` : code;
}

export function problemMarker(key) {
  return `<!-- teharness-doctor-problem:${key} -->`;
}

/** Digest of a release folder: sha256 over "<kind> <git blob id> <path>\n" for every file, sorted by path, leaving
 *  out `.release-source.json` and generated `__pycache__` / `.pyc` files. kind: link, exec (owner execute bit) or
 *  file. `.canonical/release.py` release_digest() computes the same value when it builds a release. */
export async function releaseDigest(root) {
  const lines = [];
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (entry.name !== '__pycache__' && entry.name !== '.git') await walk(full);
        continue;
      }
      if (rel === RELEASE_SOURCE_FILE || entry.name.endsWith('.pyc')) continue;
      if (entry.isSymbolicLink()) {
        lines.push(['link', blobId(Buffer.from(await fs.readlink(full))), rel]);
      } else if (entry.isFile()) {
        const st = await fs.lstat(full);
        lines.push([(st.mode & 0o100) ? 'exec' : 'file', blobId(await fs.readFile(full)), rel]);
      }
    }
  }
  await walk(root);
  lines.sort((a, b) => Buffer.compare(Buffer.from(a[2]), Buffer.from(b[2])));
  const hash = crypto.createHash('sha256');
  for (const [kind, id, rel] of lines) hash.update(`${kind} ${id} ${rel}\n`);
  return { digest: hash.digest('hex'), files: lines.length };
}

function blobId(data) {
  return crypto.createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

/** The repository named by a release's `.release-source.json` (read once at start; '' when there is none). */
export function readReleaseRepositorySync(root) {
  if (!root) return '';
  try {
    const record = JSON.parse(fsSync.readFileSync(path.join(root, RELEASE_SOURCE_FILE), 'utf8'));
    return typeof record.repository === 'string' ? record.repository : '';
  } catch {
    return '';
  }
}

/** What `.release-source.json` says about the running release, and whether the release still matches it. */
export async function readReleaseSource(root) {
  if (!root) return { present: false, reason: 'unknown-release-root' };
  let record;
  try {
    record = JSON.parse(await fs.readFile(path.join(root, RELEASE_SOURCE_FILE), 'utf8'));
  } catch {
    return { present: false, reason: 'no-release-source' };
  }
  const out = {
    present: true,
    repository: typeof record.repository === 'string' ? record.repository : null,
    commit: typeof record.commit === 'string' ? record.commit : null,
    builtAt: typeof record.builtAt === 'string' ? record.builtAt : null,
  };
  try {
    const { digest, files } = await releaseDigest(root);
    out.matches = digest === record.digest && files === record.files;
  } catch (err) {
    out.matches = false;
    out.reason = `digest-failed:${scrubSecrets(err?.message || 'error').slice(0, 80)}`;
  }
  return out;
}

/** gh runner for the server: no prompts, no colour, bounded output and time. Rejects with err.stderr. */
export function createGhRunner({ command = 'gh', env = process.env } = {}) {
  return (args, { timeoutMs = 20000 } = {}) => new Promise((resolve, reject) => {
    execFile(command, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '');
        reject(err);
      } else {
        resolve(String(stdout || ''));
      }
    });
  });
}

/** Lines for the escalated Doctor's prompt. */
export function buildFixRouteLines(ctx) {
  if (!ctx || !ctx.repo) {
    return ['Permanent fix route: no repository is configured (Doctor policy fixRouteRepo). Report the root cause and the code change a permanent fix needs; a restart, cancel, cooldown or re-probe is recovery, not a fix.'];
  }
  const issues = (ctx.issues || []).filter((i) => i && i.number);
  return [
    `Permanent fix route (required): every problem is tracked as an issue in ${ctx.repo}${issues.length ? `: ${issues.map((i) => `${i.key} #${i.number}`).join(', ')}` : ''}. Route status: ${ctx.status}${ctx.detail ? ` (${ctx.detail})` : ''}.`,
    `A fix is a change to ${ctx.repo} made on a branch from main, with a regression test that fails before the fix, in a pull request that says "Fixes #<issue>", passes the required checks and is reviewed by another model family; it reaches this hub only as a release built from merged main.`,
    'Do not edit the installed release or files of the running hub, do not hide a symptom by changing local state, and do not count a restart, cancel, cooldown or re-probe as a fix: the issue stays open until a merged pull request fixes it.',
    'Answer with the root cause, the files a fix changes and the test that will prove it; your answer is posted on the issue.',
  ];
}

export function createDoctorFixRoute({
  getRepo = () => '',
  runGh = null,
  releaseRoot = null,
  getLedger = () => ({}),
  nowMsFn = () => Date.now(),
  hostLabel = os.hostname(),
  onChange = () => {},
  onJournal = () => {},
  onBoardNote = null,
} = {}) {
  // status: the route as a whole. repoStatus: the repository alone (gated, main-unprotected, repo-public, ...).
  // releaseProblem: what is wrong with the running release, if anything.
  // releaseBehind: true when the default branch has commits the running release lacks, false when the release is its
  // tip, null when unknown. retry: GitHub could not answer, so the audit is redone after AUDIT_RETRY_MS.
  let audit = { repo: '', status: 'unchecked', detail: null, repoStatus: 'unchecked', releaseProblem: null,
    releaseBehind: null, retry: false, checkedAt: null, private: null, defaultBranch: null, release: null };
  let queue = Promise.resolve();
  let pendingAudit = null;    // { force, promise }: queued, not started
  let runningAudit = null;    // { repo, promise }: started, not finished
  let verifiedCommit = null;  // "<repo>@<commit>": the last release commit GitHub confirmed on the default branch
  const labelReady = new Set();
  // The repository a release built by .canonical/release.py names: the route's repository when the policy leaves
  // fixRouteRepo empty, so every such release enforces the route from its first launch.
  let releaseRepository = readReleaseRepositorySync(releaseRoot);

  const repoNow = () => {
    const raw = getRepo();
    if (typeof raw === 'string' && raw.trim().toLowerCase() === 'off') return '';
    return normalizeFixRouteRepo(raw) || normalizeFixRouteRepo(releaseRepository) || '';
  };
  const iso = () => new Date(nowMsFn()).toISOString();
  const ms = (t) => Date.parse(t || '') || 0;
  const auditStale = () => !audit.checkedAt
    || nowMsFn() - ms(audit.checkedAt) >= (audit.retry ? AUDIT_RETRY_MS : AUDIT_TTL_MS);
  const clean = (text, max = 400) => scrubSecrets(String(text ?? '')).slice(0, max);

  function ledger() {
    const l = getLedger();
    if (!l.problems || typeof l.problems !== 'object') l.problems = {};
    return l;
  }

  async function gh(args, timeoutMs) {
    if (typeof runGh !== 'function') throw Object.assign(new Error('gh is not available to the Doctor'), { code: 'NO_GH' });
    return runGh(args, { timeoutMs });
  }

  async function ghJson(args, timeoutMs) {
    return JSON.parse(await gh(args, timeoutMs));
  }

  function ghFailure(err) {
    const text = `${err?.stderr || ''} ${err?.message || ''}`;
    if (err?.code === 'NO_GH' || err?.code === 'ENOENT') return 'gh-unavailable';
    if (/HTTP 404|HTTP 422|Not Found|No commit found|Branch not protected/i.test(text)) return 'not-found';
    return 'repo-unreachable';
  }

  // Every gh call of the route runs in this one queue, audits included, so no two of them overlap.
  function enqueue(fn) {
    const job = queue.then(fn).catch(() => {});
    queue = job;
    return job;
  }

  async function repositoryStatus(repo, next) {
    let info;
    try {
      info = await ghJson(['api', `repos/${repo}`], 20000);
    } catch (err) {
      const why = ghFailure(err);
      return [why === 'gh-unavailable' ? 'gh-unavailable' : 'repo-unreachable', clean(err?.stderr || err?.message, 160)];
    }
    next.private = info.private === true;
    next.defaultBranch = typeof info.default_branch === 'string' ? info.default_branch : 'main';
    if (!next.private) return ['repo-public', 'problem reports carry host details and are filed only in a private repository'];
    try {
      const p = await ghJson(['api', `repos/${repo}/branches/${encodeURIComponent(next.defaultBranch)}/protection`], 20000);
      const checks = [...(p.required_status_checks?.contexts || []), ...(p.required_status_checks?.checks || []).map((c) => c.context)];
      const missing = [];
      if (!checks.length) missing.push('no required checks');
      if (!p.required_pull_request_reviews) missing.push('pull requests not required');
      if (p.enforce_admins?.enabled !== true) missing.push('admins can bypass');
      if (p.allow_force_pushes?.enabled === true) missing.push('force pushes allowed');
      return missing.length ? ['main-unprotected', missing.join(', ')] : ['gated', `required checks: ${checks.join(', ')}`];
    } catch (err) {
      const why = ghFailure(err);
      if (why === 'not-found') return ['main-unprotected', `${next.defaultBranch} has no branch protection`];
      return [why === 'gh-unavailable' ? 'gh-unavailable' : 'repo-unreachable', clean(err?.stderr || err?.message, 160)];
    }
  }

  // [problem, detail]: the running release must carry a source record naming this repository, match it file for
  // file, and come from a commit on the default branch (an unmerged branch or a local commit is not the route).
  async function releaseStatus(repo, next) {
    const r = next.release;
    if (!r || !r.present) return ['release-not-from-main', 'the running release has no .release-source.json: it was not built from merged main by .canonical/release.py'];
    if (!r.repository || r.repository.toLowerCase() !== repo.toLowerCase()) {
      return ['release-from-another-repository', `the running release was built from ${clean(r.repository || 'an unnamed repository', 120)}`];
    }
    if (r.matches !== true) return ['release-changed-after-build', 'files of the running release differ from the build recorded in .release-source.json'];
    if (!next.private || !next.defaultBranch) return [null, null];
    if (!/^[0-9a-f]{40}$/.test(r.commit || '')) return ['release-not-from-main', 'the release record names no commit'];
    try {
      const cmp = await ghJson(['api', `repos/${repo}/compare/${r.commit}...${encodeURIComponent(next.defaultBranch)}?per_page=1`,
        '--jq', '{status: .status}'], 20000);
      const commitKey = `${repo.toLowerCase()}@${next.defaultBranch}@${r.commit}`;
      if (cmp.status === 'identical' || cmp.status === 'ahead') {
        if (next.repoStatus === 'gated') verifiedCommit = commitKey;
        next.releaseBehind = cmp.status === 'ahead';
        return [null, null];
      }
      if (verifiedCommit === commitKey) verifiedCommit = null;
      return ['release-not-from-main', `release commit ${r.commit.slice(0, 12)} is not on ${next.defaultBranch} (${clean(cmp.status, 20)})`];
    } catch (err) {
      const commitKey = `${repo.toLowerCase()}@${next.defaultBranch}@${r.commit}`;
      if (ghFailure(err) === 'not-found') {
        if (verifiedCommit === commitKey) verifiedCommit = null;
        return ['release-not-from-main', `release commit ${r.commit.slice(0, 12)} is not in ${repo}`];
      }
      // GitHub did not answer. A commit confirmed on the default branch stays there (force pushes are refused by the
      // protection this audit requires); any other commit is unverified until the retry.
      next.retry = true;
      if (verifiedCommit === commitKey) return [null, null];
      return ['unverified', `could not confirm release commit ${r.commit.slice(0, 12)} on ${next.defaultBranch}: ${clean(err?.stderr || err?.message, 120)}`];
    }
  }

  async function runAudit(repo) {
    const next = { repo, status: 'gated', detail: null, repoStatus: 'gated', releaseProblem: null, releaseBehind: null,
      retry: false, checkedAt: iso(), private: null, defaultBranch: null, release: null };
    if (!repo) {
      next.status = next.repoStatus = 'unconfigured';
      return next;
    }
    // Reads and hashes every file of the release (1163 files, 35 MB on the owner hub: about 2 s on a loaded host,
    // asynchronous reads with a few ms of hashing at a time): only with a route.
    next.release = await readReleaseSource(releaseRoot);
    if (next.release?.present && next.release.repository) releaseRepository = next.release.repository;
    const [repoStatus, repoDetail] = await repositoryStatus(repo, next);
    next.repoStatus = repoStatus;
    if (repoStatus === 'repo-unreachable') next.retry = true;
    // The release's own record is checked even when GitHub cannot be reached; its commit only when it can.
    let [problem, problemDetail] = await releaseStatus(repo, next);
    if (problem === 'unverified') {
      // Shown in the route status, retried in minutes; not an alert, since GitHub not answering once is no defect.
      problem = null;
      next.status = 'release-unverified';
      next.detail = problemDetail;
    }
    next.releaseProblem = problem;
    if (repoStatus !== 'gated') {
      next.status = repoStatus;
      next.detail = problem ? `${repoDetail}; ${problemDetail}` : repoDetail;
    } else if (next.status !== 'release-unverified') {
      next.status = problem || 'gated';
      next.detail = problem ? problemDetail : repoDetail;
    }
    return next;
  }

  // Runs inside a queue job only.
  async function auditInQueue(force) {
    const repo = repoNow();
    if (!force && !auditStale() && audit.repo === repo) return audit;
    const next = await runAudit(repo);
    if (repoNow() !== repo) return audit;
    const changed = next.status !== audit.status || next.repo !== audit.repo;
    audit = next;
    if (canFile()) await refreshIssueStates(repo);
    if (changed && next.repo) {
      onJournal(`Fix route ${next.repo}: ${next.status}${next.detail ? ` (${next.detail})` : ''}`, []);
    }
    onChange();
    return audit;
  }

  /** Audit now when forced, when the repository changed, or when the last audit is older than an hour (five
   *  minutes after GitHub did not answer). A request joins an audit of the same repository that is already running,
   *  or one that is queued and has not started (that one reads the repository when it starts). */
  function requestAudit({ force = false } = {}) {
    const repo = repoNow();
    if (!force && !auditStale() && audit.repo === repo) return Promise.resolve(audit);
    if (runningAudit && runningAudit.repo === repo) return runningAudit.promise;
    if (pendingAudit) {
      pendingAudit.force = pendingAudit.force || force;
      return pendingAudit.promise;
    }
    const pending = { force, promise: null };
    pending.promise = enqueue(async () => {
      pendingAudit = null;
      const running = { repo: repoNow(), promise: null };
      let finish;
      running.promise = new Promise((resolve) => { finish = resolve; });
      runningAudit = running;
      try {
        await auditInQueue(pending.force);
      } finally {
        runningAudit = null;
        finish(audit);
      }
    }).then(() => audit);
    pendingAudit = pending;
    return pending.promise;
  }

  /** Alerts the Doctor raises for the route itself (none without a repository or before the first audit). */
  function alerts() {
    if (!audit.repo || audit.repo !== repoNow()) return [];
    const out = [];
    if (!['gated', 'unchecked', 'unconfigured'].includes(audit.repoStatus)) out.push(`${FIX_ROUTE_ALERT}:${audit.repoStatus}`);
    if (audit.releaseProblem) out.push(`${FIX_ROUTE_ALERT}:${audit.releaseProblem}`);
    return out;
  }

  // Problems are filed only into the audited repository, only when it is private and reachable.
  const canFile = () => audit.repo && audit.repo === repoNow() && audit.private === true
    && ['gated', 'main-unprotected'].includes(audit.repoStatus);

  // A merged fix closes its issue before the hub runs it. While the running release was built before the issue was
  // closed, the fix is not here yet: a recurrence waits for a release built from the newer main instead of reopening.
  function fixNotRunningYet(closedAt) {
    // The release is the tip of the default branch: every merged fix is in it, whatever the clocks say.
    if (audit.releaseBehind === false) return false;
    const built = ms(audit.release?.builtAt);
    const closed = ms(closedAt);
    return Boolean(built && closed && built < closed);
  }

  // With every audit, learn which recorded problems a merged fix has closed, so the snapshot lists only open ones.
  async function refreshIssueStates(repo) {
    const l = ledger();
    if (!Object.values(l.problems).some((e) => e.repo === repo)) return;
    try {
      const list = await ghJson(['issue', 'list', '-R', repo, '--label', FIX_ROUTE_LABEL, '--state', 'all',
        '--limit', String(LABEL_LIST_LIMIT), '--json', 'number,state,closedAt'], 30000);
      const byNumber = new Map((Array.isArray(list) ? list : []).map((i) => [i.number, i]));
      for (const e of Object.values(l.problems)) {
        const i = e.repo === repo ? byNumber.get(e.number) : null;
        if (!i) continue;
        if (i.state === 'CLOSED') {
          e.closedAt = i.closedAt || e.closedAt || null;
          e.state = fixNotRunningYet(e.closedAt) ? 'awaiting-release' : 'closed';
        } else {
          e.state = 'open';
        }
        e.stateCheckedAt = iso();
      }
    } catch (err) {
      onJournal(`Could not read the problem issues of ${repo}`, [clean(err?.stderr || err?.message, 220)]);
    }
  }

  async function ensureLabel(repo) {
    if (labelReady.has(repo)) return;
    await gh(['label', 'create', FIX_ROUTE_LABEL, '-R', repo, '--force', '--color', 'B60205',
      '--description', 'Problem found by the TEHarness Doctor: fixed only through a merged pull request'], 20000);
    labelReady.add(repo);
  }

  function issueBody(key, alert, remediations) {
    return [
      problemMarker(key),
      `**Problem seen by the TEHarness Doctor:** \`${key}\``,
      '',
      `- First seen: ${iso()} on ${clean(hostLabel, 80)}`,
      `- Alert: \`${clean(alert, 300)}\``,
      ...(remediations.length ? ['- Doctor recovery so far (recovery, not a fix):', ...remediations.slice(0, 6).map((r) => `  - ${clean(r, 220)}`)] : []),
      '',
      '**Permanent fix route** (owner direction, 2026-12-16):',
      '1. A branch from main with a regression test that fails before the fix.',
      '2. A pull request that says `Fixes #<this issue>`, passes the required checks and is reviewed by another model family.',
      '3. Merge, then release from merged main; the hub runs only releases built from main.',
      '',
      'A restart, cancelled turn, cooldown or re-probe is recovery, not a fix: this issue stays open until a merged pull request closes it.',
    ].join('\n');
  }

  // Issues already filed (by an earlier hub, another host or a person) are found by their marker among the issues
  // with the label: GitHub search lags behind new issues and need not index the marker, so it is not used. Listed
  // once per pass.
  async function findExisting(repo, key, pass) {
    if (!pass.labelled) {
      const list = await ghJson(['issue', 'list', '-R', repo, '--label', FIX_ROUTE_LABEL, '--state', 'all',
        '--limit', String(LABEL_LIST_LIMIT), '--json', 'number,url,state,body,closedAt'], 30000);
      pass.labelled = Array.isArray(list) ? list : [];
    }
    const marker = problemMarker(key);
    const hits = pass.labelled.filter((i) => typeof i.body === 'string' && i.body.includes(marker));
    return hits.find((i) => i.state === 'OPEN') || hits[0] || null;
  }

  /** Record one sighting of a problem. Returns true when the ledger or GitHub changed beyond the sighting count. */
  async function fileOne(repo, key, alert, remediations, trigger, pass) {
    const l = ledger();
    const now = nowMsFn();
    let entry = l.problems[key];
    if (entry && entry.repo !== repo) entry = null;
    if (!entry) {
      if (pass.newIssues <= 0) return false;
      const found = await findExisting(repo, key, pass);
      if (found) {
        entry = { repo, number: found.number, url: found.url, state: found.state === 'OPEN' ? 'open' : 'closed',
          closedAt: found.closedAt || null, firstSeenAt: iso(), lastSeenAt: null, count: 0, lastCommentAt: null };
        l.problems[key] = entry;
      } else {
        pass.newIssues -= 1;
        await ensureLabel(repo);
        const out = await gh(['issue', 'create', '-R', repo, '--label', FIX_ROUTE_LABEL,
          '--title', `Doctor: ${key}`, '--body', issueBody(key, alert, remediations)], 30000);
        const url = (out.match(/https:\/\/\S+\/issues\/(\d+)/) || [])[0];
        const number = Number((out.match(/\/issues\/(\d+)/) || [])[1]);
        if (!url || !Number.isInteger(number)) throw new Error(`gh issue create gave no issue URL: ${clean(out, 120)}`);
        l.problems[key] = { repo, number, url, state: 'open', firstSeenAt: iso(), lastSeenAt: iso(), count: 1,
          lastCommentAt: iso(), stateCheckedAt: iso() };
        onJournal(`Problem ${key} filed in ${repo} as #${number}`, [url, `Alert: ${clean(alert, 200)}`]);
        if (typeof onBoardNote === 'function') {
          onBoardNote({ author: 'teharness-doctor', tag: 'ALERT', text: `Doctor filed ${key} as ${url}. It is fixed only through a merged pull request.` });
        }
        return true;
      }
    }
    entry.count = (entry.count || 0) + 1;
    entry.lastSeenAt = iso();
    entry.lastAlert = clean(alert, 300);
    // Waiting for the release that carries the merged fix: one comment for this closure (an audit may have found the
    // closure before this pass), then nothing until the hub runs a newer release.
    if (entry.state === 'awaiting-release' && fixNotRunningYet(entry.closedAt)) {
      if (entry.awaitingNotedFor === entry.closedAt) return false;
      await noteAwaiting(repo, entry, alert);
      return true;
    }
    const due = !entry.lastCommentAt || now - ms(entry.lastCommentAt) >= COMMENT_EVERY_MS;
    // Look at the issue's state at most hourly (each audit also refreshes it), so a problem that comes back after
    // its fix reopens the issue the same hour rather than at the next daily comment.
    const stateCheckDue = !entry.stateCheckedAt || now - ms(entry.stateCheckedAt) >= STATE_CHECK_EVERY_MS;
    if (!due && !stateCheckDue && entry.state === 'open') return false;
    const view = await ghJson(['issue', 'view', String(entry.number), '-R', repo, '--json', 'state,closedAt'], 20000);
    entry.stateCheckedAt = iso();
    const lines = [`Seen again by the TEHarness Doctor (${trigger}, ${iso()}; in ${entry.count} Doctor check(s) since ${entry.firstSeenAt}).`,
      `Alert: \`${clean(alert, 300)}\``,
      ...(remediations.length ? ['Recovery this time (not a fix):', ...remediations.slice(0, 6).map((r) => `- ${clean(r, 220)}`)] : [])];
    if (view.state === 'CLOSED') {
      entry.closedAt = view.closedAt || entry.closedAt || null;
      if (fixNotRunningYet(entry.closedAt)) {
        entry.state = 'awaiting-release';
        if (entry.awaitingNotedFor !== entry.closedAt) await noteAwaiting(repo, entry, alert);
        return true;
      }
      await gh(['issue', 'reopen', String(entry.number), '-R', repo], 20000);
      lines.unshift(`**The problem came back after this issue was closed, on a release built after the fix (${clean(audit.release?.builtAt || 'release time unknown', 40)}); reopened.**`);
      onJournal(`Problem ${key} came back; reopened ${repo}#${entry.number}`, [entry.url]);
    } else if (!due) {
      const changed = entry.state !== 'open';
      entry.state = 'open';
      return changed;
    }
    await gh(['issue', 'comment', String(entry.number), '-R', repo, '--body', lines.join('\n')], 20000);
    entry.state = 'open';
    entry.lastCommentAt = iso();
    return true;
  }

  async function noteAwaiting(repo, entry, alert) {
    await gh(['issue', 'comment', String(entry.number), '-R', repo, '--body', [
      `Still seen on this hub (${clean(hostLabel, 80)}), whose release was built at ${clean(audit.release?.builtAt, 40)}, before this issue was closed (${clean(entry.closedAt, 40)}): the fix is not running here yet.`,
      'The Doctor reopens this issue if the problem comes back on a release built after the fix was merged.',
      `Alert: \`${clean(alert, 300)}\``].join('\n')], 20000);
    entry.awaitingNotedFor = entry.closedAt;
    entry.lastCommentAt = iso();
  }

  function prune() {
    const l = ledger();
    const keys = Object.keys(l.problems);
    if (keys.length <= MAX_PROBLEMS) return;
    // Closed problems and those of another repository go first, then the longest unseen.
    const rank = (e) => (e.state === 'closed' || e.repo !== repoNow() ? 0 : 1);
    keys.sort((a, b) => rank(l.problems[a]) - rank(l.problems[b]) || ms(l.problems[a].lastSeenAt) - ms(l.problems[b].lastSeenAt));
    for (const k of keys.slice(0, keys.length - MAX_PROBLEMS)) delete l.problems[k];
  }

  /** Record every actionable alert of a Doctor pass: called on every pass with all of them, since the route itself
   *  decides, without a GitHub call in between, when a problem is new, due its daily comment, or back after its
   *  issue was closed. Serialized; never throws; resolves when done. */
  function observe({ alerts: seenAtCall = [], remediations = [], trigger = 'watchdog' } = {}) {
    let seen = seenAtCall;
    if (!seen.length || !repoNow()) return Promise.resolve();
    return enqueue(async () => {
      const repo = repoNow();
      if (!repo) return;
      await auditInQueue(false);
      if (!canFile()) return;
      // The route's own alerts as they stand after this audit: one GitHub did not answer once is not filed.
      const routeNow = new Set(alerts());
      seen = seen.filter((a) => !String(a).startsWith(`${FIX_ROUTE_ALERT}:`) || routeNow.has(String(a)));
      if (!seen.length) return;
      const pass = { newIssues: MAX_NEW_ISSUES_PER_PASS, labelled: null };
      const byKey = new Map();
      for (const a of seen) {
        const key = problemKey(a);
        if (!byKey.has(key)) byKey.set(key, String(a));
      }
      let changed = false;
      for (const [key, alert] of byKey) {
        try {
          changed = (await fileOne(repo, key, alert, remediations, trigger, pass)) || changed;
        } catch (err) {
          changed = true;
          onJournal(`Could not record problem ${key} in ${repo}`, [clean(err?.stderr || err?.message, 220)]);
        }
      }
      prune();
      if (changed) onChange();
    });
  }

  /** Post an escalated Doctor session's diagnosis on the issues of the problems it was asked about. */
  function recordDiagnosis({ alerts: seen = [], text = '', route = null } = {}) {
    return enqueue(async () => {
      const repo = repoNow();
      const body = clean(text, 6000).trim();
      if (!repo || !body || !canFile()) return;
      const l = ledger();
      const numbers = [...new Set(seen.map(problemKey).map((k) => l.problems[k]).filter((e) => e && e.repo === repo).map((e) => e.number))];
      for (const n of numbers) {
        try {
          await gh(['issue', 'comment', String(n), '-R', repo, '--body',
            `Diagnosis by an escalated Doctor session${route ? ` (${route.provider}:${route.model})` : ''}, ${iso()}:\n\n${body}`], 20000);
        } catch (err) {
          onJournal(`Could not post the diagnosis on ${repo}#${n}`, [clean(err?.stderr || err?.message, 220)]);
        }
      }
    });
  }

  function promptContext(seen = []) {
    const l = ledger();
    const repo = repoNow();
    const issues = [...new Set(seen.map(problemKey))].map((key) => ({ key, ...(l.problems[key]?.repo === repo ? l.problems[key] : {}) }));
    const current = audit.repo === repo;
    return { repo, status: current ? audit.status : 'unchecked', detail: current ? audit.detail : null, issues };
  }

  function snapshot() {
    const l = ledger();
    const repo = repoNow();
    const mine = Object.entries(l.problems).filter(([, e]) => e.repo === repo);
    const problems = mine
      .filter(([, e]) => e.state === 'open')
      .map(([key, e]) => ({ key, number: e.number, url: e.url, count: e.count || 0, lastSeenAt: e.lastSeenAt || null }))
      .sort((a, b) => ms(b.lastSeenAt) - ms(a.lastSeenAt));
    const current = audit.repo === repo;
    return {
      repo,
      status: !repo ? 'unconfigured' : current ? audit.status : 'unchecked',
      detail: current ? audit.detail : null,
      checkedAt: current ? audit.checkedAt : null,
      release: current ? audit.release : null,
      openProblems: problems.slice(0, 20),
      openProblemsCount: problems.length,
      awaitingReleaseCount: mine.filter(([, e]) => e.state === 'awaiting-release').length,
    };
  }

  return { audit: requestAudit, alerts, observe, recordDiagnosis, promptContext, snapshot, settled: () => queue };
}

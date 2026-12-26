// Per-workspace (or opt-in shared) Private GitHub Mirror Repo for TEHarness (FSL-1.1-MIT).
//
// Keeps multi-computer work local on each workstation's own CPU while enforcing strict
// private-only repository custody and least-privilege Fine-Grained PAT scoping:
//   - Credentials live ONLY encrypted inside TEVault (never in harness-state.json, logs, or .git/config).
//   - Live GitHub API verification enforces:
//       1) Target repo is strictly private, active, non-archived, non-disabled;
//       2) Token has pull + push so agents can branch/commit/push/PR freely;
//       3) Token has NO repository administration (`permissions.admin !== true`) and NO destructive
//          org/delete scopes, so agents can NEVER flip visibility to public or delete the repo;
//       4) Token is scoped strictly to the target mirror repository (Fine-Grained PAT "Only select repositories").
//   - Per-workspace by default (`scope: "workspace"`), with opt-in `scope: "shared"` (locked to
//     `"workspace"` on fenced / MicroVM-isolated workspaces).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubSecrets } from './safety-guard.mjs';
import { isSafeGitBranchName } from './git-worktree.mjs';

export const MIRROR_SCOPES = Object.freeze(['workspace', 'shared']);
export const MIRROR_AUTO_SYNC_MODES = Object.freeze(['manual', 'on-turn']);
export const MIRROR_AUTO_SYNC_COOLDOWN_MS = 60_000;
export const MIRROR_PAT_SETUP_URL = 'https://github.com/settings/personal-access-tokens/new';
// Official GitHub SSH host keys (https://api.github.com/meta) pinned so deploy-key SSH never prompts or MITMs.
export const GITHUB_SSH_KNOWN_HOSTS = [
  'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
  'github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=',
  'github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=',
].join('\n') + '\n';

export const MIRROR_REQUIRED_PERMISSIONS = Object.freeze({
  tokenType: 'Existing TEVault GitHub account key (auto-scoped to a single-repo non-admin deploy key) OR Fine-grained PAT (github_pat_...)',
  setupUrl: MIRROR_PAT_SETUP_URL,
  repositoryAccess: 'Strictly scoped to ONLY your dedicated private mirror repo (auto-minted single-repo R/W deploy key or Fine-Grained PAT "Only select repositories")',
  allow: Object.freeze([
    'Git Read and write on the single private mirror repo (clone, branch, commit, push)',
    'Fine-Grained PAT optional: Contents / Pull requests / Issues Read and write',
  ]),
  keepOff: Object.freeze([
    'Administration: No access (agents can NEVER make the repo public or delete it)',
    'Other repositories / Account permissions: None',
  ]),
});

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const HTTPS_GITHUB_RE = /^https:\/\/github\.com\/([^/\s@]+)\/([^/\s@#?]+?)(?:\.git)?\/?$/i;
const SUBDIR_RE = /^[A-Za-z0-9._/-]{1,160}$/;
const SAFE_LABEL_RE = /^[^\x00-\x1f\x7f]{1,80}$/;

const FORBIDDEN_CLASSIC_SCOPES = new Set([
  'delete_repo',
  'admin:org',
  'write:org',
  'admin:repo_hook',
  'admin:public_key',
  'admin:gpg_key',
  'admin:enterprise',
  'manage_billing:enterprise',
  'site_admin',
]);

export function canonicalizeGithubRepo(raw) {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) return { ok: false, code: 'MIRROR_REPO_REQUIRED', message: 'Enter a private GitHub repository (owner/repo or https://github.com/owner/repo).' };
  if (/[\x00-\x1f\x7f\s]/.test(input)) {
    return { ok: false, code: 'MIRROR_REPO_INVALID', message: 'Repository must not contain whitespace or control characters.' };
  }
  if (/^git@/i.test(input) || /^ssh:\/\//i.test(input)) {
    return { ok: false, code: 'MIRROR_SSH_REFUSED', message: 'Use an HTTPS github.com repository URL or owner/repo (SSH remotes are refused for Mirror Repo).' };
  }
  if (input.includes('@')) {
    return { ok: false, code: 'MIRROR_EMBEDDED_CREDENTIAL_REFUSED', message: 'Never embed credentials in the repository URL. Store your GitHub API key in TEVault instead.' };
  }

  let owner = '';
  let name = '';
  const urlMatch = HTTPS_GITHUB_RE.exec(input);
  if (urlMatch) {
    owner = urlMatch[1];
    name = urlMatch[2];
  } else if (/^https?:\/\//i.test(input)) {
    return { ok: false, code: 'MIRROR_HOST_REFUSED', message: 'Mirror Repo requires an HTTPS github.com repository (https://github.com/owner/repo).' };
  } else {
    const cleaned = input.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    const parts = cleaned.split('/');
    if (parts.length !== 2) {
      return { ok: false, code: 'MIRROR_REPO_INVALID', message: 'Enter the GitHub repository as owner/repo or https://github.com/owner/repo.' };
    }
    [owner, name] = parts;
  }

  if (!OWNER_RE.test(owner) || !REPO_NAME_RE.test(name) || name === '.' || name === '..' || name.includes('..')) {
    return { ok: false, code: 'MIRROR_REPO_INVALID', message: 'Invalid GitHub owner or repository name.' };
  }
  const repository = `${owner}/${name}`;
  return {
    ok: true,
    owner,
    name,
    repository,
    remoteUrl: `https://github.com/${repository}.git`,
    htmlUrl: `https://github.com/${repository}`,
  };
}

export function sanitizeLocalSubdir(raw) {
  const s = typeof raw === 'string' ? raw.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '') : '';
  if (!s) return '';
  if (!SUBDIR_RE.test(s) || s.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  return s;
}

const DEPLOY_KEY_RE = /^-----BEGIN (?:OPENSSH )?PRIVATE KEY-----[\r\n][\s\S]+[\r\n]-----END (?:OPENSSH )?PRIVATE KEY-----$/;

export function inspectGithubTokenFormat(rawToken) {
  const tok = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!tok) return { valid: false, kind: 'missing' };
  if (DEPLOY_KEY_RE.test(tok) && tok.length <= 8192 && !tok.includes('\0')) {
    return { valid: true, kind: 'deploy-key' };
  }
  if (/[\x00-\x1f\x7f\s]/.test(tok) || tok.length < 16 || tok.length > 512) {
    return { valid: false, kind: 'invalid' };
  }
  if (tok.startsWith('github_pat_')) return { valid: true, kind: 'fine-grained-pat' };
  if (tok.startsWith('ghp_')) return { valid: true, kind: 'classic-pat' };
  if (tok.startsWith('gho_')) return { valid: true, kind: 'oauth' };
  if (tok.startsWith('ghs_') || tok.startsWith('ghu_')) return { valid: true, kind: 'github-app' };
  return { valid: true, kind: 'custom-token' };
}

export function isAutoScopableGithubToken(rawToken, verification, explicitAutoScope = false) {
  const fmt = inspectGithubTokenFormat(rawToken);
  if (!fmt.valid || fmt.kind === 'deploy-key') return false;
  const code = String(verification?.code || '');
  if (code === 'MIRROR_REPO_NOT_PRIVATE' || code === 'MIRROR_REPO_ARCHIVED' || code === 'MIRROR_REPO_DISABLED' || code === 'MIRROR_TOKEN_UNAUTHORIZED') {
    return false;
  }
  if (explicitAutoScope) {
    return code === 'MIRROR_CLASSIC_PAT_REFUSED'
      || code === 'MIRROR_TOKEN_HAS_ADMIN'
      || code === 'MIRROR_TOKEN_OVERBROAD_REPOS'
      || code === 'MIRROR_TOKEN_FORBIDDEN_SCOPE';
  }
  return (fmt.kind === 'oauth' || fmt.kind === 'classic-pat')
    && (code === 'MIRROR_CLASSIC_PAT_REFUSED' || code === 'MIRROR_TOKEN_HAS_ADMIN' || code === 'MIRROR_TOKEN_OVERBROAD_REPOS');
}

export function mirrorScopeLockedToWorkspace(workspace) {
  if (!workspace || typeof workspace !== 'object') return false;
  return Boolean(workspace.fencedFolder || workspace.isolationMode === 'microvm-luks2' || workspace.isolationMode === 'encrypted-folder');
}

function sanitizeStoredConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const repoCheck = typeof src.repository === 'string' && src.repository.trim()
    ? canonicalizeGithubRepo(src.repository)
    : null;
  const repository = repoCheck?.ok ? repoCheck.repository : '';
  const remoteUrl = repoCheck?.ok ? repoCheck.remoteUrl : '';
  const htmlUrl = repoCheck?.ok ? repoCheck.htmlUrl : '';
  const defaultBranch = typeof src.defaultBranch === 'string' && isSafeGitBranchName(src.defaultBranch.trim())
    ? src.defaultBranch.trim()
    : 'main';
  const subdir = sanitizeLocalSubdir(src.localSubdir || '') ?? '';
  const autoSync = MIRROR_AUTO_SYNC_MODES.includes(src.autoSync) ? src.autoSync : 'manual';
  const vaultTokenId = typeof src.vaultTokenId === 'string' && src.vaultTokenId.trim().length <= 160
    ? src.vaultTokenId.trim()
    : '';
  const vaultTokenLabel = typeof src.vaultTokenLabel === 'string' && SAFE_LABEL_RE.test(src.vaultTokenLabel.trim())
    ? src.vaultTokenLabel.trim()
    : '';
  const githubAccount = typeof src.githubAccount === 'string' && OWNER_RE.test(src.githubAccount.trim())
    ? src.githubAccount.trim()
    : '';
  const verified = src.verified && typeof src.verified === 'object' && src.verified.private === true
    ? {
        verifiedAt: typeof src.verified.verifiedAt === 'string' ? src.verified.verifiedAt : null,
        repoId: Number.isSafeInteger(src.verified.repoId) ? src.verified.repoId : null,
        repository: typeof src.verified.repository === 'string' ? src.verified.repository : repository,
        githubAccount: typeof src.verified.githubAccount === 'string' ? src.verified.githubAccount : githubAccount,
        private: true,
        visibility: 'private',
        admin: false,
        push: Boolean(src.verified.push),
        pull: Boolean(src.verified.pull),
        tokenKind: typeof src.verified.tokenKind === 'string' ? src.verified.tokenKind : 'fine-grained-pat',
        scopedRepoCount: Number.isSafeInteger(src.verified.scopedRepoCount) ? src.verified.scopedRepoCount : 1,
        ...(Number.isSafeInteger(src.verified.deployKeyId) ? { deployKeyId: src.verified.deployKeyId } : {}),
      }
    : null;
  const lastSync = src.lastSync && typeof src.lastSync === 'object'
    ? {
        at: typeof src.lastSync.at === 'string' ? src.lastSync.at : null,
        action: typeof src.lastSync.action === 'string' ? src.lastSync.action : null,
        ok: Boolean(src.lastSync.ok),
        branch: typeof src.lastSync.branch === 'string' ? src.lastSync.branch : null,
        head: typeof src.lastSync.head === 'string' ? src.lastSync.head : null,
        path: typeof src.lastSync.path === 'string' ? src.lastSync.path : null,
        summary: typeof src.lastSync.summary === 'string' ? scrubSecrets(src.lastSync.summary).slice(0, 240) : null,
      }
    : null;

  return {
    enabled: src.enabled === true,
    repository,
    remoteUrl,
    htmlUrl,
    defaultBranch,
    vaultTokenId,
    vaultTokenLabel,
    vaultTokenSite: 'github.com',
    githubAccount,
    localSubdir: subdir,
    autoSync,
    verified,
    lastSync,
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : null,
  };
}

export function resolveWorkspaceMirrorRepo(workspace, sharedMirrorRepo = null) {
  const ws = workspace && typeof workspace === 'object' ? workspace : {};
  const scopeLocked = mirrorScopeLockedToWorkspace(ws);
  const rawWs = ws.mirrorRepo && typeof ws.mirrorRepo === 'object' ? ws.mirrorRepo : {};
  const requestedScope = rawWs.scope === 'shared' ? 'shared' : 'workspace';
  const scope = scopeLocked ? 'workspace' : requestedScope;
  const effective = scope === 'shared'
    ? sanitizeStoredConfig(sharedMirrorRepo)
    : sanitizeStoredConfig(rawWs);

  return {
    scope,
    scopeLocked,
    ...effective,
  };
}

export function sanitizeMirrorRepoPatch(body, existingResolved) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_mirror_patch', message: 'Provide a valid mirror repo configuration object.' };
  }
  const out = {};
  if ('scope' in body) {
    const sc = String(body.scope || '').trim().toLowerCase();
    if (!MIRROR_SCOPES.includes(sc)) {
      return { ok: false, error: 'invalid_scope', message: 'Scope must be "workspace" (per workspace) or "shared".' };
    }
    out.scope = sc;
  }
  if ('enabled' in body) {
    if (typeof body.enabled !== 'boolean') {
      return { ok: false, error: 'invalid_enabled', message: 'enabled must be true or false.' };
    }
    out.enabled = body.enabled;
  }
  if ('repository' in body) {
    const raw = String(body.repository ?? '').trim();
    if (!raw) {
      out.repository = '';
      out.remoteUrl = '';
      out.htmlUrl = '';
    } else {
      const checked = canonicalizeGithubRepo(raw);
      if (!checked.ok) return { ok: false, error: checked.code, message: checked.message };
      out.repository = checked.repository;
      out.remoteUrl = checked.remoteUrl;
      out.htmlUrl = checked.htmlUrl;
    }
  }
  if ('defaultBranch' in body) {
    const br = String(body.defaultBranch ?? '').trim() || 'main';
    if (!isSafeGitBranchName(br)) {
      return { ok: false, error: 'invalid_branch', message: 'Enter a valid Git branch name (for example, main).' };
    }
    out.defaultBranch = br;
  }
  if ('localSubdir' in body) {
    const sub = sanitizeLocalSubdir(body.localSubdir ?? '');
    if (sub === null) {
      return { ok: false, error: 'invalid_local_subdir', message: 'Local subfolder must be a relative path without ".." traversal.' };
    }
    out.localSubdir = sub;
  }
  if ('autoSync' in body) {
    const mode = String(body.autoSync || '').trim().toLowerCase();
    if (!MIRROR_AUTO_SYNC_MODES.includes(mode)) {
      return { ok: false, error: 'invalid_auto_sync', message: 'autoSync must be "manual" or "on-turn".' };
    }
    out.autoSync = mode;
  }
  if ('vaultTokenId' in body) {
    const id = String(body.vaultTokenId ?? '').trim();
    if (id.length > 160 || /[\x00-\x1f\x7f]/.test(id)) {
      return { ok: false, error: 'invalid_token_id', message: 'Invalid TEVault token reference.' };
    }
    out.vaultTokenId = id;
  }
  if ('vaultTokenLabel' in body) {
    const lbl = String(body.vaultTokenLabel ?? '').trim();
    if (lbl && !SAFE_LABEL_RE.test(lbl)) {
      return { ok: false, error: 'invalid_token_label', message: 'Invalid TEVault token label.' };
    }
    out.vaultTokenLabel = lbl;
  }
  const repoChanged = 'repository' in out && out.repository !== (existingResolved?.repository || '');
  const keyChanged = ('vaultTokenId' in out && out.vaultTokenId !== (existingResolved?.vaultTokenId || ''))
    || ('vaultTokenLabel' in out && out.vaultTokenLabel !== (existingResolved?.vaultTokenLabel || ''));
  if (repoChanged || keyChanged) {
    out.verified = null;
  }
  return { ok: true, patch: out };
}

function ghHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'TEHarness-MirrorRepo/1.0',
  };
}

function runProcessCaptured(cmd, args, { cwd, env, timeoutMs = 30_000, spawnImpl = spawn, secret = '' } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      return resolve({ ok: false, code: null, stdout: '', stderr: redactToken(err?.message || `${cmd} spawn failed`, secret) });
    }
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, timeoutMs);
    timer.unref?.();
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    child.stdout?.on('data', (c) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
    child.stderr?.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
    child.on('error', (err) => finish({
      ok: false,
      code: null,
      stdout: redactToken(Buffer.concat(outChunks).toString('utf8'), secret),
      stderr: redactToken(err?.message || `${cmd} failed`, secret),
    }));
    child.on('close', (code) => finish({
      ok: code === 0,
      code,
      stdout: redactToken(Buffer.concat(outChunks).toString('utf8'), secret),
      stderr: redactToken(Buffer.concat(errChunks).toString('utf8'), secret),
    }));
  });
}

function buildSshCommandForFiles(keyPath, knownHostsPath) {
  const k = process.platform === 'win32' ? keyPath.replaceAll('\\', '/') : keyPath;
  const kh = process.platform === 'win32' ? knownHostsPath.replaceAll('\\', '/') : knownHostsPath;
  return `ssh -i "${k}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${kh}" -o ConnectTimeout=15 -o ConnectionAttempts=2`;
}

export async function generateMirrorDeployKeypair({ repository = 'mirror', spawnImpl = spawn, timeoutMs = 15_000 } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-mirror-keygen-'));
  try { fs.chmodSync(tmpDir, 0o700); } catch {}
  const keyPath = path.join(tmpDir, 'id_ed25519');
  const pubPath = `${keyPath}.pub`;
  try {
    const res = await runProcessCaptured(
      'ssh-keygen',
      ['-t', 'ed25519', '-N', '', '-C', `teharness-mirror:${repository}`, '-f', keyPath],
      { cwd: tmpDir, env: process.env, timeoutMs, spawnImpl },
    );
    if (!res.ok || !fs.existsSync(keyPath) || !fs.existsSync(pubPath)) {
      return { ok: false, code: 'MIRROR_KEYGEN_FAILED', message: res.stderr.trim() || 'Could not generate Ed25519 deploy keypair with ssh-keygen.' };
    }
    const privateKey = `${fs.readFileSync(keyPath, 'utf8').trim().replace(/\r\n/g, '\n')}\n`;
    const publicKey = fs.readFileSync(pubPath, 'utf8').trim();
    return { ok: true, privateKey, publicKey };
  } catch (err) {
    return { ok: false, code: 'MIRROR_KEYGEN_FAILED', message: err?.message || 'Could not generate deploy keypair.' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function verifyMirrorDeployKeySsh({ privateKey, repository, timeoutMs = 25_000, spawnImpl = spawn } = {}) {
  const dest = canonicalizeGithubRepo(repository);
  if (!dest.ok) return { ok: false, code: dest.code, message: dest.message };
  const fmt = inspectGithubTokenFormat(privateKey);
  if (!fmt.valid || fmt.kind !== 'deploy-key') {
    return { ok: false, code: 'MIRROR_DEPLOY_KEY_INVALID', message: 'Invalid SSH deploy key material.' };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-mirror-sshcheck-'));
  try {
    try { fs.chmodSync(tmpDir, 0o700); } catch {}
    const keyPath = path.join(tmpDir, 'id_ed25519');
    const khPath = path.join(tmpDir, 'known_hosts');
    fs.writeFileSync(keyPath, `${String(privateKey).trim().replace(/\r\n/g, '\n')}\n`, { mode: 0o600 });
    fs.writeFileSync(khPath, GITHUB_SSH_KNOWN_HOSTS, { mode: 0o600 });
    try { fs.chmodSync(keyPath, 0o600); } catch {}
    const res = await runProcessCaptured(
      'ssh',
      ['-i', keyPath, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${khPath}`, '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=2', '-T', 'git@github.com'],
      { cwd: tmpDir, env: process.env, timeoutMs, spawnImpl, secret: privateKey },
    );
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    const match = /Hi ([^!\r\n]+)! You've successfully authenticated/i.exec(combined);
    if (!match) {
      return {
        ok: false,
        code: 'MIRROR_DEPLOY_KEY_SSH_FAILED',
        message: `GitHub SSH deploy key authentication failed for ${dest.repository}: ${(res.stderr || res.stdout || '').trim().slice(0, 220) || 'no greeting returned'}`,
      };
    }
    const identity = String(match[1] || '').trim();
    if (!identity.includes('/')) {
      return {
        ok: false,
        code: 'MIRROR_SSH_KEY_NOT_REPO_SCOPED',
        message: `Refused: SSH key authenticated as user "${identity}" instead of single-repository deploy key "${dest.repository}". Only repository-scoped deploy keys are permitted.`,
      };
    }
    if (identity.toLowerCase() !== dest.repository.toLowerCase()) {
      return { ok: false, code: 'MIRROR_REPO_MISMATCH', message: `Refused: deploy key is scoped to "${identity}", not "${dest.repository}".` };
    }
    return { ok: true, authenticatedRepo: identity };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function provisionScopedMirrorDeployKey({
  token,
  repository,
  existingDeployKey = null,
  fetchImpl = globalThis.fetch,
  apiBase = 'https://api.github.com',
  spawnImpl = spawn,
  timeoutMs = 15_000,
} = {}) {
  const tok = typeof token === 'string' ? token.trim() : '';
  const fmt = inspectGithubTokenFormat(tok);
  if (!fmt.valid || fmt.kind === 'deploy-key') {
    return { ok: false, code: 'MIRROR_TOKEN_MISSING', message: 'Provide a valid GitHub account token from TEVault to auto-scope a single-repo deploy key.' };
  }
  const dest = canonicalizeGithubRepo(repository);
  if (!dest.ok) return { ok: false, code: dest.code, message: dest.message };
  const base = String(apiBase || 'https://api.github.com').replace(/\/+$/, '');
  const ghReq = async (method, endpoint, bodyObj = null) => {
    let res;
    try {
      res = await fetchImpl(`${base}${endpoint}`, {
        method,
        headers: { ...ghHeaders(tok), ...(bodyObj ? { 'content-type': 'application/json' } : {}) },
        ...(bodyObj ? { body: JSON.stringify(bodyObj) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw Object.assign(new Error('Could not reach GitHub API.'), { code: 'GITHUB_API_UNREACHABLE', cause: err });
    }
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, headers: res.headers, data };
  };
  let userRes;
  try { userRes = await ghReq('GET', '/user'); } catch (err) {
    return { ok: false, code: err.code || 'GITHUB_API_UNREACHABLE', message: err.message };
  }
  if (userRes.status === 401) return { ok: false, code: 'MIRROR_TOKEN_UNAUTHORIZED', message: 'GitHub rejected this TEVault token (401 Unauthorized).' };
  if (userRes.status !== 200 || !userRes.data?.login) return { ok: false, code: 'MIRROR_TOKEN_CHECK_FAILED', message: `GitHub /user check failed (HTTP ${userRes.status}).` };
  const githubAccount = String(userRes.data.login);
  const githubUserId = Number.isSafeInteger(userRes.data.id) ? userRes.data.id : null;
  let repoRes;
  try { repoRes = await ghReq('GET', `/repos/${encodeURIComponent(dest.owner)}/${encodeURIComponent(dest.name)}`); } catch (err) {
    return { ok: false, code: err.code || 'GITHUB_API_UNREACHABLE', message: err.message, githubAccount };
  }
  if (repoRes.status === 404 || repoRes.status === 403) {
    return { ok: false, code: 'MIRROR_REPO_INACCESSIBLE', message: `TEVault GitHub token cannot access ${dest.repository} (HTTP ${repoRes.status}).`, githubAccount };
  }
  if (repoRes.status !== 200 || !repoRes.data) return { ok: false, code: 'MIRROR_REPO_CHECK_FAILED', message: `GitHub repository check failed (HTTP ${repoRes.status}).`, githubAccount };
  const repo = repoRes.data;
  if (String(repo.full_name || '').toLowerCase() !== dest.repository.toLowerCase()) {
    return { ok: false, code: 'MIRROR_REPO_MISMATCH', message: `Repository resolved to "${repo.full_name || 'unknown'}" instead of "${dest.repository}".`, githubAccount };
  }
  if (repo.private !== true || (repo.visibility !== undefined && repo.visibility !== 'private')) {
    return { ok: false, code: 'MIRROR_REPO_NOT_PRIVATE', message: `Refused: ${dest.repository} is NOT private (visibility: ${repo.visibility || 'public'}). Mirror Repo strictly refuses public or internal repositories.`, githubAccount };
  }
  if (repo.archived === true) return { ok: false, code: 'MIRROR_REPO_ARCHIVED', message: `Refused: ${dest.repository} is archived (read-only).`, githubAccount };
  if (repo.disabled === true) return { ok: false, code: 'MIRROR_REPO_DISABLED', message: `Refused: ${dest.repository} is disabled on GitHub.`, githubAccount };
  if (repo.permissions?.admin !== true) {
    return { ok: false, code: 'MIRROR_DEPLOY_KEY_NEEDS_ADMIN', message: `Cannot auto-mint a repo deploy key on ${dest.repository}: this GitHub account token lacks admin access to register deploy keys. Use a Fine-Grained PAT scoped ONLY to ${dest.repository} instead.`, githubAccount };
  }
  const defaultBranch = typeof repo.default_branch === 'string' && isSafeGitBranchName(repo.default_branch) ? repo.default_branch : 'main';

  if (existingDeployKey?.privateKey && Number.isSafeInteger(existingDeployKey?.deployKeyId)) {
    try {
      const existingCheck = await ghReq('GET', `/repos/${encodeURIComponent(dest.owner)}/${encodeURIComponent(dest.name)}/keys/${existingDeployKey.deployKeyId}`);
      if (existingCheck.status === 200 && existingCheck.data?.read_only === false) {
        const sshCheck = await verifyMirrorDeployKeySsh({ privateKey: existingDeployKey.privateKey, repository: String(repo.full_name), timeoutMs, spawnImpl });
        if (sshCheck.ok) {
          return {
            ok: true, reused: true, privateKey: existingDeployKey.privateKey,
            deployKeyId: existingDeployKey.deployKeyId, deployKeyTitle: existingCheck.data.title || `TEHarness Mirror Repo (${repo.full_name})`,
            githubAccount, githubUserId, repository: String(repo.full_name), repoId: Number.isSafeInteger(repo.id) ? repo.id : null,
            defaultBranch, private: true, visibility: 'private',
          };
        }
      }
    } catch {}
  }

  const pair = await generateMirrorDeployKeypair({ repository: String(repo.full_name), spawnImpl, timeoutMs });
  if (!pair.ok) return { ...pair, githubAccount };
  const title = `TEHarness Mirror Repo (${repo.full_name})`;
  let createdRes;
  try {
    createdRes = await ghReq('POST', `/repos/${encodeURIComponent(dest.owner)}/${encodeURIComponent(dest.name)}/keys`, { title, key: pair.publicKey, read_only: false });
  } catch (err) {
    return { ok: false, code: err.code || 'GITHUB_API_UNREACHABLE', message: err.message, githubAccount };
  }
  if (createdRes.status !== 201 || !Number.isSafeInteger(createdRes.data?.id) || createdRes.data?.read_only !== false) {
    return { ok: false, code: 'MIRROR_DEPLOY_KEY_REGISTER_FAILED', message: `GitHub rejected deploy key registration on ${repo.full_name} (HTTP ${createdRes.status}: ${createdRes.data?.message || 'unknown error'}).`, githubAccount };
  }
  const sshCheck = await verifyMirrorDeployKeySsh({ privateKey: pair.privateKey, repository: String(repo.full_name), timeoutMs, spawnImpl });
  if (!sshCheck.ok) {
    try { await ghReq('DELETE', `/repos/${encodeURIComponent(dest.owner)}/${encodeURIComponent(dest.name)}/keys/${createdRes.data.id}`); } catch {}
    return { ...sshCheck, githubAccount };
  }
  return {
    ok: true, reused: false, privateKey: pair.privateKey, publicKey: pair.publicKey,
    deployKeyId: createdRes.data.id, deployKeyTitle: createdRes.data.title || title,
    githubAccount, githubUserId, repository: String(repo.full_name), repoId: Number.isSafeInteger(repo.id) ? repo.id : null,
    defaultBranch, private: true, visibility: 'private',
  };
}

export async function verifyMirrorRepoBinding({
  token,
  repository,
  deployKeyId = null,
  sourceToken = null,
  githubAccount: knownGithubAccount = '',
  fetchImpl = globalThis.fetch,
  apiBase = 'https://api.github.com',
  spawnImpl = spawn,
  timeoutMs = 15_000,
} = {}) {
  const tok = typeof token === 'string' ? token.trim() : '';
  const fmt = inspectGithubTokenFormat(tok);
  if (!fmt.valid) {
    return { ok: false, code: 'MIRROR_TOKEN_MISSING', message: 'Select or save a GitHub API key in TEVault before verifying.' };
  }
  const dest = canonicalizeGithubRepo(repository);
  if (!dest.ok) return { ok: false, code: dest.code, message: dest.message };

  if (fmt.kind === 'deploy-key') {
    const base = String(apiBase || 'https://api.github.com').replace(/\/+$/, '');
    let githubAccount = String(knownGithubAccount || '').trim() || dest.owner;
    let repoId = null;
    let defaultBranch = 'main';
    let canonicalRepo = dest.repository;
    if (typeof sourceToken === 'string' && sourceToken.trim()) {
      const ghGetSrc = async (endpoint) => {
        let res;
        try {
          res = await fetchImpl(`${base}${endpoint}`, { method: 'GET', headers: ghHeaders(sourceToken.trim()), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        } catch (err) {
          throw Object.assign(new Error('Could not reach GitHub API.'), { code: 'GITHUB_API_UNREACHABLE', cause: err });
        }
        let data = null;
        try { data = await res.json(); } catch {}
        return { status: res.status, headers: res.headers, data };
      };
      let repoRes;
      try { repoRes = await ghGetSrc(`/repos/${encodeURIComponent(dest.owner)}/${encodeURIComponent(dest.name)}`); } catch (err) {
        return { ok: false, code: err.code || 'GITHUB_API_UNREACHABLE', message: err.message, githubAccount };
      }
      if (repoRes.status === 404 || repoRes.status === 403) return { ok: false, code: 'MIRROR_REPO_INACCESSIBLE', message: `Repository ${dest.repository} is not accessible (HTTP ${repoRes.status}).`, githubAccount, tokenKind: 'deploy-key' };
      if (repoRes.status !== 200 || !repoRes.data) return { ok: false, code: 'MIRROR_REPO_CHECK_FAILED', message: `GitHub repository check failed for ${dest.repository} (HTTP ${repoRes.status}).`, githubAccount, tokenKind: 'deploy-key' };
      const repo = repoRes.data;
      if (repo.private !== true || (repo.visibility !== undefined && repo.visibility !== 'private')) {
        return { ok: false, code: 'MIRROR_REPO_NOT_PRIVATE', message: `Refused: ${dest.repository} is NOT private (visibility: ${repo.visibility || 'public'}). Mirror Repo strictly refuses public or internal repositories.`, githubAccount, tokenKind: 'deploy-key' };
      }
      if (repo.archived === true) return { ok: false, code: 'MIRROR_REPO_ARCHIVED', message: `Refused: ${dest.repository} is archived (read-only).`, githubAccount, tokenKind: 'deploy-key' };
      if (repo.disabled === true) return { ok: false, code: 'MIRROR_REPO_DISABLED', message: `Refused: ${dest.repository} is disabled on GitHub.`, githubAccount, tokenKind: 'deploy-key' };
      canonicalRepo = String(repo.full_name || dest.repository);
      repoId = Number.isSafeInteger(repo.id) ? repo.id : null;
      if (typeof repo.default_branch === 'string' && isSafeGitBranchName(repo.default_branch)) defaultBranch = repo.default_branch;
      if (repo.owner?.login) githubAccount = String(repo.owner.login);
      if (Number.isSafeInteger(deployKeyId)) {
        let keyRes;
        try { keyRes = await ghGetSrc(`/repos/${encodeURIComponent(dest.owner)}/${encodeURIComponent(dest.name)}/keys/${deployKeyId}`); } catch (err) {
          return { ok: false, code: err.code || 'GITHUB_API_UNREACHABLE', message: err.message, githubAccount, tokenKind: 'deploy-key' };
        }
        if (keyRes.status === 404) return { ok: false, code: 'MIRROR_DEPLOY_KEY_REVOKED', message: `Mirror deploy key #${deployKeyId} was removed from ${canonicalRepo}. Re-select your TEVault GitHub account key to re-provision it.`, githubAccount, tokenKind: 'deploy-key' };
        if (keyRes.status === 200 && keyRes.data?.read_only === true) return { ok: false, code: 'MIRROR_TOKEN_MISSING_PUSH', message: `Mirror deploy key #${deployKeyId} on ${canonicalRepo} is read-only. Re-provision a read/write deploy key.`, githubAccount, tokenKind: 'deploy-key' };
      }
    }
    const sshCheck = await verifyMirrorDeployKeySsh({ privateKey: tok, repository: canonicalRepo, timeoutMs, spawnImpl });
    if (!sshCheck.ok) return { ...sshCheck, githubAccount, tokenKind: 'deploy-key' };
    return {
      ok: true, githubAccount, githubUserId: null, repository: canonicalRepo, repoId,
      private: true, visibility: 'private', archived: false, disabled: false, defaultBranch,
      tokenKind: 'deploy-key', ...(Number.isSafeInteger(deployKeyId) ? { deployKeyId } : {}),
      permissions: { pull: true, push: true, admin: false }, scopedRepoCount: 1, verifiedAt: new Date().toISOString(),
    };
  }

  const base = String(apiBase || 'https://api.github.com').replace(/\/+$/, '');
  const ghGet = async (endpoint) => {
    let res;
    try {
      res = await fetchImpl(`${base}${endpoint}`, {
        method: 'GET',
        headers: ghHeaders(tok),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw Object.assign(new Error('Could not reach GitHub API.'), { code: 'GITHUB_API_UNREACHABLE', cause: err });
    }
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, headers: res.headers, data };
  };

  let userRes;
  try {
    userRes = await ghGet('/user');
  } catch (err) {
    return { ok: false, code: err.code || 'GITHUB_API_UNREACHABLE', message: err.message };
  }
  if (userRes.status === 401) {
    return { ok: false, code: 'MIRROR_TOKEN_UNAUTHORIZED', message: 'GitHub rejected this API key (401 Unauthorized). Check or regenerate your Fine-Grained PAT.' };
  }
  if (userRes.status !== 200 || !userRes.data?.login) {
    return { ok: false, code: 'MIRROR_TOKEN_CHECK_FAILED', message: `GitHub /user check failed (HTTP ${userRes.status}).` };
  }

  const githubAccount = String(userRes.data.login);
  const githubUserId = Number.isSafeInteger(userRes.data.id) ? userRes.data.id : null;
  const rawScopesHeader = typeof userRes.headers?.get === 'function'
    ? (userRes.headers.get('x-oauth-scopes') || '')
    : (userRes.headers?.['x-oauth-scopes'] || '');
  const classicScopes = String(rawScopesHeader)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const forbiddenFound = classicScopes.filter((s) => FORBIDDEN_CLASSIC_SCOPES.has(s));
  if (forbiddenFound.length > 0) {
    return {
      ok: false,
      code: 'MIRROR_TOKEN_FORBIDDEN_SCOPE',
      message: `Refused: GitHub key carries dangerous scope(s) (${forbiddenFound.join(', ')}). Use a Fine-Grained PAT scoped ONLY to ${dest.repository} with Administration = No access.`,
      githubAccount,
      tokenKind: fmt.kind,
    };
  }
  if (classicScopes.length > 0 || fmt.kind === 'classic-pat') {
    return {
      ok: false,
      code: 'MIRROR_CLASSIC_PAT_REFUSED',
      message: `Refused: classic GitHub tokens grant account-wide repository access and admin rights on owned repos. Create a Fine-Grained PAT (github_pat_...) at ${MIRROR_PAT_SETUP_URL} with "Only select repositories" -> ${dest.repository}, Contents/PRs/Issues Read & Write, and Administration = No access.`,
      githubAccount,
      tokenKind: 'classic-pat',
    };
  }

  let repoRes;
  try {
    repoRes = await ghGet(`/repos/${encodeURIComponent(dest.owner)}/${encodeURIComponent(dest.name)}`);
  } catch (err) {
    return { ok: false, code: err.code || 'GITHUB_API_UNREACHABLE', message: err.message, githubAccount };
  }
  if (repoRes.status === 404 || repoRes.status === 403) {
    return {
      ok: false,
      code: 'MIRROR_REPO_INACCESSIBLE',
      message: `This GitHub key cannot access ${dest.repository} (HTTP ${repoRes.status}). Make sure the private repo exists and is selected in your Fine-Grained PAT.`,
      githubAccount,
      tokenKind: fmt.kind,
    };
  }
  if (repoRes.status !== 200 || !repoRes.data || typeof repoRes.data !== 'object') {
    return {
      ok: false,
      code: 'MIRROR_REPO_CHECK_FAILED',
      message: `GitHub repository check failed for ${dest.repository} (HTTP ${repoRes.status}).`,
      githubAccount,
      tokenKind: fmt.kind,
    };
  }

  const repo = repoRes.data;
  if (String(repo.full_name || '').toLowerCase() !== dest.repository.toLowerCase()) {
    return {
      ok: false,
      code: 'MIRROR_REPO_MISMATCH',
      message: `Repository resolved to "${repo.full_name || 'unknown'}" instead of "${dest.repository}". Use the exact canonical repository name.`,
      githubAccount,
    };
  }
  if (repo.private !== true || (repo.visibility !== undefined && repo.visibility !== 'private')) {
    return {
      ok: false,
      code: 'MIRROR_REPO_NOT_PRIVATE',
      message: `Refused: ${dest.repository} is NOT private (visibility: ${repo.visibility || 'public'}). Mirror Repo strictly refuses public or internal repositories.`,
      githubAccount,
    };
  }
  if (repo.archived === true) {
    return { ok: false, code: 'MIRROR_REPO_ARCHIVED', message: `Refused: ${dest.repository} is archived (read-only).`, githubAccount };
  }
  if (repo.disabled === true) {
    return { ok: false, code: 'MIRROR_REPO_DISABLED', message: `Refused: ${dest.repository} is disabled on GitHub.`, githubAccount };
  }

  const perms = repo.permissions && typeof repo.permissions === 'object' ? repo.permissions : {};
  if (perms.admin === true) {
    return {
      ok: false,
      code: 'MIRROR_TOKEN_HAS_ADMIN',
      message: `Refused: this GitHub key has repository Administration permission (admin=true) on ${dest.repository}, which would allow changing visibility to public or deleting the repo. Set Administration = "No access" on your Fine-Grained PAT.`,
      githubAccount,
      tokenKind: fmt.kind,
    };
  }
  if (perms.pull !== true || perms.push !== true) {
    return {
      ok: false,
      code: 'MIRROR_TOKEN_MISSING_PUSH',
      message: `Refused: this GitHub key lacks Read & Write Contents access (pull=${Boolean(perms.pull)}, push=${Boolean(perms.push)}) on ${dest.repository}. Grant Contents, Pull requests, and Issues = Read and write so agents can work freely.`,
      githubAccount,
      tokenKind: fmt.kind,
    };
  }

  let reposRes;
  try {
    reposRes = await ghGet('/user/repos?per_page=10&affiliation=owner,collaborator,organization_member');
  } catch (err) {
    return { ok: false, code: err.code || 'GITHUB_API_UNREACHABLE', message: err.message, githubAccount };
  }
  if (reposRes.status !== 200 || !Array.isArray(reposRes.data)) {
    return {
      ok: false,
      code: 'MIRROR_SCOPE_AUDIT_FAILED',
      message: `Could not audit repository scope for this GitHub key (HTTP ${reposRes.status}).`,
      githubAccount,
    };
  }
  const visibleRepos = reposRes.data
    .map((r) => String(r?.full_name || ''))
    .filter(Boolean);
  const otherRepos = visibleRepos.filter((fn) => fn.toLowerCase() !== dest.repository.toLowerCase());
  if (otherRepos.length > 0) {
    return {
      ok: false,
      code: 'MIRROR_TOKEN_OVERBROAD_REPOS',
      message: `Refused: this GitHub key can access ${visibleRepos.length} repositories (including ${otherRepos.slice(0, 3).join(', ')}). Scope your Fine-Grained PAT to "Only select repositories" -> ${dest.repository} so agents can only access this private mirror repo.`,
      githubAccount,
      tokenKind: fmt.kind,
      scopedRepoCount: visibleRepos.length,
    };
  }

  return {
    ok: true,
    githubAccount,
    githubUserId,
    repository: String(repo.full_name),
    repoId: Number.isSafeInteger(repo.id) ? repo.id : null,
    private: true,
    visibility: 'private',
    archived: false,
    disabled: false,
    defaultBranch: typeof repo.default_branch === 'string' && isSafeGitBranchName(repo.default_branch)
      ? repo.default_branch
      : 'main',
    tokenKind: fmt.kind,
    permissions: { pull: true, push: true, admin: false },
    scopedRepoCount: Math.max(1, visibleRepos.length),
    verifiedAt: new Date().toISOString(),
  };
}

function redactToken(text, token) {
  let out = scrubSecrets(String(text || ''));
  if (token && token.length >= 8) {
    out = out.split(token).join('[REDACTED:github-token]');
  }
  return out;
}

function runGitWithAskpass({ args, cwd, token, username = 'x-access-token', timeoutMs = 120_000, spawnImpl = spawn }) {
  return new Promise((resolve) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-mirror-askpass-'));
    const isWin = process.platform === 'win32';
    const scriptPath = path.join(tmpDir, isWin ? 'askpass.cmd' : 'askpass.sh');
    const cleanup = () => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    };
    try {
      if (isWin) {
        fs.writeFileSync(
          scriptPath,
          '@echo off\r\necho %1 | findstr /i "username" >nul && (echo %TEHARNESS_GIT_USER%) || (echo %TEHARNESS_GIT_PASS%)\r\n',
          { mode: 0o700 },
        );
      } else {
        fs.writeFileSync(
          scriptPath,
          '#!/bin/sh\ncase "$1" in\n  *Username*|*username*) printf "%s\\n" "$TEHARNESS_GIT_USER" ;;\n  *) printf "%s\\n" "$TEHARNESS_GIT_PASS" ;;\nesac\n',
          { mode: 0o700 },
        );
        fs.chmodSync(scriptPath, 0o700);
      }
    } catch (err) {
      cleanup();
      return resolve({ ok: false, code: null, stdout: '', stderr: redactToken(err?.message || 'askpass setup failed', token) });
    }

    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: scriptPath,
      GIT_CONFIG_NOSYSTEM: '1',
      GCM_INTERACTIVE: 'never',
      TEHARNESS_GIT_USER: username,
      TEHARNESS_GIT_PASS: token,
    };

    let child;
    try {
      child = spawnImpl('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      cleanup();
      return resolve({ ok: false, code: null, stdout: '', stderr: redactToken(err?.message || 'git spawn failed', token) });
    }

    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, timeoutMs);
    timer.unref?.();

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(res);
    };

    child.stdout?.on('data', (c) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
    child.stderr?.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
    child.on('error', (err) => finish({
      ok: false,
      code: null,
      stdout: redactToken(Buffer.concat(outChunks).toString('utf8'), token),
      stderr: redactToken(err?.message || 'git failed', token),
    }));
    child.on('close', (code) => finish({
      ok: code === 0,
      code,
      stdout: redactToken(Buffer.concat(outChunks).toString('utf8'), token),
      stderr: redactToken(Buffer.concat(errChunks).toString('utf8'), token),
    }));
  });
}

export function resolveMirrorCheckoutDir(workspaceFolder, config) {
  const base = path.resolve(String(workspaceFolder || ''));
  const repoCheck = canonicalizeGithubRepo(config?.repository || '');
  const fallbackName = repoCheck.ok ? repoCheck.name : 'mirror-repo';
  const sub = sanitizeLocalSubdir(config?.localSubdir || '') || path.posix.join('.teharness-mirror', fallbackName);
  const full = path.resolve(base, sub);
  const baseNorm = process.platform === 'win32' ? base.toLowerCase() : base;
  const fullNorm = process.platform === 'win32' ? full.toLowerCase() : full;
  if (fullNorm !== baseNorm && !fullNorm.startsWith(baseNorm + path.sep)) {
    throw Object.assign(new Error('Mirror checkout path escapes workspace folder.'), { code: 'MIRROR_PATH_ESCAPES_WORKSPACE' });
  }
  return full;
}

function runGitWithDeployKey({ args, cwd, privateKey, timeoutMs = 120_000, spawnImpl = spawn }) {
  return new Promise((resolve) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-mirror-ssh-'));
    const cleanup = () => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    };
    const keyPath = path.join(tmpDir, 'id_ed25519');
    const khPath = path.join(tmpDir, 'known_hosts');
    try {
      try { fs.chmodSync(tmpDir, 0o700); } catch {}
      fs.writeFileSync(keyPath, `${String(privateKey).trim().replace(/\r\n/g, '\n')}\n`, { mode: 0o600 });
      fs.writeFileSync(khPath, GITHUB_SSH_KNOWN_HOSTS, { mode: 0o600 });
      try { fs.chmodSync(keyPath, 0o600); } catch {}
    } catch (err) {
      cleanup();
      return resolve({ ok: false, code: null, stdout: '', stderr: redactToken(err?.message || 'deploy key setup failed', privateKey) });
    }
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_SSH_COMMAND: buildSshCommandForFiles(keyPath, khPath),
    };
    runProcessCaptured('git', args, { cwd, env, timeoutMs, spawnImpl, secret: privateKey })
      .then((res) => { cleanup(); resolve(res); })
      .catch((err) => { cleanup(); resolve({ ok: false, code: null, stdout: '', stderr: redactToken(err?.message || 'git failed', privateKey) }); });
  });
}

export async function syncMirrorRepoLocal({
  workspaceFolder,
  config,
  token,
  deployKeyId = null,
  sourceToken = null,
  githubAccount = '',
  action = 'sync',
  branch = null,
  fetchImpl = globalThis.fetch,
  apiBase = 'https://api.github.com',
  spawnImpl = spawn,
} = {}) {
  const act = ['sync', 'pull', 'push', 'status'].includes(action) ? action : 'sync';
  const verification = await verifyMirrorRepoBinding({
    token,
    repository: config?.repository,
    deployKeyId: deployKeyId ?? config?.verified?.deployKeyId ?? null,
    sourceToken,
    githubAccount: githubAccount || config?.githubAccount || '',
    fetchImpl,
    apiBase,
    spawnImpl,
  });
  if (!verification.ok) {
    return { ok: false, error: verification.code, message: verification.message, verification };
  }

  const dest = canonicalizeGithubRepo(verification.repository);
  const isDeployKey = verification.tokenKind === 'deploy-key';
  const effectiveRemoteUrl = isDeployKey ? `git@github.com:${dest.repository}.git` : dest.remoteUrl;
  const runGit = ({ args, cwd }) => (isDeployKey
    ? runGitWithDeployKey({ args, cwd, privateKey: token, spawnImpl })
    : runGitWithAskpass({ args, cwd, token, spawnImpl }));

  const targetDir = resolveMirrorCheckoutDir(workspaceFolder, { ...config, repository: dest.repository });
  const gitDir = path.join(targetDir, '.git');
  const targetBranch = (branch && isSafeGitBranchName(branch))
    ? branch
    : (config?.defaultBranch || verification.defaultBranch || 'main');

  const isCloned = fs.existsSync(gitDir);
  if (act === 'status') {
    if (!isCloned) {
      return {
        ok: true,
        action: 'status',
        cloned: false,
        path: targetDir,
        repository: dest.repository,
        verification,
        summary: `Not cloned locally yet (${targetDir}). Run sync to clone.`,
      };
    }
    const rev = await runGit({ args: ['rev-parse', '--abbrev-ref', 'HEAD'], cwd: targetDir });
    const sha = await runGit({ args: ['rev-parse', '--short', 'HEAD'], cwd: targetDir });
    const st = await runGit({ args: ['status', '--porcelain'], cwd: targetDir });
    const curBranch = rev.stdout.trim() || targetBranch;
    const head = sha.stdout.trim() || null;
    const dirtyCount = st.stdout.trim() ? st.stdout.trim().split('\n').length : 0;
    return {
      ok: true,
      action: 'status',
      cloned: true,
      path: targetDir,
      repository: dest.repository,
      branch: curBranch,
      head,
      dirtyCount,
      verification,
      summary: `${dest.repository} @ ${curBranch}${head ? ` (${head})` : ''}${dirtyCount ? ` · ${dirtyCount} uncommitted` : ' · clean'}`,
    };
  }

  if (!isCloned) {
    if (act === 'push') {
      return { ok: false, error: 'MIRROR_NOT_CLONED', message: `Mirror checkout does not exist yet at ${targetDir}. Run sync first.`, verification };
    }
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const cloned = await runGit({
      args: ['clone', '--origin', 'origin', effectiveRemoteUrl, targetDir],
      cwd: path.dirname(targetDir),
    });
    if (!cloned.ok) {
      return {
        ok: false,
        error: 'MIRROR_CLONE_FAILED',
        message: cloned.stderr.trim() || cloned.stdout.trim() || 'git clone failed.',
        verification,
      };
    }
  } else {
    await runGit({ args: ['remote', 'set-url', 'origin', effectiveRemoteUrl], cwd: targetDir });
    if (act === 'push') {
      const cur = await runGit({ args: ['rev-parse', '--abbrev-ref', 'HEAD'], cwd: targetDir });
      const pushBranch = (branch && isSafeGitBranchName(branch)) ? branch : (cur.stdout.trim() || targetBranch);
      const pushed = await runGit({
        args: ['push', 'origin', pushBranch],
        cwd: targetDir,
      });
      if (!pushed.ok) {
        return {
          ok: false,
          error: 'MIRROR_PUSH_FAILED',
          message: pushed.stderr.trim() || pushed.stdout.trim() || 'git push failed.',
          verification,
        };
      }
    } else {
      const fetched = await runGit({ args: ['fetch', '--prune', 'origin'], cwd: targetDir });
      if (!fetched.ok) {
        return {
          ok: false,
          error: 'MIRROR_FETCH_FAILED',
          message: fetched.stderr.trim() || fetched.stdout.trim() || 'git fetch failed.',
          verification,
        };
      }
      const st = await runGit({ args: ['status', '--porcelain'], cwd: targetDir });
      const curBrRes = await runGit({ args: ['rev-parse', '--abbrev-ref', 'HEAD'], cwd: targetDir });
      const curBr = curBrRes.stdout.trim();
      if (!st.stdout.trim() && (!curBr || curBr === targetBranch)) {
        await runGit({ args: ['pull', '--ff-only', 'origin', targetBranch], cwd: targetDir });
      }
    }
  }

  const rev = await runGit({ args: ['rev-parse', '--abbrev-ref', 'HEAD'], cwd: targetDir });
  const sha = await runGit({ args: ['rev-parse', '--short', 'HEAD'], cwd: targetDir });
  const curBranch = rev.stdout.trim() || targetBranch;
  const head = sha.stdout.trim() || null;
  return {
    ok: true,
    action: act,
    cloned: true,
    path: targetDir,
    repository: dest.repository,
    branch: curBranch,
    head,
    verification,
    summary: `${act === 'push' ? 'Pushed' : 'Synced'} ${dest.repository} @ ${curBranch}${head ? ` (${head})` : ''}`,
  };
}

export function parseMirrorRepoCommandArgs(rawArgs = '') {
  const text = String(rawArgs || '').trim();
  if (!text) return { ok: true, action: 'open', workspaceId: null };
  const tokens = text.split(/\s+/).filter(Boolean);
  const first = tokens[0].toLowerCase();
  if (first === 'open' || first === 'settings' || first === 'setup') {
    return { ok: true, action: 'open', workspaceId: tokens[1] || null };
  }
  if (first === 'status') return { ok: true, action: 'status', workspaceId: tokens[1] || null };
  if (first === 'verify' || first === 'check') return { ok: true, action: 'verify', workspaceId: tokens[1] || null };
  if (first === 'sync' || first === 'pull' || first === 'push') {
    return { ok: true, action: 'sync', syncAction: first, workspaceId: tokens[1] || null };
  }
  if (first === 'disable' || first === 'off') {
    return { ok: true, action: 'patch', workspaceId: tokens[1] || null, patch: { enabled: false } };
  }

  const patch = {};
  let workspaceId = null;
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq <= 0) {
      return {
        ok: false,
        error: 'Usage: /mirror-repo [status | verify | sync | push | disable | scope=workspace|shared repo=owner/name key=<vault-label> branch=main subdir=<path> enabled=on|off]',
      };
    }
    const k = tok.slice(0, eq).toLowerCase();
    const v = tok.slice(eq + 1);
    if (k === 'workspace' || k === 'ws') workspaceId = v;
    else if (k === 'scope') patch.scope = v.toLowerCase();
    else if (k === 'repo' || k === 'repository' || k === 'url') patch.repository = v;
    else if (k === 'key' || k === 'token' || k === 'account' || k === 'vault') patch.vaultTokenLabel = v;
    else if (k === 'branch') patch.defaultBranch = v;
    else if (k === 'subdir' || k === 'dir' || k === 'path') patch.localSubdir = v;
    else if (k === 'autosync' || k === 'auto') patch.autoSync = v.toLowerCase();
    else if (k === 'enabled' || k === 'on') patch.enabled = ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
    else return { ok: false, error: `Unknown /mirror-repo option "${k}".` };
  }
  return { ok: true, action: 'patch', workspaceId, patch };
}

export function formatMirrorRepoSummary(workspaceName, resolved) {
  const name = workspaceName || 'Workspace';
  if (!resolved || (!resolved.enabled && !resolved.repository)) {
    return `${name}: Mirror Repo OFF (${resolved?.scope === 'shared' ? 'shared' : 'per-workspace'}) — run /mirror-repo to configure`;
  }
  const st = resolved.enabled ? 'ON' : 'OFF';
  const scope = resolved.scope === 'shared' ? 'shared' : 'per-workspace';
  const repo = resolved.repository || '(no repo)';
  const key = resolved.vaultTokenLabel ? `TEVault:${resolved.vaultTokenLabel}` : '(no TEVault key)';
  const priv = resolved.verified?.private
    ? `verified private · admin=off${resolved.verified.githubAccount ? ` · @${resolved.verified.githubAccount}` : ''}`
    : 'unverified';
  return `${name}: Mirror Repo ${st} (${scope}) · ${repo} · ${key} · ${priv}`;
}

export function buildMirrorRepoAgentInstructions(workspace, resolved, localFolder = '') {
  if (!resolved || !resolved.enabled || !resolved.repository || !resolved.verified?.private) return '';
  const subdir = resolved.localSubdir || `.teharness-mirror/${resolved.repository.split('/')[1] || 'mirror'}`;
  const checkoutHint = localFolder
    ? `${String(localFolder).replace(/[/\\]+$/, '')}/${subdir}`
    : subdir;
  const syncNote = resolved.autoSync === 'on-turn' ? 'auto-synced on turn' : 'manual sync';
  return [
    `Private Mirror GitHub Repo (${resolved.scope === 'shared' ? 'shared across workspaces' : `workspace "${workspace?.name || workspace?.id || 'current'}"`} · ${syncNote}):`,
    `- Repository: ${resolved.repository} (${resolved.htmlUrl || `https://github.com/${resolved.repository}`}; verified strictly private, ${resolved.verified?.tokenKind === 'deploy-key' ? 'single-repo non-admin deploy key' : 'non-admin Fine-Grained PAT'} stored in TEVault under "${resolved.vaultTokenLabel || 'github.com'}").`,
    `- Default branch: ${resolved.defaultBranch || 'main'}. Local mirror folder on this workstation: ${checkoutHint} (check MIRROR-INDEX.md inside if present for mirrored projects).`,
    '- When a Knowledge brief or task references code on another computer, check your local mirror checkout first and run edits, builds, and tests on THIS workstation\'s own CPU instead of making cross-computer calls, then commit and push a feature branch cleanly to this private mirror repo. Never print or embed raw GitHub tokens or SSH keys.',
  ].join('\n');
}

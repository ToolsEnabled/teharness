import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';
import {
  buildMirrorRepoAgentInstructions,
  canonicalizeGithubRepo,
  parseMirrorRepoCommandArgs,
  resolveWorkspaceMirrorRepo,
  provisionScopedMirrorDeployKey,
  syncMirrorRepoLocal,
  verifyMirrorDeployKeySsh,
  verifyMirrorRepoBinding,
} from '../server/lib/workspace-mirror-repo.mjs';

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMockGithubServer(handler) {
  const srv = http.createServer((req, res) => {
    const out = handler(req);
    res.writeHead(out.status || 200, {
      'content-type': 'application/json',
      ...(out.headers || {}),
    });
    res.end(JSON.stringify(out.body ?? {}));
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${srv.address().port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

test('workspace-mirror-repo unit: canonicalization refuses SSH, embedded creds, non-github hosts; slash parser works', () => {
  assert.equal(canonicalizeGithubRepo('acme/my-private-mirror').repository, 'acme/my-private-mirror');
  assert.equal(canonicalizeGithubRepo('https://github.com/acme/my-private-mirror.git').remoteUrl, 'https://github.com/acme/my-private-mirror.git');
  assert.equal(canonicalizeGithubRepo(['git', 'github.com'].join('@') + ':acme/repo.git').code, 'MIRROR_SSH_REFUSED');
  assert.equal(canonicalizeGithubRepo('https://user:' + ['secret', 'github.com'].join('@') + '/acme/repo.git').code, 'MIRROR_EMBEDDED_CREDENTIAL_REFUSED');
  assert.equal(canonicalizeGithubRepo('https://gitlab.com/acme/repo').code, 'MIRROR_HOST_REFUSED');

  assert.deepEqual(parseMirrorRepoCommandArgs(''), { ok: true, action: 'open', workspaceId: null });
  assert.deepEqual(parseMirrorRepoCommandArgs('verify'), { ok: true, action: 'verify', workspaceId: null });
  assert.deepEqual(parseMirrorRepoCommandArgs('sync'), { ok: true, action: 'sync', syncAction: 'sync', workspaceId: null });
  const patched = parseMirrorRepoCommandArgs('scope=shared repo=acme/priv key=gh-key branch=dev enabled=on');
  assert.equal(patched.ok, true);
  assert.equal(patched.action, 'patch');
  assert.deepEqual(patched.patch, {
    scope: 'shared',
    repository: 'acme/priv',
    vaultTokenLabel: 'gh-key',
    defaultBranch: 'dev',
    enabled: true,
  });
});

test('workspace-mirror-repo unit: strict GitHub key scoping refuses public, admin, classic PAT, read-only, and overbroad multi-repo keys; accepts private non-admin single-repo Fine-Grained PAT', async (t) => {
  const mode = {
    repoPrivate: true,
    visibility: 'private',
    archived: false,
    admin: false,
    push: true,
    pull: true,
    oauthScopes: '',
    visibleRepos: [{ full_name: 'acme/priv-mirror' }],
  };
  const gh = await startMockGithubServer((req) => {
    if (req.url === '/user') {
      return {
        status: 200,
        headers: mode.oauthScopes ? { 'x-oauth-scopes': mode.oauthScopes } : {},
        body: { login: 'acme-dev', id: 42 },
      };
    }
    if (req.url === '/repos/acme/priv-mirror') {
      return {
        status: 200,
        body: {
          id: 9001,
          full_name: 'acme/priv-mirror',
          private: mode.repoPrivate,
          visibility: mode.visibility,
          archived: mode.archived,
          disabled: false,
          default_branch: 'main',
          permissions: { admin: mode.admin, push: mode.push, pull: mode.pull },
        },
      };
    }
    if (req.url.startsWith('/user/repos')) {
      return { status: 200, body: mode.visibleRepos };
    }
    return { status: 404, body: { message: 'not found' } };
  });
  t.after(() => gh.close());

  const finePat = 'github_pat_' + '11TESTSAFE0123456789abcdefghijklmnopqrstuvwxyz';

  // 1. Valid scoped private Fine-Grained PAT -> PASS
  const ok = await verifyMirrorRepoBinding({ token: finePat, repository: 'acme/priv-mirror', apiBase: gh.url });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.private, true);
  assert.equal(ok.permissions.admin, false);
  assert.equal(ok.permissions.push, true);
  assert.equal(ok.githubAccount, 'acme-dev');

  // 2. Public repo -> REFUSED
  mode.repoPrivate = false;
  mode.visibility = 'public';
  const pubRef = await verifyMirrorRepoBinding({ token: finePat, repository: 'acme/priv-mirror', apiBase: gh.url });
  assert.equal(pubRef.ok, false);
  assert.equal(pubRef.code, 'MIRROR_REPO_NOT_PRIVATE');
  mode.repoPrivate = true;
  mode.visibility = 'private';

  // 3. Token with Administration permission (admin=true) -> REFUSED (could make repo public or delete it!)
  mode.admin = true;
  const adminRef = await verifyMirrorRepoBinding({ token: finePat, repository: 'acme/priv-mirror', apiBase: gh.url });
  assert.equal(adminRef.ok, false);
  assert.equal(adminRef.code, 'MIRROR_TOKEN_HAS_ADMIN');
  mode.admin = false;

  // 4. Token missing push permission -> REFUSED (agents need push/PR/issues to work freely)
  mode.push = false;
  const roRef = await verifyMirrorRepoBinding({ token: finePat, repository: 'acme/priv-mirror', apiBase: gh.url });
  assert.equal(roRef.ok, false);
  assert.equal(roRef.code, 'MIRROR_TOKEN_MISSING_PUSH');
  mode.push = true;

  // 5. Overbroad Fine-Grained PAT accessing multiple repos -> REFUSED
  mode.visibleRepos = [{ full_name: 'acme/priv-mirror' }, { full_name: 'acme/other-secret-repo' }];
  const multiRef = await verifyMirrorRepoBinding({ token: finePat, repository: 'acme/priv-mirror', apiBase: gh.url });
  assert.equal(multiRef.ok, false);
  assert.equal(multiRef.code, 'MIRROR_TOKEN_OVERBROAD_REPOS');
  mode.visibleRepos = [{ full_name: 'acme/priv-mirror' }];

  // 6. Classic PAT -> REFUSED
  const classicRef = await verifyMirrorRepoBinding({
    token: 'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyz1234',
    repository: 'acme/priv-mirror',
    apiBase: gh.url,
  });
  assert.equal(classicRef.ok, false);
  assert.equal(classicRef.code, 'MIRROR_CLASSIC_PAT_REFUSED');

  // 7. Forbidden destructive classic scope -> REFUSED
  mode.oauthScopes = 'repo, delete_repo';
  const delRef = await verifyMirrorRepoBinding({ token: finePat, repository: 'acme/priv-mirror', apiBase: gh.url });
  assert.equal(delRef.ok, false);
  assert.equal(delRef.code, 'MIRROR_TOKEN_FORBIDDEN_SCOPE');
});

test('hub + TEVault E2E: save GitHub key into TEVault, apply per-workspace vs shared, enforce MicroVM workspace lock, and verify zero secret leakage', async (t) => {
  const stateDir = mkTemp('teharness-mirror-hub-');
  const wsDirA = path.join(stateDir, 'ws-a');
  const wsDirB = path.join(stateDir, 'ws-b');
  fs.mkdirSync(wsDirA, { recursive: true });
  fs.mkdirSync(wsDirB, { recursive: true });

  const ghState = { admin: false, private: true };
  const gh = await startMockGithubServer((req) => {
    if (req.url === '/user') return { status: 200, body: { login: 'mirror-owner', id: 77 } };
    if (req.url === '/repos/mirror-owner/ws-private-mirror') {
      return {
        status: 200,
        body: {
          id: 5511,
          full_name: 'mirror-owner/ws-private-mirror',
          private: ghState.private,
          visibility: ghState.private ? 'private' : 'public',
          archived: false,
          disabled: false,
          default_branch: 'main',
          permissions: { admin: ghState.admin, push: true, pull: true },
        },
      };
    }
    if (req.url.startsWith('/user/repos')) {
      return { status: 200, body: [{ full_name: 'mirror-owner/ws-private-mirror' }] };
    }
    return { status: 404, body: { message: 'not found' } };
  });

  const sharedVaultDir = path.join(stateDir, 'shared-user-vault');
  fs.mkdirSync(sharedVaultDir, { recursive: true, mode: 0o700 });

  const hub = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'preview',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
    mirrorRepoApiBase: gh.url,
    sharedVaultDir,
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close();
    await gh.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const hdrs = { 'content-type': 'application/json', origin: url, ...workspaceAdminHeaders(stateDir) };
  const wsA = (await (await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-mirror-a',
      name: 'Alpha',
      computerId: 'local',
      vaultScope: 'workspace',
      folderAction: { mode: 'existing', computerId: 'local', path: wsDirA },
    }),
  })).json()).workspace;
  const wsB = (await (await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-mirror-b',
      name: 'Beta',
      computerId: 'local',
      vaultScope: 'workspace',
      folderAction: { mode: 'existing', computerId: 'local', path: wsDirB },
    }),
  })).json()).workspace;
  assert.ok(wsA && wsB);

  const secretPat = 'github_pat_' + '11EXACTSECRET9876543210abcdefABCDEF9876543210';

  // 1. Save GitHub API key directly into TEVault and apply to ws-mirror-a (enabled=true triggers live verification!)
  const saveRes = await fetch(`${url}/api/workspaces/${wsA.id}/mirror-repo`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({
      scope: 'workspace',
      enabled: true,
      repository: 'https://github.com/mirror-owner/ws-private-mirror.git',
      defaultBranch: 'main',
      newToken: { label: 'alpha-github-pat', token: secretPat },
    }),
  });
  const saveJson = await saveRes.json();
  assert.equal(saveRes.status, 200, JSON.stringify(saveJson));
  assert.equal(saveJson.ok, true);
  assert.equal(saveJson.mirrorRepo.enabled, true);
  assert.equal(saveJson.mirrorRepo.scope, 'workspace');
  assert.equal(saveJson.mirrorRepo.repository, 'mirror-owner/ws-private-mirror');
  assert.equal(saveJson.mirrorRepo.githubAccount, 'mirror-owner');
  assert.equal(saveJson.mirrorRepo.verified.private, true);
  assert.equal(saveJson.mirrorRepo.verified.admin, false);
  assert.equal(saveJson.mirrorRepo.vaultTokenLabel, 'alpha-github-pat');
  assert.ok(!JSON.stringify(saveJson).includes(secretPat), 'raw GitHub token must NEVER appear in API response');

  // Verify harness-state.json contains ZERO raw token bytes!
  const rawStateDisk = fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8');
  assert.ok(!rawStateDisk.includes(secretPat), 'raw GitHub token must NEVER appear in harness-state.json');

  // 2. GET ws-mirror-a returns the saved TEVault token metadata (zero raw secret)
  const getA = await (await fetch(`${url}/api/workspaces/${wsA.id}/mirror-repo`, { headers: hdrs })).json();
  assert.equal(getA.ok, true);
  assert.ok(getA.vault.tokens.some((tok) => tok.label === 'alpha-github-pat' && tok.githubLogin === 'mirror-owner'));
  assert.ok(!JSON.stringify(getA).includes(secretPat));

  // 3. Per-workspace isolation: ws-mirror-b is still OFF and unaffected by ws-mirror-a!
  const getB = await (await fetch(`${url}/api/workspaces/${wsB.id}/mirror-repo`, { headers: hdrs })).json();
  assert.equal(getB.mirrorRepo.enabled, false);
  assert.equal(getB.mirrorRepo.repository, '');

  // 4. Shared scope: when ws-mirror-a switches to scope='shared' with a shared TEVault key and ws-mirror-b opts into scope='shared', both share it cleanly!
  const shareA = await fetch(`${url}/api/workspaces/${wsA.id}/mirror-repo`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({
      scope: 'shared',
      enabled: true,
      repository: 'mirror-owner/ws-private-mirror',
      newToken: { label: 'shared-github-pat', token: secretPat },
    }),
  });
  assert.equal(shareA.status, 200, JSON.stringify(await shareA.json()));
  const shareB = await fetch(`${url}/api/workspaces/${wsB.id}/mirror-repo`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({ scope: 'shared' }),
  });
  const shareBJson = await shareB.json();
  assert.equal(shareB.status, 200, JSON.stringify(shareBJson));
  assert.equal(shareBJson.mirrorRepo.scope, 'shared');
  assert.equal(shareBJson.mirrorRepo.repository, 'mirror-owner/ws-private-mirror');

  // 5. Admin token refusal live on PATCH/verify!
  ghState.admin = true;
  const adminRef = await fetch(`${url}/api/workspaces/${wsA.id}/mirror-repo/verify`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({}),
  });
  const adminJson = await adminRef.json();
  assert.equal(adminRef.status, 403);
  assert.equal(adminJson.error, 'MIRROR_TOKEN_HAS_ADMIN');
  ghState.admin = false;

  // 6. Agent instructions builder includes private mirror guidance without raw secret
  const inst = buildMirrorRepoAgentInstructions(wsA, saveJson.mirrorRepo, wsDirA);
  assert.match(inst, /mirror-owner\/ws-private-mirror/);
  assert.match(inst, /local mirror checkout/i);
  assert.ok(!inst.includes(secretPat));

  // 7. Isolated workspace locks scope to per-workspace
  const lockedResolved = resolveWorkspaceMirrorRepo(
    { id: 'ws-iso', isolationMode: 'microvm-luks2', mirrorRepo: { scope: 'shared' } },
    { enabled: true, repository: 'mirror-owner/ws-private-mirror' },
  );
  assert.equal(lockedResolved.scope, 'workspace');
  assert.equal(lockedResolved.scopeLocked, true);
  assert.equal(lockedResolved.enabled, false);
});

test('syncMirrorRepoLocal: real git clone/pull/push with ephemeral GIT_ASKPASS leaves zero credentials in .git/config and re-verifies privacy before every sync', async (t) => {
  const dir = mkTemp('teharness-mirror-git-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bareDir = path.join(dir, 'origin.git');
  const seedDir = path.join(dir, 'seed');
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  execFileSync('git', ['init', '--bare', '--initial-branch=main', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' });
  fs.writeFileSync(path.join(seedDir, 'README.md'), 'hello private mirror\n');
  execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Test User']);
  execFileSync('git', ['-C', seedDir, 'add', 'README.md']);
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'push', 'origin', 'HEAD:main'], { stdio: 'ignore' });

  let isPrivate = true;
  const gh = await startMockGithubServer((req) => {
    if (req.url === '/user') return { status: 200, body: { login: 'git-tester', id: 1 } };
    if (req.url === '/repos/git-tester/private-sync') {
      return {
        status: 200,
        body: {
          id: 123,
          full_name: 'git-tester/private-sync',
          private: isPrivate,
          visibility: isPrivate ? 'private' : 'public',
          archived: false,
          disabled: false,
          default_branch: 'main',
          permissions: { admin: false, push: true, pull: true },
        },
      };
    }
    if (req.url.startsWith('/user/repos')) return { status: 200, body: [{ full_name: 'git-tester/private-sync' }] };
    return { status: 404, body: {} };
  });
  t.after(() => gh.close());

  const pat = 'github_pat_' + '11GITSYNCSECRET0123456789abcdef0123456789';
  const rewriteRemoteSpawn = (cmd, args, opts) => {
    // Redirect https://github.com/git-tester/private-sync.git -> local bare repo for offline deterministic test!
    const mapped = args.map((a) => (a === 'https://github.com/git-tester/private-sync.git' ? bareDir : a));
    return execFileSyncSpawn(cmd, mapped, opts);
  };
  const { spawn } = await import('node:child_process');
  const execFileSyncSpawn = (cmd, args, opts) => spawn(cmd, args, opts);

  const synced = await syncMirrorRepoLocal({
    workspaceFolder: wsDir,
    config: { repository: 'git-tester/private-sync', defaultBranch: 'main', localSubdir: 'mirror-local' },
    token: pat,
    action: 'sync',
    apiBase: gh.url,
    spawnImpl: rewriteRemoteSpawn,
  });
  assert.equal(synced.ok, true, JSON.stringify(synced));
  assert.equal(fs.readFileSync(path.join(wsDir, 'mirror-local', 'README.md'), 'utf8'), 'hello private mirror\n');
  const gitConfig = fs.readFileSync(path.join(wsDir, 'mirror-local', '.git', 'config'), 'utf8');
  assert.ok(!gitConfig.includes(pat), '.git/config must NEVER contain the raw GitHub token');

  // If repo flips public on GitHub before next sync -> MUST REFUSE immediately!
  isPrivate = false;
  const blocked = await syncMirrorRepoLocal({
    workspaceFolder: wsDir,
    config: { repository: 'git-tester/private-sync', defaultBranch: 'main', localSubdir: 'mirror-local' },
    token: pat,
    action: 'sync',
    apiBase: gh.url,
    spawnImpl: rewriteRemoteSpawn,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'MIRROR_REPO_NOT_PRIVATE');
});

function startAsyncMockGithubServer(handler) {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = null;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) { try { body = JSON.parse(raw); } catch {} }
      const out = await handler(req, body);
      res.writeHead(out.status || 200, { 'content-type': 'application/json', ...(out.headers || {}) });
      res.end(JSON.stringify(out.body ?? {}));
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) });
    });
  });
}

test('auto-scope deploy key: hub converts existing TEVault GitHub OAuth token into a single-repo non-admin deploy key, refuses public repos & user-wide SSH keys, and syncs cleanly with zero key leaks', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { spawn } = await import('node:child_process');

  const fakeSshGreeting = { text: 'Hi mirror-owner/private-auto! You\'ve successfully authenticated, but GitHub does not provide shell access.\n' };
  const dir = mkTemp('teharness-mirror-dk-');
  const bareDir = path.join(dir, 'origin.git');
  const seedDir = path.join(dir, 'seed');
  const wsDir = path.join(dir, 'ws');
  const stateDir = path.join(dir, 'state');
  const sharedVaultDir = path.join(dir, 'shared-vault');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(sharedVaultDir, { recursive: true, mode: 0o700 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  execFileSync('git', ['init', '--bare', '--initial-branch=main', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'ignore' });
  fs.writeFileSync(path.join(seedDir, 'README.md'), 'private auto-scoped mirror\n');
  execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Test User']);
  execFileSync('git', ['-C', seedDir, 'add', 'README.md']);
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'push', 'origin', 'HEAD:main'], { stdio: 'ignore' });

  const mockSpawn = (cmd, args, opts) => {
    if (cmd === 'ssh') {
      const ee = new EventEmitter();
      ee.stdout = new EventEmitter();
      ee.stderr = new EventEmitter();
      ee.kill = () => {};
      process.nextTick(() => {
        ee.stderr.emit('data', Buffer.from(fakeSshGreeting.text));
        ee.emit('close', 1); // GitHub ssh -T always exits 1 on successful auth greeting
      });
      return ee;
    }
    if (cmd === 'git') {
      const mapped = args.map((a) => (a === (['git', 'github.com'].join('@') + ':mirror-owner/private-auto.git') ? bareDir : a));
      return spawn('git', mapped, opts);
    }
    return spawn(cmd, args, opts);
  };

  let repoPrivate = true;
  const registeredKeys = [];
  const gh = await startAsyncMockGithubServer((req, body) => {
    if (req.url === '/user') {
      return { status: 200, headers: { 'x-oauth-scopes': 'gist, read:org, repo, workflow' }, body: { login: 'mirror-owner', id: 99 } };
    }
    if (req.url === '/repos/mirror-owner/private-auto' && req.method === 'GET') {
      return {
        status: 200,
        body: {
          id: 7777,
          full_name: 'mirror-owner/private-auto',
          private: repoPrivate,
          visibility: repoPrivate ? 'private' : 'public',
          archived: false,
          disabled: false,
          default_branch: 'main',
          owner: { login: 'mirror-owner' },
          permissions: { admin: true, push: true, pull: true },
        },
      };
    }
    if (req.url === '/repos/mirror-owner/private-auto/keys' && req.method === 'POST') {
      const id = 8000 + registeredKeys.length + 1;
      const rec = { id, title: body?.title, key: body?.key, read_only: Boolean(body?.read_only), verified: true };
      registeredKeys.push(rec);
      return { status: 201, body: rec };
    }
    const keyMatch = /^\/repos\/mirror-owner\/private-auto\/keys\/(\d+)$/.exec(req.url || '');
    if (keyMatch && req.method === 'GET') {
      const rec = registeredKeys.find((k) => k.id === Number(keyMatch[1]));
      return rec ? { status: 200, body: rec } : { status: 404, body: { message: 'Not Found' } };
    }
    return { status: 404, body: { message: 'not found' } };
  });
  t.after(() => gh.close());

  const oauthTok = 'gho_' + 'A'.repeat(36);

  // 1. User-wide SSH key greeting (no owner/repo) must be REFUSED!
  const fakePriv = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\nAAAAfakekeymaterial\n-----END OPENSSH PRIVATE KEY-----\n';
  fakeSshGreeting.text = 'Hi mirror-owner! You\'ve successfully authenticated, but GitHub does not provide shell access.\n';
  const userKeyRef = await verifyMirrorDeployKeySsh({ privateKey: fakePriv, repository: 'mirror-owner/private-auto', spawnImpl: mockSpawn });
  assert.equal(userKeyRef.ok, false);
  assert.equal(userKeyRef.code, 'MIRROR_SSH_KEY_NOT_REPO_SCOPED');
  fakeSshGreeting.text = 'Hi mirror-owner/private-auto! You\'ve successfully authenticated, but GitHub does not provide shell access.\n';

  // 2. Public repo must be REFUSED before any deploy key is ever created!
  repoPrivate = false;
  const pubProv = await provisionScopedMirrorDeployKey({ token: oauthTok, repository: 'mirror-owner/private-auto', apiBase: gh.url, spawnImpl: mockSpawn });
  assert.equal(pubProv.ok, false);
  assert.equal(pubProv.code, 'MIRROR_REPO_NOT_PRIVATE');
  assert.equal(registeredKeys.length, 0);
  repoPrivate = true;

  // 3. Hub E2E: save broad github-cli OAuth token in TEVault, then enable shared mirror repo -> auto-mints & binds single-repo deploy key!
  const hub = createHarnessServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'preview',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    disableExternalPasskeyRelay: true,
    operatorAuth: 'transition',
    mirrorRepoApiBase: gh.url,
    mirrorRepoSpawnImpl: mockSpawn,
    sharedVaultDir,
  });
  const { url } = await hub.listen();
  t.after(() => hub.close());

  const hdrs = { 'content-type': 'application/json', origin: url, ...workspaceAdminHeaders(stateDir) };
  const ws = (await (await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-auto-dk',
      name: 'AutoDK',
      computerId: 'local',
      vaultScope: 'workspace',
      folderAction: { mode: 'existing', computerId: 'local', path: wsDir },
    }),
  })).json()).workspace;
  assert.ok(ws);

  // First save the existing broad github-cli OAuth token into TEVault (disabled), then enable using that TEVault key!
  const seedTokRes = await fetch(`${url}/api/workspaces/${ws.id}/mirror-repo`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({
      scope: 'shared',
      enabled: false,
      repository: 'mirror-owner/private-auto',
      newToken: { label: 'github-cli', token: oauthTok },
    }),
  });
  assert.equal(seedTokRes.status, 200);

  const enableRes = await fetch(`${url}/api/workspaces/${ws.id}/mirror-repo`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({
      scope: 'shared',
      enabled: true,
      repository: 'mirror-owner/private-auto',
      vaultTokenLabel: 'github-cli',
    }),
  });
  const enableJson = await enableRes.json();
  assert.equal(enableRes.status, 200, JSON.stringify(enableJson));
  assert.equal(enableJson.ok, true);
  assert.equal(enableJson.mirrorRepo.enabled, true);
  assert.equal(enableJson.mirrorRepo.verified.private, true);
  assert.equal(enableJson.mirrorRepo.verified.admin, false);
  assert.equal(enableJson.mirrorRepo.verified.tokenKind, 'deploy-key');
  assert.equal(enableJson.mirrorRepo.verified.scopedRepoCount, 1);
  assert.equal(enableJson.mirrorRepo.vaultTokenLabel, 'mirror-deploy:mirror-owner/private-auto');
  assert.equal(registeredKeys.length, 1);
  assert.equal(registeredKeys[0].read_only, false);
  assert.ok(!JSON.stringify(enableJson).includes(oauthTok), 'OAuth token must never appear in response');
  assert.ok(!JSON.stringify(enableJson).includes('BEGIN OPENSSH PRIVATE KEY'), 'Deploy private key must never appear in response');

  const rawState = fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8');
  assert.ok(!rawState.includes(oauthTok));
  assert.ok(!rawState.includes('BEGIN OPENSSH PRIVATE KEY'));

  // 4. Re-verifying using the original github-cli label reuses the existing deploy key (no duplicate keys!)
  const reVerify = await (await fetch(`${url}/api/workspaces/${ws.id}/mirror-repo/verify`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ vaultTokenLabel: 'github-cli' }),
  })).json();
  assert.equal(reVerify.ok, true, JSON.stringify(reVerify));
  assert.equal(reVerify.verification.tokenKind, 'deploy-key');
  assert.equal(registeredKeys.length, 1, 'should reuse existing deploy key without creating duplicates');

  // 5. Real git sync using the stored deploy key succeeds and leaves zero private key material in .git/config!
  const syncRes = await fetch(`${url}/api/workspaces/${ws.id}/mirror-repo/sync`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ action: 'sync' }),
  });
  const syncJson = await syncRes.json();
  assert.equal(syncRes.status, 200, JSON.stringify(syncJson));
  assert.equal(syncJson.ok, true);
  assert.ok(fs.existsSync(path.join(syncJson.sync.path, 'README.md')));
  const gitCfg = fs.readFileSync(path.join(syncJson.sync.path, '.git', 'config'), 'utf8');
  assert.ok(!gitCfg.includes('BEGIN OPENSSH PRIVATE KEY'));
  assert.ok(!gitCfg.includes(oauthTok));

  // 6. If the repo is later flipped public on GitHub, sync MUST fail closed with MIRROR_REPO_NOT_PRIVATE!
  repoPrivate = false;
  const blockedSync = await fetch(`${url}/api/workspaces/${ws.id}/mirror-repo/sync`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ action: 'sync' }),
  });
  const blockedJson = await blockedSync.json();
  assert.equal(blockedSync.status, 403);
  assert.equal(blockedJson.error, 'MIRROR_REPO_NOT_PRIVATE');
});

test('workspace-mirror-repo: instructions include MIRROR-INDEX.md, deploy-key & auto-sync wording, and sync pull preserves checked-out feature branch', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { spawn } = await import('node:child_process');
  const { buildMirrorRepoAgentInstructions } = await import('../server/lib/workspace-mirror-repo.mjs');
  const text = buildMirrorRepoAgentInstructions(
    { id: 'ws-1', name: 'Work' },
    {
      scope: 'shared',
      enabled: true,
      autoSync: 'on-turn',
      repository: 'acme/private-mirror',
      htmlUrl: 'https://github.com/acme/private-mirror',
      defaultBranch: 'main',
      localSubdir: '.teharness-mirror/private-mirror',
      vaultTokenLabel: 'mirror-deploy:acme/private-mirror',
      verified: { private: true, admin: false, tokenKind: 'deploy-key' },
    },
    '/srv/work',
  );
  assert.match(text, /auto-synced on turn/);
  assert.match(text, /single-repo non-admin deploy key/);
  assert.match(text, /MIRROR-INDEX\.md/);
  assert.match(text, /\/srv\/work\/\.teharness-mirror\/private-mirror/);

  // Verify sync pull on a clean feature branch fetches origin without clobbering the feature branch
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-mirror-branch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
  execFileSync('git', ['init', '-b', 'main', seed], { stdio: 'ignore' });
  fs.writeFileSync(path.join(seed, 'README.md'), 'v1\n');
  execFileSync('git', ['-C', seed, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, 'remote', 'add', 'origin', bare], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const localDir = path.join(work, '.teharness-mirror', 'private-mirror');
  fs.mkdirSync(path.dirname(localDir), { recursive: true });
  execFileSync('git', ['clone', bare, localDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', localDir, 'checkout', '-b', 'feat/keep-me'], { stdio: 'ignore' });

  // Advance main on remote
  fs.writeFileSync(path.join(seed, 'README.md'), 'v2\n');
  execFileSync('git', ['-C', seed, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-m', 'v2'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, 'push', 'origin', 'main'], { stdio: 'ignore' });

  const fakeSpawn = (cmd, args, opts) => {
    if (cmd === 'ssh') {
      const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
      setImmediate(() => { proc.stderr.write("Hi acme/private-mirror! You've successfully authenticated, but GitHub does not provide shell access.\n"); proc.emit('close', 1, null); });
      return proc;
    }
    if (cmd === 'git') {
      const patchedArgs = args.map((a) => (String(a).includes('github.com:acme/private-mirror') ? bare : a));
      return spawn('git', patchedArgs, opts);
    }
    return spawn(cmd, args, opts);
  };
  const fakeFetch = async (u) => {
    const url = String(u);
    if (url.endsWith('/repos/acme/private-mirror')) {
      return new Response(JSON.stringify({ id: 77, full_name: 'acme/private-mirror', private: true, visibility: 'private', default_branch: 'main' }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 9, read_only: false }), { status: 200 });
  };
  const fakeKey = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n';
  const res = await syncMirrorRepoLocal({
    workspaceFolder: work,
    config: { repository: 'acme/private-mirror', defaultBranch: 'main', localSubdir: '.teharness-mirror/private-mirror' },
    token: fakeKey,
    deployKeyId: 9,
    sourceToken: 'gho_' + 'source_check_fixture',
    githubAccount: 'acme',
    action: 'pull',
    fetchImpl: fakeFetch,
    spawnImpl: fakeSpawn,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.branch, 'feat/keep-me');
  assert.equal(fs.readFileSync(path.join(localDir, 'README.md'), 'utf8').trim(), 'v1', 'feature branch working tree must not be fast-forwarded by main');
  const originHead = execFileSync('git', ['-C', localDir, 'show', 'origin/main:README.md'], { encoding: 'utf8' }).trim();
  assert.equal(originHead, 'v2', 'origin/main must still be fetched');
});

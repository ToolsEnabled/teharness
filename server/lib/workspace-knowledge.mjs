// Atomic per-workspace Knowledge store initializer and binding resolver for TEHarness.
// Mirrors workspace-vault.mjs and adapts the proven workspace-knowledge pattern:
//   - "isolated": dedicated 0700 repo at <stateDir>/knowledge/workspaces/<ws.id>/{config.json,origin.git,repo}
//   - "host": host canonical Knowledge server.json when present; falls back cleanly to isolated on standalone installs.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { effectiveUserHomeDir, nonSeatXdgDir } from './state-migration.mjs';

const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;
const DOCUMENT_MAGIC = '# Knowledge living document v1\n\n';
const ENTRY_END = '\n<!-- /knowledge-entry -->\n\n';
const INITIAL_STAMP = '2026-01-01T00:00:00+00:00';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

function gitValue(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status === 1) return null;
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Cannot inspect workspace Knowledge Git state (${result.status})`);
  return result.stdout.trim();
}

function writePrivateFile(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, mode); } catch { /* best-effort */ }
  }
}

function renderLivingEntry(entry, history = false) {
  const keys = Object.keys(entry).filter((k) => k !== 'text' && entry[k] !== undefined);
  const metaObj = { bytes: Buffer.byteLength(entry.text, 'utf8') };
  for (const k of keys) metaObj[k] = entry[k];
  const canonicalMeta = {};
  for (const k of Object.keys(metaObj).sort()) canonicalMeta[k] = metaObj[k];
  const identity = entry.id || 'checkpoint';
  let prefix = `### ${identity} — ${entry.date}`;
  if (entry.status) prefix += ` — ${entry.status}`;
  prefix += '\n';
  if (entry.id) {
    const anchor = `${history ? 'history-' : ''}${entry.id.toLowerCase()}`;
    prefix += `<a id="${anchor}"></a>\n`;
    if (history) prefix += `<a id="${entry.id.toLowerCase()}"></a>\n`;
  }
  return `${prefix}<!-- knowledge-entry ${JSON.stringify(canonicalMeta)} -->\n${entry.text}${ENTRY_END}`;
}

function renderLivingDocument(current, history = []) {
  return `${DOCUMENT_MAGIC}## CURRENT\n\n${current.map((e) => renderLivingEntry(e, false)).join('')}## HISTORY\n\n${history.map((e) => renderLivingEntry(e, true)).join('')}`;
}

function defaultGettingStartedBrief(workspaceName) {
  const label = typeof workspaceName === 'string' && workspaceName.trim() ? workspaceName.trim() : 'this workspace';
  return renderLivingDocument([
    {
      id: 'D1',
      date: INITIAL_STAMP,
      status: 'reviewed',
      kind: 'state',
      version: '1.0.0',
      text: `Current state for ${label} (projects/getting-started/brief.md): Isolated Knowledge repository initialized with durable project briefs and zero cross-workspace bleed.`,
    },
    {
      id: 'D2',
      date: INITIAL_STAMP,
      status: 'reviewed',
      text: [
        `# Getting Started — ${label}`,
        '',
        '## How to Use Knowledge Here',
        '',
        '- Orient with `project_list` and `project_brief` (`view: "orient"` or `section: "CURRENT"`).',
        '- Record durable preferences, decisions, and milestones with `project_update`.',
        '- Keep briefs concise with `set_state`, `supersede`, `retire`, and `project_reorganize`.',
        '- Nothing in this Knowledge repository is shared outside this workspace.',
      ].join('\n'),
    },
  ]);
}

function defaultIndexMd(workspaceName) {
  const label = typeof workspaceName === 'string' && workspaceName.trim() ? workspaceName.trim() : 'TEHarness Workspace';
  return `# ${label} Knowledge\n\n- \`getting-started\` (active): Workspace orientation and isolated durable briefs\n`;
}

function seedRepository(repo, label) {
  const files = {
    'INDEX.md': defaultIndexMd(label),
    'MANIFEST.json': '{}\n',
    'rules/global.md': renderLivingDocument([]),
    'projects/getting-started/brief.md': defaultGettingStartedBrief(label),
  };
  for (const [relative, body] of Object.entries(files)) {
    const file = path.join(repo, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(file, body, { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const paths = Object.keys(files);
  git(repo, ['add', '--', ...paths]);
  git(repo, [
    '-c', 'user.name=TEHarness Workspace',
    '-c', 'user.email=workspace@localhost',
    'commit', '--only', '-m', 'Initial isolated workspace knowledge', '--', ...paths,
  ]);
}

function initializeKnowledge(root, finalRoot, label, sync = 'off', interior = 'allow') {
  const repo = path.join(root, 'repo');
  const origin = path.join(root, 'origin.git');
  if (!fs.existsSync(path.join(repo, '.git'))) {
    git(root, ['init', '-b', 'main', repo]);
  }
  const head = gitValue(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head) seedRepository(repo, label);
  let url = gitValue(repo, ['config', '--get', 'remote.origin.url']);
  if (!url) {
    if (!fs.existsSync(origin)) git(root, ['init', '--bare', '-b', 'main', origin]);
    git(repo, ['remote', 'add', 'origin', origin]);
    url = origin;
  }
  if (url === origin && !gitValue(origin, ['show-ref', '--verify', '--quiet', 'refs/heads/main'])) {
    git(repo, ['push', '-u', 'origin', 'main']);
  }
  if (root !== finalRoot) {
    url = path.join(finalRoot, 'origin.git');
    git(repo, ['remote', 'set-url', 'origin', url]);
  }
  writePrivateFile(path.join(root, 'config.json'), `${JSON.stringify({
    repo: path.join(finalRoot, 'repo'),
    origin: url,
    sync,
    interior,
    author_name: 'TEHarness Workspace',
    author_email: 'workspace@localhost',
  }, null, 2)}\n`, 0o600);
}

function canonicalizeNearestExisting(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cur = resolved;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return resolved;
    tail.push(path.basename(cur));
    cur = parent;
  }
  const realBase = fs.realpathSync(cur);
  return tail.length ? path.join(realBase, ...tail.reverse()) : realBase;
}

export function ensureIsolatedWorkspaceKnowledge(dir, { workspaceName = 'TEHarness Workspace', sync = 'off', interior = 'allow' } = {}) {
  const root = canonicalizeNearestExisting(dir);
  const configFile = path.join(root, 'config.json');
  const ready = () => fs.existsSync(configFile) && fs.existsSync(path.join(root, 'repo', '.git'));
  if (ready()) return configFile;

  if (!fs.existsSync(root)) {
    fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
    const staging = fs.mkdtempSync(`${root}.init-`);
    try {
      initializeKnowledge(staging, root, workspaceName, sync, interior);
      try { fs.renameSync(staging, root); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code) || !ready()) throw error;
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  } else {
    initializeKnowledge(root, root, workspaceName, sync, interior);
  }
  return configFile;
}

function isExistingFile(candidate) {
  try { return fs.statSync(candidate).isFile(); } catch { return false; }
}

// Local Knowledge MCP install, found by the Knowledge MCP's own layout and never by a machine-specific path:
// <data root>/knowledge-mcp/<install>/server.json, where <data root> is $XDG_DATA_HOME (when absolute) and then
// ~/.local/share, and <install> carries the LOCAL marker (the Knowledge owner launcher serves server.json for exactly
// those installs; the others are remote transports). Several local installs side by side: the newest by name
// (numeric-aware) wins, so an upgrade installed next to the previous one is the one used.
export function discoverLocalKnowledgeInstall({ env = process.env, homeDir } = {}) {
  const roots = [];
  const xdg = nonSeatXdgDir(env?.XDG_DATA_HOME);
  if (xdg) roots.push(path.join(xdg, 'knowledge-mcp'));
  const resolvedHome = homeDir !== undefined
    ? homeDir
    : (typeof env?.HOME === 'string' && env.HOME.trim()
      ? env.HOME.trim()
      : (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()
        ? env.USERPROFILE.trim()
        : (env === process.env ? os.homedir() : '')));
  if (resolvedHome) {
    if (homeDir === undefined) {
      const realHome = effectiveUserHomeDir(env);
      if (realHome && realHome !== resolvedHome) {
        roots.push(path.join(realHome, '.local', 'share', 'knowledge-mcp'));
      }
    }
    roots.push(path.join(resolvedHome, '.local', 'share', 'knowledge-mcp'));
  }
  for (const root of [...new Set(roots.map((item) => path.resolve(item)))]) {
    let names;
    try { names = fs.readdirSync(root); } catch { continue; }
    const installs = names
      .filter((name) => isExistingFile(path.join(root, name, 'LOCAL')) && isExistingFile(path.join(root, name, 'server.json')))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    if (installs.length) return path.join(root, installs[0], 'server.json');
  }
  return null;
}

// Host Knowledge for host-mode workspaces: an explicit TEHARNESS_HOST_KNOWLEDGE_CONFIG that names an existing file
// wins; otherwise the local Knowledge MCP install above. null (no host store) makes resolveWorkspaceKnowledge use the
// workspace's own isolated store.
export function defaultHostKnowledgeConfig(env = process.env, { homeDir } = {}) {
  const explicit = typeof env?.TEHARNESS_HOST_KNOWLEDGE_CONFIG === 'string'
    ? env.TEHARNESS_HOST_KNOWLEDGE_CONFIG.trim()
    : '';
  if (explicit && isExistingFile(explicit)) return path.resolve(explicit);
  return discoverLocalKnowledgeInstall({ env, homeDir });
}

// Precedence (2026-12-05): a fenced folder (family/customer) is always isolated; then an explicit operator choice
// (knowledgeMode) wins; only an unset choice falls back to the isolation tier's default. Before this, a protected
// tier (microvm-luks2 / encrypted-folder) forced an EMPTY isolated store even when the operator chose host Knowledge,
// so the owner's own Personal/Business leads silently lost their Knowledge.
const SYNC_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function readKnowledgeRepoDir(configFile) {
  if (!configFile || !isExistingFile(configFile)) return null;
  try {
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (typeof cfg?.repo === 'string' && cfg.repo.trim() && fs.existsSync(path.join(cfg.repo.trim(), '.git'))) {
      return path.resolve(cfg.repo.trim());
    }
  } catch {}
  return null;
}

function fileLastCommitEpoch(repo, relPath) {
  const out = gitValue(repo, ['log', '-1', '--format=%ct', '--', relPath]);
  const n = Number(out);
  return Number.isFinite(n) ? n : 0;
}

function ensureIndexEntry(repo, slug) {
  const idxPath = path.join(repo, 'INDEX.md');
  const line = `- \`${slug}\` (active): Synced project brief\n`;
  let cur = '';
  try { cur = fs.readFileSync(idxPath, 'utf8'); } catch {}
  if (!cur.includes(`\`${slug}\``)) {
    const next = cur ? (cur.endsWith('\n') ? cur + line : cur + '\n' + line) : `# Knowledge\n\n${line}`;
    writePrivateFile(idxPath, next, 0o600);
    return true;
  }
  return false;
}

function commitPathsIfChanged(repo, relPaths, message) {
  if (!relPaths.length) return false;
  const status = gitValue(repo, ['status', '--porcelain', '--', ...relPaths]);
  if (!status) return false;
  git(repo, ['add', '--', ...relPaths]);
  git(repo, [
    '-c', 'user.name=TEHarness Knowledge Sync',
    '-c', 'user.email=sync@localhost',
    'commit', '--only', '-m', message, '--', ...relPaths,
  ]);
  // Push to local bare origin when configured cleanly (best-effort)
  try {
    const originUrl = gitValue(repo, ['config', '--get', 'remote.origin.url']);
    if (originUrl && !originUrl.includes('://') && fs.existsSync(originUrl)) {
      git(repo, ['push', 'origin', 'HEAD']);
    }
  } catch {}
  return true;
}

/**
 * Selectively synchronize a scoped ("synced") workspace Knowledge repo with Host Knowledge:
 *   - Global rules (`rules/global.md`) are pulled from host when `inheritGlobalRules !== false`.
 *   - Allowlisted project slugs (`syncProjects`) sync two-way by latest git commit timestamp
 *     (never leaking non-allowlisted workspace projects to host, nor unrelated host projects in).
 */
export function syncScopedWorkspaceKnowledge({
  workspaceDir,
  hostConfigFile = null,
  inheritGlobalRules = true,
  syncProjects = [],
  workspaceName = 'TEHarness Workspace',
} = {}) {
  const wsConfig = ensureIsolatedWorkspaceKnowledge(workspaceDir, { workspaceName });
  const wsRepo = readKnowledgeRepoDir(wsConfig);
  const hostRepo = readKnowledgeRepoDir(hostConfigFile);
  if (!wsRepo || !hostRepo) {
    return {
      ok: false,
      synced: false,
      reason: !hostRepo ? 'host_knowledge_unavailable' : 'workspace_knowledge_unavailable',
      pulledGlobalRules: false,
      pulledProjects: [],
      pushedProjects: [],
    };
  }
  const slugs = [...new Set(
    (Array.isArray(syncProjects) ? syncProjects : [])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter((s) => SYNC_SLUG_RE.test(s))
  )].slice(0, 64);

  const wsChanged = [];
  const hostChanged = [];
  let pulledGlobalRules = false;
  const pulledProjects = [];
  const pushedProjects = [];

  if (inheritGlobalRules !== false) {
    const hostGlobal = path.join(hostRepo, 'rules', 'global.md');
    const wsGlobal = path.join(wsRepo, 'rules', 'global.md');
    if (isExistingFile(hostGlobal)) {
      const hostBytes = fs.readFileSync(hostGlobal, 'utf8');
      const wsBytes = isExistingFile(wsGlobal) ? fs.readFileSync(wsGlobal, 'utf8') : null;
      if (wsBytes !== hostBytes) {
        writePrivateFile(wsGlobal, hostBytes, 0o600);
        wsChanged.push('rules/global.md');
        pulledGlobalRules = true;
      }
    }
  }

  for (const slug of slugs) {
    const rel = `projects/${slug}/brief.md`;
    const hostBrief = path.join(hostRepo, 'projects', slug, 'brief.md');
    const wsBrief = path.join(wsRepo, 'projects', slug, 'brief.md');
    const hasHost = isExistingFile(hostBrief);
    const hasWs = isExistingFile(wsBrief);
    if (!hasHost && !hasWs) continue;
    const hostText = hasHost ? fs.readFileSync(hostBrief, 'utf8') : null;
    const wsText = hasWs ? fs.readFileSync(wsBrief, 'utf8') : null;
    if (hasHost && !hasWs) {
      writePrivateFile(wsBrief, hostText, 0o600);
      wsChanged.push(rel);
      if (ensureIndexEntry(wsRepo, slug)) wsChanged.push('INDEX.md');
      pulledProjects.push(slug);
    } else if (hasWs && !hasHost) {
      writePrivateFile(hostBrief, wsText, 0o600);
      hostChanged.push(rel);
      if (ensureIndexEntry(hostRepo, slug)) hostChanged.push('INDEX.md');
      pushedProjects.push(slug);
    } else if (hostText !== wsText) {
      const hostTs = fileLastCommitEpoch(hostRepo, rel) || Math.floor(fs.statSync(hostBrief).mtimeMs / 1000);
      const wsTs = fileLastCommitEpoch(wsRepo, rel) || Math.floor(fs.statSync(wsBrief).mtimeMs / 1000);
      if (wsTs > hostTs) {
        writePrivateFile(hostBrief, wsText, 0o600);
        hostChanged.push(rel);
        if (ensureIndexEntry(hostRepo, slug)) hostChanged.push('INDEX.md');
        pushedProjects.push(slug);
      } else {
        writePrivateFile(wsBrief, hostText, 0o600);
        wsChanged.push(rel);
        if (ensureIndexEntry(wsRepo, slug)) wsChanged.push('INDEX.md');
        pulledProjects.push(slug);
      }
    }
  }

  commitPathsIfChanged(wsRepo, [...new Set(wsChanged)], `Sync scoped workspace Knowledge (${workspaceName})`);
  commitPathsIfChanged(hostRepo, [...new Set(hostChanged)], `Sync allowlisted projects from workspace ${workspaceName}`);

  return {
    ok: true,
    synced: true,
    at: new Date().toISOString(),
    pulledGlobalRules,
    pulledProjects,
    pushedProjects,
    allowlistedProjects: slugs,
  };
}

// Precedence (2026-12-05): a fenced folder (family/customer) is always isolated; then an explicit operator choice
// (knowledgeMode: host | synced | isolated) wins; only an unset choice falls back to host (default) or isolated.
export function workspaceKnowledgeMode(workspace) {
  if (!workspace || typeof workspace !== 'object') return 'host';
  if (workspace.fencedFolder) return 'isolated';
  const explicit = workspace.policy?.knowledgeMode || workspace.knowledgeMode;
  if (explicit === 'host' || explicit === 'synced' || explicit === 'isolated') return explicit;
  if (workspace.isolatedKnowledge === true) return 'isolated';
  if (workspace.isolationMode === 'microvm-luks2' || workspace.isolationMode === 'encrypted-folder') return 'isolated';
  return 'host';
}

export function resolveWorkspaceKnowledge({
  stateDir,
  workspaces = [],
  defaultWorkspaceId = null,
  workspaceId = null,
  ensure = true,
  hostConfigPath = undefined,
} = {}) {
  const id = workspaceId || defaultWorkspaceId || null;
  const workspace = id ? workspaces.find((item) => item?.id === id) : null;
  if (workspaceId && (!SAFE_ID.test(workspaceId) || !workspace)) {
    throw Object.assign(new Error('workspace_not_found'), { code: 'workspace_not_found', status: 404 });
  }

  const mode = workspaceKnowledgeMode(workspace);
  const resolvedHost = hostConfigPath !== undefined ? hostConfigPath : defaultHostKnowledgeConfig();

  if (mode === 'host' && resolvedHost) {
    return {
      workspaceId: id,
      mode: 'host',
      isolated: false,
      knowledgeScope: 'host',
      configFile: resolvedHost,
      dir: path.dirname(resolvedHost),
    };
  }

  if (!id || !SAFE_ID.test(id)) {
    if (resolvedHost) {
      return {
        workspaceId: id,
        mode: 'host',
        isolated: false,
        knowledgeScope: 'host',
        configFile: resolvedHost,
        dir: path.dirname(resolvedHost),
      };
    }
    throw Object.assign(new Error('invalid_workspace'), { code: 'invalid_workspace', status: 400 });
  }

  const rawBaseRoot = path.resolve(stateDir);
  const rawKbRoot = path.join(rawBaseRoot, 'knowledge');
  if (fs.existsSync(rawKbRoot) && fs.lstatSync(rawKbRoot).isSymbolicLink()) {
    throw Object.assign(new Error('knowledge_root_symlink'), { code: 'knowledge_root_symlink', status: 400 });
  }
  const baseRoot = fs.existsSync(rawBaseRoot) ? fs.realpathSync(rawBaseRoot) : rawBaseRoot;
  const kbRoot = path.join(baseRoot, 'knowledge');
  const workspacesBase = path.join(kbRoot, 'workspaces');
  if (fs.existsSync(kbRoot) && fs.lstatSync(kbRoot).isSymbolicLink()) {
    throw Object.assign(new Error('knowledge_root_symlink'), { code: 'knowledge_root_symlink', status: 400 });
  }
  const dir = path.join(workspacesBase, id);
  const rel = path.relative(workspacesBase, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error('knowledge_path_escape'), { code: 'knowledge_path_escape', status: 400 });
  }
  if (workspace?.fencedFolder) {
    const fence = path.resolve(workspace.fencedFolder);
    const fenceRel = path.relative(fence, dir);
    if (!fenceRel || (!fenceRel.startsWith('..') && !path.isAbsolute(fenceRel))) {
      throw Object.assign(new Error('knowledge_inside_fence'), { code: 'knowledge_inside_fence', status: 400 });
    }
  }
  if (ensure) {
    fs.mkdirSync(workspacesBase, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(workspacesBase).isSymbolicLink()) {
      throw Object.assign(new Error('knowledge_workspaces_symlink'), { code: 'knowledge_workspaces_symlink', status: 400 });
    }
  }
  const configFile = ensure
    ? ensureIsolatedWorkspaceKnowledge(dir, { workspaceName: workspace?.name || `Workspace ${id}` })
    : path.join(dir, 'config.json');
  let syncResult = null;
  if (mode === 'synced' && ensure && resolvedHost) {
    try {
      syncResult = syncScopedWorkspaceKnowledge({
        workspaceDir: dir,
        hostConfigFile: resolvedHost,
        inheritGlobalRules: (workspace?.policy?.knowledgeInheritGlobalRules ?? workspace?.knowledgeInheritGlobalRules) !== false,
        syncProjects: workspace?.policy?.knowledgeSyncProjects ?? workspace?.knowledgeSyncProjects ?? [],
        workspaceName: workspace?.name || `Workspace ${id}`,
      });
    } catch (err) {
      syncResult = { ok: false, synced: false, reason: String(err?.message || err) };
    }
  }

  return {
    workspaceId: id,
    mode: mode === 'synced' ? 'synced' : 'isolated',
    isolated: true,
    synced: mode === 'synced',
    syncResult,
    knowledgeScope: mode === 'synced' ? `workspace-synced:${id}` : `workspace:${id}`,
    configFile,
    dir,
  };
}

export function knowledgeEnvironment(scope, env = process.env) {
  const next = { ...env };
  if (scope?.isolated) {
    delete next.KNOWLEDGE_OWNER_CONFIG;
    delete next.KNOWLEDGE_OWNER_PID;
    delete next.KNOWLEDGE_OWNER_START;
    next.TEHARNESS_KNOWLEDGE_ISOLATED = '1';
    if (scope.configFile) next.TEHARNESS_KNOWLEDGE_CONFIG = scope.configFile;
    if (scope.workspaceId) next.TEHARNESS_WORKSPACE_ID = scope.workspaceId;
  }
  return next;
}

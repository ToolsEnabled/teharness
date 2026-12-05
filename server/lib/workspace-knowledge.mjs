// Atomic per-workspace Knowledge store initializer and binding resolver for TEHarness.
// Mirrors workspace-vault.mjs and adapts the proven workspace-knowledge pattern:
//   - "isolated": dedicated 0700 repo at <stateDir>/knowledge/workspaces/<ws.id>/{config.json,origin.git,repo}
//   - "host": host canonical Knowledge server.json when present; falls back cleanly to isolated on standalone installs.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  const xdg = typeof env?.XDG_DATA_HOME === 'string' ? env.XDG_DATA_HOME.trim() : '';
  if (xdg && path.isAbsolute(xdg)) roots.push(path.join(xdg, 'knowledge-mcp'));
  const resolvedHome = homeDir !== undefined
    ? homeDir
    : (typeof env?.HOME === 'string' && env.HOME.trim()
      ? env.HOME.trim()
      : (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()
        ? env.USERPROFILE.trim()
        : (env === process.env ? os.homedir() : '')));
  if (resolvedHome) roots.push(path.join(resolvedHome, '.local', 'share', 'knowledge-mcp'));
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
export function workspaceKnowledgeMode(workspace) {
  if (!workspace || typeof workspace !== 'object') return 'host';
  if (workspace.fencedFolder) return 'isolated';
  if (workspace.knowledgeMode === 'host') return 'host';
  if (workspace.knowledgeMode === 'isolated' || workspace.isolatedKnowledge === true) return 'isolated';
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

  return {
    workspaceId: id,
    mode: 'isolated',
    isolated: true,
    knowledgeScope: `workspace:${id}`,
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

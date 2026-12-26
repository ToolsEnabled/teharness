'use strict';

// Shared worker MCP resolver for TEHarness instances across ALL 5 Fleet worker runtimes
// (host Claude/Codex, OpenShell, Pi, ACP/Grok, and remote connected-computer workers).
//
// Resolves BOTH `knowledge` (1.8.1) and `tevault` (0.3.2) from the sealed product tree
// and the active TEHarness instance root, strictly honoring workspace isolation:
//   - Owner Business/Desktop (`ownerKnowledgeAllowed !== false`):
//       knowledge -> `<instanceRoot>/knowledge/config.json`
//       tevault   -> `<instanceRoot>/vault/vault.config.json` (`mode: "external"`) or `<instanceRoot>/vault`
//   - Customer VM (`mode: "instance"`):
//       knowledge -> `<instanceRoot>/knowledge/config.json`
//       tevault   -> `<instanceRoot>/vault` (preserving RAM-only bind-mounted `vault.key`)
//   - Isolated Family / Fenced Personal workspaces (`ownerKnowledgeAllowed === false` or `fencedFolder`):
//       knowledge -> `<instanceRoot>/knowledge/workspaces/<spaceId>/config.json` (when `ownerKnowledgeAllowed === false`)
//       tevault   -> `<instanceRoot>/vault/workspaces/<spaceId>/` (always outside `fencedFolder`!)
//   - Standalone Fleet outside a TEHarness instance (no `instanceRoot` with knowledge/vault):
//       returns empty `{ knowledge: null, tevault: null, vaultEnv: {}, mcpServers: {} }`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PRODUCT_TREE = path.resolve(__dirname, '..', '..', '..', '..', '..');
const SAFE_SPACE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const PRINCIPAL_RE = /^[A-Za-z0-9_.:-]{1,120}$/;

function writePrivateFile(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, mode); } catch { /* best-effort */ }
  }
}

function readJsonIf(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function sanitizePrincipal(raw, fallback = 'worker') {
  const clean = String(raw || '').replace(/[^A-Za-z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 110);
  if (clean && PRINCIPAL_RE.test(clean)) return clean;
  return fallback;
}

function workspaceSlug(scope) {
  const rawId = typeof scope?.spaceId === 'string' ? scope.spaceId.trim() : '';
  if (rawId && SAFE_SPACE_RE.test(rawId) && !rawId.includes('..')) return rawId;
  const seed = String(scope?.fencedFolder || scope?.accountId || rawId || 'workspace');
  return `ws-${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16)}`;
}

function assertOutsideFence(target, fencedFolder, label) {
  if (!fencedFolder) return;
  const fence = path.resolve(fencedFolder);
  const rel = path.relative(fence, target);
  if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error(`${label} must stay outside fencedFolder`);
  }
}

function assertCleanSubdir(baseDir, slug, label) {
  const target = path.join(baseDir, slug);
  const rel = path.relative(baseDir, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${label} escaped workspaces root`);
  }
  return target;
}

function ensureIsolatedVaultDirSync(dir, principal) {
  const home = path.resolve(dir);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(home, 0o700); } catch { /* best-effort */ }
  }
  const st = fs.lstatSync(home);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('isolated vault home must be a real directory');
  const scopeFile = path.join(home, 'scope.json');
  if (!fs.existsSync(scopeFile)) {
    writePrivateFile(scopeFile, `${JSON.stringify({
      version: 1,
      default: 'all',
      allow: [],
      deny: ['personal.claude.test'],
      grants: [],
      records: {},
      identity: { toolsEnabledAccounts: [principal], neverGrant: [] },
    }, null, 2)}\n`, 0o600);
  }
  return { home, keyFile: path.join(home, 'vault.key'), policyFile: scopeFile };
}

function hasInstanceStateDirs(dir) {
  return Boolean(dir && (fs.existsSync(path.join(dir, 'knowledge')) || fs.existsSync(path.join(dir, 'vault'))));
}

function findInstanceRoot({ env = process.env, stateRoot = null } = {}) {
  for (const key of ['TEAA_INSTANCE_ROOT', 'TESI_INSTANCE_ROOT']) {
    const raw = typeof env?.[key] === 'string' ? env[key].trim() : '';
    if (raw && path.isAbsolute(raw)) {
      const resolved = path.resolve(raw);
      if (fs.existsSync(resolved)) return resolved;
    }
  }
  if (typeof stateRoot === 'string' && path.isAbsolute(stateRoot)) {
    const normState = path.resolve(stateRoot);
    if (path.basename(normState) === 'fleet') {
      const parent = path.dirname(normState);
      if (hasInstanceStateDirs(parent)) return parent;
    }
  }
  const cfgRaw = typeof env?.TOOLSENABLED_COMPUTERS_CONFIG === 'string' ? env.TOOLSENABLED_COMPUTERS_CONFIG.trim() : '';
  if (cfgRaw && path.isAbsolute(cfgRaw)) {
    const cfgDir = path.dirname(path.resolve(cfgRaw));
    if (hasInstanceStateDirs(cfgDir)) return cfgDir;
    const nestedInstance = path.join(cfgDir, 'instance');
    if (hasInstanceStateDirs(nestedInstance)) return nestedInstance;
    const siblingInstance = path.join(path.dirname(cfgDir), 'instance');
    if (hasInstanceStateDirs(siblingInstance)) return siblingInstance;
  }
  const tokRaw = typeof env?.TESI_CONNECTED_COMPUTER_TOKEN_FILE === 'string' ? env.TESI_CONNECTED_COMPUTER_TOKEN_FILE.trim() : '';
  if (tokRaw && path.isAbsolute(tokRaw)) {
    let cur = path.dirname(path.resolve(tokRaw));
    for (let depth = 0; depth < 4 && cur && cur !== path.dirname(cur); depth++, cur = path.dirname(cur)) {
      if (hasInstanceStateDirs(cur)) return cur;
      const sib = path.join(cur, 'instance');
      if (hasInstanceStateDirs(sib)) return sib;
    }
  }
  return null;
}

function workerWorkspaceScope(spec = null, env = process.env) {
  if (spec?.workspaceScope && typeof spec.workspaceScope === 'object') return spec.workspaceScope;
  const raw = env?.TESI_WORKSPACE_SCOPE_JSON;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* ignore malformed env */ }
  }
  if (env?.TESI_WORKSPACE_FENCED_FOLDER || env?.TESI_WORKSPACE_ID) {
    return {
      spaceId: env.TESI_WORKSPACE_ID || null,
      fencedFolder: env.TESI_WORKSPACE_FENCED_FOLDER || null,
    };
  }
  return null;
}

function resolveWorkerVault({ instanceRoot, workspaceScope, principal }) {
  const vaultBase = path.join(instanceRoot, 'vault');
  const isolated = workspaceScope?.ownerKnowledgeAllowed === false || Boolean(workspaceScope?.fencedFolder);
  if (isolated) {
    if (fs.existsSync(vaultBase) && fs.lstatSync(vaultBase).isSymbolicLink()) return null;
    const workspacesBase = path.join(vaultBase, 'workspaces');
    fs.mkdirSync(workspacesBase, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(workspacesBase).isSymbolicLink()) return null;
    const slug = workspaceSlug(workspaceScope);
    const target = assertCleanSubdir(workspacesBase, slug, 'isolated workspace vault');
    assertOutsideFence(target, workspaceScope?.fencedFolder, 'isolated workspace vault');
    const created = ensureIsolatedVaultDirSync(target, principal);
    return {
      kind: 'workspace-isolated',
      home: created.home,
      keyFile: created.keyFile,
      policyFile: created.policyFile,
      principal,
      groups: 'use,admin',
    };
  }
  if (!fs.existsSync(vaultBase) || fs.lstatSync(vaultBase).isSymbolicLink()) return null;
  const cfgFile = path.join(vaultBase, 'vault.config.json');
  const cfg = readJsonIf(cfgFile);
  if (cfg && cfg.mode === 'external' && typeof cfg.home === 'string' && path.isAbsolute(cfg.home)) {
    const extHome = path.resolve(cfg.home);
    const keyFile = typeof cfg.keyFile === 'string' && path.isAbsolute(cfg.keyFile)
      ? path.resolve(cfg.keyFile)
      : path.join(extHome, 'vault.key');
    const policyFile = typeof cfg.policyFile === 'string' && path.isAbsolute(cfg.policyFile)
      ? path.resolve(cfg.policyFile)
      : null;
    const chosenPrincipal = typeof cfg.principal === 'string' && PRINCIPAL_RE.test(cfg.principal)
      ? cfg.principal
      : principal;
    return {
      kind: 'external',
      home: extHome,
      keyFile,
      policyFile,
      principal: chosenPrincipal,
      groups: typeof cfg.groups === 'string' && cfg.groups ? cfg.groups : 'use,admin',
    };
  }
  const keyFile = path.join(vaultBase, 'vault.key');
  const policyPath = fs.existsSync(path.join(vaultBase, 'lead-policy.json'))
    ? path.join(vaultBase, 'lead-policy.json')
    : (fs.existsSync(path.join(vaultBase, 'scope.json')) ? path.join(vaultBase, 'scope.json') : null);
  const policyObj = policyPath ? readJsonIf(policyPath) : null;
  const chosenPrincipal = typeof policyObj?.identity?.toolsEnabledAccounts?.[0] === 'string'
    && PRINCIPAL_RE.test(policyObj.identity.toolsEnabledAccounts[0])
    ? policyObj.identity.toolsEnabledAccounts[0]
    : principal;
  if (!fs.existsSync(keyFile) && !fs.existsSync(path.join(vaultBase, 'vault.enc')) && !policyPath) return null;
  return {
    kind: 'instance',
    home: vaultBase,
    keyFile,
    policyFile: policyPath,
    principal: chosenPrincipal,
    groups: 'use,admin',
  };
}

function vaultEnvVars(binding) {
  if (!binding) return {};
  return {
    TEAA_VAULT_HOME: binding.home,
    TEVAULT_HOME: binding.home,
    TEAA_VAULT_KEY_FILE: binding.keyFile,
    TEVAULT_KEY_FILE: binding.keyFile,
    TEAA_VAULT_GROUPS: binding.groups || 'use,admin',
    TEVAULT_GROUPS: binding.groups || 'use,admin',
    TEAA_VAULT_PRINCIPAL: binding.principal,
    TEVAULT_PRINCIPAL: binding.principal,
    ...(binding.policyFile ? {
      TEAA_VAULT_LEAD_POLICY: binding.policyFile,
      TEVAULT_LEAD_POLICY: binding.policyFile,
    } : {}),
  };
}

function resolveWorkerInstanceMcps({
  env = process.env,
  stateRoot = null,
  workspaceScope = null,
  nodeId = null,
  nodeBin = process.execPath,
  pythonBin = 'python3',
  productTree = PRODUCT_TREE,
  includeToolkits = false,
} = {}) {
  if (env?.TESI_DISABLE_WORKER_INSTANCE_MCPS === '1') {
    return { instanceRoot: null, knowledge: null, tevault: null, vaultEnv: {}, mcpServers: {} };
  }
  const instanceRoot = findInstanceRoot({ env, stateRoot });
  if (!instanceRoot) {
    return { instanceRoot: null, knowledge: null, tevault: null, vaultEnv: {}, mcpServers: {} };
  }
  const scope = workspaceScope || workerWorkspaceScope(null, env);
  const workerPrincipal = sanitizePrincipal(nodeId ? `worker-${nodeId}` : 'worker');
  const mcpServers = {};

  // 1. Knowledge MCP
  let knowledge = null;
  const knowledgePy = path.join(productTree, 'vendor', 'knowledge', 'knowledge.py');
  if (fs.existsSync(knowledgePy)) {
    try {
      const { resolveKnowledgeConfig } = require(path.join(productTree, 'src', 'workspace-knowledge.mjs'));
      const { configFile } = resolveKnowledgeConfig({ instanceRoot, workspaceTargets: scope });
      if (fs.existsSync(configFile)) {
        knowledge = {
          command: pythonBin,
          args: ['-I', '-B', knowledgePy, '--config', configFile, '--owner-launch', '--actor-env'],
          env: { TESI_LEAD_NAME: workerPrincipal },
        };
        mcpServers.knowledge = knowledge;
      }
    } catch { /* fail closed for knowledge if isolated workspace cannot be prepared */ }
  }

  // 2. TEVault 0.3.2 MCP + vault env for tesi_toolkits
  let tevault = null;
  let vaultEnv = {};
  const tevaultBin = path.join(productTree, 'vendor', 'teaa-vault', 'bin', 'tevault.js');
  if (fs.existsSync(tevaultBin)) {
    try {
      const binding = resolveWorkerVault({ instanceRoot, workspaceScope: scope, principal: workerPrincipal });
      if (binding) {
        vaultEnv = vaultEnvVars(binding);
        tevault = {
          command: nodeBin,
          args: [tevaultBin, 'mcp'],
          env: { ...vaultEnv },
        };
        mcpServers.tevault = tevault;
      }
    } catch { /* fail closed for vault if isolated workspace cannot be prepared */ }
  }

  let toolkits = null;
  if (includeToolkits && env?.TESI_DISABLE_TOOLKITS_MCP !== '1') {
    try {
      const bundledTool = path.join(productTree, 'vendor', 'first-party-toolsets', 'bin', 'tesi-tool');
      const candidates = env?.TESI_TOOL_BIN ? [env.TESI_TOOL_BIN] : [bundledTool, '/usr/local/bin/tesi-tool'];
      const toolBin = candidates.find(binPath => {
        try { return Boolean(binPath) && fs.statSync(binPath).isFile() && fs.readFileSync(binPath, 'utf8').includes('mcp-hub'); }
        catch { return false; }
      }) || null;
      if (toolBin) {
        const adjacent = path.dirname(path.dirname(toolBin));
        const workspaceTarget = scope?.fencedFolder || env?.TESI_WORKSPACE_FENCED_FOLDER || env?.TESI_WORKSPACE || instanceRoot;
        toolkits = {
          command: pythonBin,
          args: ['-I', '-B', toolBin, 'mcp-hub'],
          env: {
            TESI_WORKSPACE: workspaceTarget,
            ...vaultEnv,
            ...(scope?.spaceId ? { TESI_WORKSPACE_ID: scope.spaceId } : {}),
            ...(scope?.fencedFolder ? { TESI_WORKSPACE_FENCED_FOLDER: scope.fencedFolder } : {}),
            ...(env?.TESI_OPEN_IN_BROWSER ? { TESI_OPEN_IN_BROWSER: env.TESI_OPEN_IN_BROWSER } : {}),
            ...(env?.TESI_TOOLSETS_SOURCE ? { TESI_TOOLSETS_SOURCE: env.TESI_TOOLSETS_SOURCE }
              : fs.existsSync(path.join(adjacent, 'toolsets.sqlite')) ? { TESI_TOOLSETS_SOURCE: adjacent } : {}),
          },
        };
        mcpServers.tesi_toolkits = toolkits;
      }
    } catch { /* fail closed for toolkits */ }
  }

  return { instanceRoot, knowledge, tevault, ...(includeToolkits ? { toolkits } : {}), vaultEnv, mcpServers };
}

function codexExtraServerOverrides(name, entry) {
  if (!name || !entry || typeof entry.command !== 'string') return [];
  const key = `mcp_servers.${name}`;
  return [
    '-c', `${key}.command=${JSON.stringify(entry.command)}`,
    '-c', `${key}.args=${JSON.stringify(Array.isArray(entry.args) ? entry.args : [])}`,
    ...Object.entries(entry.env || {}).flatMap(([envKey, val]) => ['-c', `${key}.env.${envKey}=${JSON.stringify(String(val))}`]),
    '-c', `${key}.startup_timeout_sec=30`,
    '-c', `${key}.tool_timeout_sec=900`,
    '-c', `${key}.default_tools_approval_mode="approve"`,
    '-c', `${key}.required=true`,
  ];
}

module.exports = Object.freeze({
  PRODUCT_TREE,
  findInstanceRoot,
  workerWorkspaceScope,
  resolveWorkerInstanceMcps,
  codexExtraServerOverrides,
});

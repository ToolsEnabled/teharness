/**
 * toolbuilder.mjs — Shared ToolBuilder catalog loader, custom-toolset store
 * (~/.config/toolsenabled/toolsets/), resolution engine, and /toolsengine command
 * handler shared with TESolo per ToolBuilder Shared Contract v1.
 *
 * Strictly public-clean with zero personal data.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CATALOG_PATH = path.join(LIB_DIR, 'toolbuilder-catalog.v1.json');

export const TOOLSET_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const BUILTIN_TOOLSETS = Object.freeze(['default', 'minimal', 'on', 'full', 'off']);
export const VALID_BASES = Object.freeze(['default', 'minimal', 'on', 'full', 'empty']);
export const RESERVED_TOOLSET_NAMES = Object.freeze(new Set([
  'default', 'off', 'minimal', 'on', 'full', 'list', 'set-default',
  'status', 'default-toolset', 'empty', 'help', 'reset',
]));
const MAX_TOOLSET_FILE_BYTES = 262_144; // 256 KiB
const MAX_TOOL_IDS = 1000;
const MAX_DESC_CHARS = 240;
const FULL_EXCLUDED_OPT_IN = new Set(['knowledge', 'fleet', 'sandbox']);

let cachedCatalog = null;
let cachedLegacyMap = null;
let cachedToolsById = null;

export function loadToolBuilderCatalog() {
  if (cachedCatalog) return cachedCatalog;
  const raw = fs.readFileSync(CATALOG_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  const legacyMap = new Map();
  const byId = new Map();
  for (const tool of Array.isArray(parsed.tools) ? parsed.tools : []) {
    if (!tool?.id) continue;
    byId.set(tool.id, tool);
    legacyMap.set(tool.id, tool.id);
    for (const alias of Array.isArray(tool.legacyIds) ? tool.legacyIds : []) {
      if (typeof alias === 'string' && alias.trim()) {
        legacyMap.set(alias.trim(), tool.id);
      }
    }
  }
  cachedCatalog = parsed;
  cachedLegacyMap = legacyMap;
  cachedToolsById = byId;
  return parsed;
}

export function normalizeToolId(id) {
  loadToolBuilderCatalog();
  const raw = String(id || '').trim();
  if (!raw) return '';
  return cachedLegacyMap.get(raw) || raw;
}

export function resolveConfigRoot(env = process.env) {
  const xdg = String(env?.XDG_CONFIG_HOME || '').trim();
  if (xdg && path.isAbsolute(xdg)) return xdg;
  const home = String(env?.HOME || '').trim() || os.homedir();
  return path.join(home, '.config');
}

export function defaultPrimaryToolsetsDir(env = process.env) {
  return path.join(resolveConfigRoot(env), 'toolsenabled', 'toolsets');
}

export function defaultCompatToolsetsDir(env = process.env) {
  return path.join(resolveConfigRoot(env), 'tesolo', 'toolsets');
}

function isInsideDir(candidate, root) {
  if (!candidate || !root) return false;
  try {
    const a = path.resolve(candidate);
    const b = path.resolve(root);
    return a === b || a.startsWith(b + path.sep);
  } catch {
    return false;
  }
}

function assertSafeDir(dirPath, { workspace = null, create = false } = {}) {
  const resolved = path.resolve(dirPath);
  if (workspace && isInsideDir(resolved, workspace)) {
    throw new Error('ToolBuilder config directory cannot reside inside the active workspace.');
  }
  if (create) {
    // Ensure parent exists first, then create target with 0700.
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(resolved, 0o700); } catch {}
  }
  let lst;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT' && !create) return false;
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error('ToolBuilder config directory must be a regular directory (not a symlink).');
  }
  if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
    throw new Error('ToolBuilder config directory must be owned by the current user.');
  }
  if (process.platform !== 'win32' && (lst.mode & 0o022) !== 0) {
    throw new Error('ToolBuilder config directory must not be group- or world-writable.');
  }
  return true;
}

function readRegularJsonFile(filePath) {
  let fd;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ELOOP') throw new Error(`Refusing symlink toolset file: ${path.basename(filePath)}`);
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > MAX_TOOLSET_FILE_BYTES) {
      throw new Error(`Toolset file exceeds ${MAX_TOOLSET_FILE_BYTES} bytes limit.`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return JSON.parse(buf.subarray(0, offset).toString('utf8'));
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function atomicWritePrivateJson(filePath, payload) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmp = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(content, 'utf8') > MAX_TOOLSET_FILE_BYTES) {
    throw new Error('Toolset payload exceeds 256 KiB limit.');
  }
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, filePath);
}

export function normalizeCustomToolsetName(rawName) {
  return String(rawName || '').trim().toLowerCase();
}

export function validateCustomToolsetName(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!trimmed || trimmed !== trimmed.toLowerCase() || !TOOLSET_NAME_RE.test(trimmed)) {
    throw new Error('Toolset name must be 1-40 lowercase letters, digits, underscores, or hyphens (starting with a letter or digit).');
  }
  if (RESERVED_TOOLSET_NAMES.has(trimmed)) {
    throw new Error(`"${trimmed}" is a reserved toolset name. Choose another name (e.g. custom1).`);
  }
  return trimmed;
}

export function isToolBuilderV1Record(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (obj.schemaVersion !== 1) return false;
  if (typeof obj.name !== 'string' || !TOOLSET_NAME_RE.test(obj.name)) return false;
  if (!VALID_BASES.includes(obj.base)) return false;
  if (!Array.isArray(obj.enabledTools) || !Array.isArray(obj.disabledTools)) return false;
  return true;
}

export function isLegacyMcpConnectorFile(obj) {
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && obj.schemaVersion !== 1 && obj.mcpServers && typeof obj.mcpServers === 'object');
}

function normalizeIdList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = new Set();
  for (const item of rawList) {
    const id = normalizeToolId(item);
    if (id) out.add(id);
    if (out.size >= MAX_TOOL_IDS) break;
  }
  return [...out].sort();
}

function sanitizeToolsetRecord(raw, expectedName = null) {
  if (!isToolBuilderV1Record(raw)) return null;
  const name = normalizeCustomToolsetName(raw.name);
  if (RESERVED_TOOLSET_NAMES.has(name)) return null;
  if (expectedName && name !== expectedName) return null;
  const disabledTools = normalizeIdList(raw.disabledTools);
  const disabledSet = new Set(disabledTools);
  const enabledTools = normalizeIdList(raw.enabledTools).filter((id) => !disabledSet.has(id));
  const description = String(raw.description || '').replace(/\s+/g, ' ').trim().slice(0, MAX_DESC_CHARS);
  return {
    schemaVersion: 1,
    name,
    description,
    base: raw.base,
    enabledTools,
    disabledTools,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt.trim()
      : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}

export function resolvePresetTools(presetName, catalog = loadToolBuilderCatalog()) {
  const norm = String(presetName || 'default').trim().toLowerCase();
  const tools = Array.isArray(catalog?.tools) ? catalog.tools : [];
  if (norm === 'off' || norm === 'empty') return new Set();
  if (norm === 'minimal') {
    return new Set(tools.filter((t) => t.rawCore === true).map((t) => t.id));
  }
  if (norm === 'default' || norm === 'on') {
    return new Set(tools.filter((t) => t.defaultEnabled === true).map((t) => t.id));
  }
  if (norm === 'full') {
    return new Set(
      tools
        .filter((t) => t.availableNow === true && !FULL_EXCLUDED_OPT_IN.has(t.optInGroup))
        .map((t) => t.id),
    );
  }
  return null;
}

export function createToolBuilderStore({
  primaryDir = null,
  compatDir = null,
  env = process.env,
} = {}) {
  const getPrimaryDir = () => primaryDir || defaultPrimaryToolsetsDir(env);
  const getCompatDir = () => compatDir || defaultCompatToolsetsDir(env);
  const catalog = loadToolBuilderCatalog();

  function loadOneFromDir(dir, name, { workspace = null } = {}) {
    if (!dir) return null;
    try {
      if (!assertSafeDir(dir, { workspace, create: false })) return null;
    } catch {
      return null;
    }
    const filePath = path.join(dir, `${name}.json`);
    let parsed;
    try {
      parsed = readRegularJsonFile(filePath);
    } catch {
      return null;
    }
    if (!parsed || isLegacyMcpConnectorFile(parsed)) return null;
    return sanitizeToolsetRecord(parsed, name);
  }

  function getToolset(rawName, { workspace = null } = {}) {
    const name = normalizeCustomToolsetName(rawName);
    if (!name || !TOOLSET_NAME_RE.test(name) || RESERVED_TOOLSET_NAMES.has(name)) return null;
    return loadOneFromDir(getPrimaryDir(), name, { workspace })
      || loadOneFromDir(getCompatDir(), name, { workspace });
  }

  function listCustomToolsets({ workspace = null } = {}) {
    const found = new Map();
    const scanDir = (dir, source) => {
      if (!dir) return;
      try {
        if (!assertSafeDir(dir, { workspace, create: false })) return;
      } catch {
        return;
      }
      let entries;
      try { entries = fs.readdirSync(dir); } catch { return; }
      for (const entry of entries) {
        if (!entry.endsWith('.json') || entry === 'default-toolset.json' || entry.startsWith('.')) continue;
        const stem = entry.slice(0, -5);
        if (!TOOLSET_NAME_RE.test(stem) || RESERVED_TOOLSET_NAMES.has(stem)) continue;
        if (found.has(stem)) continue;
        try {
          const parsed = readRegularJsonFile(path.join(dir, entry));
          if (!parsed || isLegacyMcpConnectorFile(parsed)) continue;
          const clean = sanitizeToolsetRecord(parsed, stem);
          if (clean) found.set(stem, { ...clean, storageSource: source });
        } catch {}
      }
    };
    scanDir(getPrimaryDir(), 'primary');
    scanDir(getCompatDir(), 'compat');
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function getDefaultToolset({ workspace = null } = {}) {
    const dir = getPrimaryDir();
    try {
      if (!assertSafeDir(dir, { workspace, create: false })) return 'default';
      const parsed = readRegularJsonFile(path.join(dir, 'default-toolset.json'));
      const candidate = normalizeCustomToolsetName(parsed?.default);
      if (!candidate) return 'default';
      if (BUILTIN_TOOLSETS.includes(candidate)) return candidate;
      if (getToolset(candidate, { workspace })) return candidate;
      return 'default';
    } catch {
      return 'default';
    }
  }

  function setDefaultToolset(rawName, { workspace = null } = {}) {
    const target = normalizeCustomToolsetName(rawName);
    if (!target) throw new Error('Specify a toolset name (default, minimal, on, full, off, or a saved custom toolset).');
    if (!BUILTIN_TOOLSETS.includes(target) && !getToolset(target, { workspace })) {
      throw new Error(`Toolset "${target}" does not exist. Use /toolsengine list or /toolbuilder to create it.`);
    }
    const dir = getPrimaryDir();
    assertSafeDir(dir, { workspace, create: true });
    atomicWritePrivateJson(path.join(dir, 'default-toolset.json'), { default: target });
    return target;
  }

  function saveToolset({ name: rawName, description = '', base = 'default', enabledTools = [], disabledTools = [] }, { workspace = null } = {}) {
    const name = validateCustomToolsetName(rawName);
    const normBase = String(base || 'default').trim().toLowerCase();
    if (!VALID_BASES.includes(normBase)) {
      throw new Error(`Invalid base preset "${base}". Choose one of: ${VALID_BASES.join(', ')}.`);
    }
    const cleanDisabled = normalizeIdList(disabledTools);
    const disabledSet = new Set(cleanDisabled);
    const cleanEnabled = normalizeIdList(enabledTools).filter((id) => !disabledSet.has(id));
    const cleanDesc = String(description || '').replace(/\s+/g, ' ').trim().slice(0, MAX_DESC_CHARS);
    const record = {
      schemaVersion: 1,
      name,
      description: cleanDesc,
      base: normBase,
      enabledTools: cleanEnabled,
      disabledTools: cleanDisabled,
      updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };
    const dir = getPrimaryDir();
    assertSafeDir(dir, { workspace, create: true });
    const filePath = path.join(dir, `${name}.json`);
    // Guard against overwriting a legacy MCP connector file if one somehow sits at the same path.
    try {
      const existing = readRegularJsonFile(filePath);
      if (isLegacyMcpConnectorFile(existing)) {
        throw new Error(`Refusing to overwrite legacy MCP connector file "${name}.json".`);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    atomicWritePrivateJson(filePath, record);
    return record;
  }

  function deleteToolset(rawName, { workspace = null } = {}) {
    const name = validateCustomToolsetName(rawName);
    const dir = getPrimaryDir();
    let deleted = false;
    if (assertSafeDir(dir, { workspace, create: false })) {
      const filePath = path.join(dir, `${name}.json`);
      const existing = readRegularJsonFile(filePath);
      if (existing) {
        if (isLegacyMcpConnectorFile(existing)) {
          throw new Error(`Refusing to delete legacy MCP connector file "${name}.json".`);
        }
        fs.unlinkSync(filePath);
        deleted = true;
      }
    }
    if (!deleted) {
      throw new Error(`Custom toolset "${name}" not found in ${dir}.`);
    }
    // Reset default-toolset.json to "default" if it pointed to the deleted toolset.
    let currentDefault = 'default';
    try {
      const defFile = path.join(dir, 'default-toolset.json');
      const parsed = readRegularJsonFile(defFile);
      const cur = normalizeCustomToolsetName(parsed?.default);
      if (cur === name) {
        atomicWritePrivateJson(defFile, { default: 'default' });
        currentDefault = 'default';
      } else {
        currentDefault = getDefaultToolset({ workspace });
      }
    } catch {
      currentDefault = 'default';
    }
    return { deleted: name, default: currentDefault };
  }

  function resolveToolset(rawTarget, { workspace = null } = {}) {
    const requested = normalizeCustomToolsetName(rawTarget || 'default');
    const resolvedName = requested === 'default' ? getDefaultToolset({ workspace }) : requested;
    const builtinSet = resolvePresetTools(resolvedName, catalog);
    if (builtinSet !== null) {
      const effectiveTools = [...builtinSet].sort();
      const wiredTools = effectiveTools.filter((id) => cachedToolsById.get(id)?.availableNow === true);
      const catalogOnlyTools = effectiveTools.filter((id) => cachedToolsById.get(id)?.availableNow !== true);
      return {
        ok: true,
        requested,
        name: resolvedName,
        kind: 'builtin',
        toolset: null,
        effectiveTools,
        wiredTools,
        catalogOnlyTools,
        effectiveCount: effectiveTools.length,
        wiredCount: wiredTools.length,
        catalogOnlyCount: catalogOnlyTools.length,
      };
    }
    const custom = getToolset(resolvedName, { workspace });
    if (!custom) {
      return {
        ok: false,
        error: 'toolset_not_found',
        requested,
        name: resolvedName,
      };
    }
    const baseSet = resolvePresetTools(custom.base, catalog) || new Set();
    const eff = new Set(baseSet);
    for (const id of custom.enabledTools) eff.add(normalizeToolId(id));
    for (const id of custom.disabledTools) eff.delete(normalizeToolId(id));
    const effectiveTools = [...eff].sort();
    const wiredTools = effectiveTools.filter((id) => cachedToolsById.get(id)?.availableNow === true);
    const catalogOnlyTools = effectiveTools.filter((id) => cachedToolsById.get(id)?.availableNow !== true);
    return {
      ok: true,
      requested,
      name: custom.name,
      kind: 'custom',
      toolset: custom,
      effectiveTools,
      wiredTools,
      catalogOnlyTools,
      effectiveCount: effectiveTools.length,
      wiredCount: wiredTools.length,
      catalogOnlyCount: catalogOnlyTools.length,
    };
  }

  function listAll({ workspace = null } = {}) {
    const def = getDefaultToolset({ workspace });
    const toolsets = listCustomToolsets({ workspace }).map((ts) => {
      const resolved = resolveToolset(ts.name, { workspace });
      return {
        ...ts,
        isDefault: ts.name === def,
        effectiveCount: resolved.effectiveCount,
        wiredCount: resolved.wiredCount,
        catalogOnlyCount: resolved.catalogOnlyCount,
      };
    });
    return {
      ok: true,
      default: def,
      builtIns: [...BUILTIN_TOOLSETS],
      toolsets,
    };
  }

  function handleToolsEngineCommand({ command = '', activeToolset = null, workspace = null } = {}) {
    const stripped = String(command || '').trim().replace(/^\/(?:toolsengine|toolsenege|toolengine)(?:\s+|$)/i, '').trim();
    const parts = stripped ? stripped.split(/\s+/) : [];
    const first = (parts[0] || '').toLowerCase();
    const def = getDefaultToolset({ workspace });
    const currentName = normalizeCustomToolsetName(activeToolset) || def;
    const customList = listCustomToolsets({ workspace });

    if (!first || first === 'status') {
      const res = resolveToolset(currentName, { workspace });
      const activeLabel = res.ok ? res.name : 'default';
      const customNames = customList.length ? customList.map((t) => t.name).join(', ') : '(none saved — use /toolbuilder)';
      const lines = [
        `ToolsEngine · active: ${activeLabel}${res.ok ? ` (${res.effectiveCount} tools · ${res.wiredCount} wired${res.catalogOnlyCount ? ` · ${res.catalogOnlyCount} catalog-only` : ''})` : ''}`,
        `Default: ${def}`,
        `Custom toolsets: ${customNames}`,
        'Usage: /toolsengine list | default | <name> | set-default <name> · /toolbuilder',
      ];
      return {
        ok: true,
        action: 'status',
        activeToolset: activeLabel,
        default: def,
        resolved: res.ok ? res : null,
        message: lines.join('\n'),
      };
    }

    if (first === 'list' || first === 'ls') {
      const lines = ['ToolsEngine toolsets:'];
      for (const b of BUILTIN_TOOLSETS) {
        const r = resolvePresetTools(b, catalog);
        const badges = [];
        if (b === currentName) badges.push('active');
        if (b === def) badges.push('default');
        lines.push(`  [built-in] ${b} (${r.size} tools)${badges.length ? ` [${badges.join(', ')}]` : ''}`);
      }
      for (const ts of customList) {
        const badges = [];
        if (ts.name === currentName) badges.push('active');
        if (ts.name === def) badges.push('default');
        const delta = `+${ts.enabledTools.length}/-${ts.disabledTools.length}`;
        lines.push(`  [custom] ${ts.name} (base: ${ts.base}, ${delta})${ts.description ? ` — ${ts.description}` : ''}${badges.length ? ` [${badges.join(', ')}]` : ''}`);
      }
      return {
        ok: true,
        action: 'list',
        activeToolset: currentName,
        default: def,
        builtIns: [...BUILTIN_TOOLSETS],
        toolsets: customList,
        message: lines.join('\n'),
      };
    }

    if (first === 'set-default') {
      const target = normalizeCustomToolsetName(parts[1] || '');
      if (!target) {
        throw new Error('Usage: /toolsengine set-default <name>');
      }
      const savedDef = setDefaultToolset(target, { workspace });
      const resolved = resolveToolset(savedDef, { workspace });
      return {
        ok: true,
        action: 'set-default',
        apply: true,
        default: savedDef,
        toolset: resolved.name,
        resolved,
        message: `Default ToolsEngine toolset set to "${savedDef}" and applied (${resolved.effectiveCount} tools · ${resolved.wiredCount} wired).`,
      };
    }

    if (first === 'default') {
      const resolved = resolveToolset('default', { workspace });
      return {
        ok: true,
        action: 'select',
        apply: true,
        default: def,
        toolset: resolved.name,
        resolved,
        message: `Switched ToolsEngine to default "${resolved.name}" (${resolved.effectiveCount} tools · ${resolved.wiredCount} wired).`,
      };
    }

    const resolved = resolveToolset(first, { workspace });
    if (!resolved.ok) {
      const avail = [...BUILTIN_TOOLSETS, ...customList.map((t) => t.name)].join(', ');
      throw new Error(`Unknown toolset "${first}". Available: ${avail}. Use /toolbuilder to create custom toolsets.`);
    }
    return {
      ok: true,
      action: 'select',
      apply: true,
      default: def,
      toolset: resolved.name,
      resolved,
      message: `ToolsEngine switched to "${resolved.name}" (${resolved.effectiveCount} tools · ${resolved.wiredCount} wired${resolved.catalogOnlyCount ? ` · ${resolved.catalogOnlyCount} catalog-only` : ''}).`,
    };
  }

  return {
    catalog,
    getPrimaryDir,
    getCompatDir,
    getToolset,
    listCustomToolsets,
    getDefaultToolset,
    setDefaultToolset,
    saveToolset,
    deleteToolset,
    resolveToolset,
    listAll,
    handleToolsEngineCommand,
  };
}

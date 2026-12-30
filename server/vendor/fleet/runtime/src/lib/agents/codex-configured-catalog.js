'use strict';

// Optional, read-only compatibility for Codex's documented model_catalog_json.
// An unconfigured ordinary native cache does not need the optional parser.
const fsDefault = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const CONFIG_BYTES = 256 * 1024;
const CATALOG_BYTES = 4 * 1024 * 1024;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+[\]-]{0,199}$/;
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
const CREDENTIAL_PATH = /(?:^|[\\/])(?:auth|credentials?|tokens?|oauth|session|secrets?|\.netrc|\.ssh|\.gnupg)(?:[._-]|[\\/]|$)/i;
const PYTHON = `import json,sys,tomllib
try:
 d=tomllib.loads(sys.stdin.read())
 # Fleet's native app-server worker passes no --profile. In Codex0.167 the
 # old root profile key is rejected; inactive profile tables never override.
 if 'profile' in d: raise ValueError('legacy_profile')
 p=d.get('model_catalog_json')
 if p is not None and (not isinstance(p,str) or not p or len(p)>4096): raise ValueError('catalog_path')
 print(json.dumps({'path':p}))
except Exception:
 sys.exit(2)
`;
function unreadable(message) { const error = new Error(message); error.code = 'CODEX_CONFIGURED_CATALOG_UNREADABLE'; return error; }
function boundedFile(fs, file, max, { missing = false } = {}) {
  let stat;
  try { stat = fs.statSync(file); }
  catch (error) { if (missing && ['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw unreadable('the configured catalog input cannot be read'); }
  if (!stat.isFile() || stat.size > max) throw unreadable('the configured catalog input is not a bounded regular file');
  try { return fs.readFileSync(file, 'utf8'); } catch { throw unreadable('the configured catalog input cannot be read'); }
}
function plain(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function validCatalog(document) {
  if (!plain(document) || !Array.isArray(document.models) || document.models.length > 256) return false;
  const seen = new Set();
  return document.models.every(model => {
    if (!plain(model) || typeof model.slug !== 'string' || !MODEL_ID.test(model.slug) || seen.has(model.slug)
        || typeof model.display_name !== 'string'
        || !(typeof model.base_instructions === 'string' || typeof model.model_messages?.instructions_template === 'string')
        || !Array.isArray(model.supported_reasoning_levels) || model.supported_reasoning_levels.length > 64
        || !model.supported_reasoning_levels.every(row => plain(row) && typeof row.effort === 'string' && EFFORT.test(row.effort) && typeof row.description === 'string')
        || new Set(model.supported_reasoning_levels.map(row => row.effort)).size !== model.supported_reasoning_levels.length
        || !['default', 'local', 'shell_command', 'unified_exec', 'disabled'].includes(model.shell_type)
        || !['list', 'hide', 'none'].includes(model.visibility)
        || typeof model.supported_in_api !== 'boolean' || !Number.isInteger(model.priority) || model.priority < -2147483648 || model.priority > 2147483647
        || typeof model.support_verbosity !== 'boolean'
        || !plain(model.truncation_policy) || !['bytes', 'tokens'].includes(model.truncation_policy.mode)
        || !Number.isSafeInteger(model.truncation_policy.limit)
        || !Array.isArray(model.experimental_supported_tools) || !model.experimental_supported_tools.every(tool => typeof tool === 'string')
        || model.description != null && typeof model.description !== 'string'
        || model.default_reasoning_level != null && (typeof model.default_reasoning_level !== 'string' || !EFFORT.test(model.default_reasoning_level))) return false;
    seen.add(model.slug); return true;
  });
}

function readConfiguredCatalog(profileRoot, { fs = fsDefault, run = childProcess.spawnSync } = {}) {
  const configFile = path.join(profileRoot, 'config.toml');
  const text = boundedFile(fs, configFile, CONFIG_BYTES, { missing: true });
  if (text === null) return null;
  // This is only an absence fast path, never a TOML value parser. A quoted
  // key can spell the name with Unicode escapes, so those require parsing too.
  if (!text.includes('model_catalog_json') && !/\\[uU]/.test(text)) return null;
  // Full TOML parsing is delegated to an isolated stdlib parser. Config text
  // travels only on stdin; neither stderr nor the source is ever returned.
  let result;
  try { result = run('python3', ['-I', '-c', PYTHON], { input: text, encoding: 'utf8', timeout: 2000,
    maxBuffer: 8192, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true }); }
  catch { throw unreadable('the optional Python3.11+ TOML parser is unavailable'); }
  if (result.error || result.status !== 0 && result.status !== 2) throw unreadable('the optional Python3.11+ TOML parser is unavailable');
  if (result.status === 2) throw unreadable('the Codex base configuration is invalid or uses an unsupported legacy profile');
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { throw unreadable('the TOML parser returned an invalid result'); }
  if (!plain(parsed) || Object.keys(parsed).some(key => key !== 'path') || !(parsed.path === null || typeof parsed.path === 'string')) throw unreadable('the TOML parser returned an invalid result');
  if (parsed.path === null) return null;
  if (!parsed.path || parsed.path.length > 4096 || /[\0\r\n]/.test(parsed.path) || parsed.path.startsWith('~')) throw unreadable('the configured catalog path is unsupported');
  // Native Codex resolves a relative path against the base config directory.
  const file = path.resolve(profileRoot, parsed.path);
  if (path.extname(file).toLowerCase() !== '.json' || CREDENTIAL_PATH.test(file)) throw unreadable('the configured catalog path is not a permitted model JSON file');
  let real, stat;
  try { real = fs.realpathSync(file); stat = fs.lstatSync(file); }
  catch { throw unreadable('the explicitly configured model catalog is unavailable'); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || CREDENTIAL_PATH.test(real)) throw unreadable('the configured catalog target is not a permitted regular model file');
  const raw = boundedFile(fs, real, CATALOG_BYTES);
  let document;
  try { document = JSON.parse(raw); } catch { throw unreadable('the configured model catalog is not valid JSON'); }
  if (!validCatalog(document)) throw unreadable('the configured model catalog has malformed native model metadata');
  return { file, document };
}

module.exports = Object.freeze({ readConfiguredCatalog });

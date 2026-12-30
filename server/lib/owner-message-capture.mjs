import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SAFE_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const INTERNAL_TOKEN_RE = /\b(?:thrun|thop|thteci)_[A-Za-z0-9_-]{8,}\b/;
const BUNDLED_KNOWLEDGE_PY = fileURLToPath(new URL('../vendor/knowledge/knowledge.py', import.meta.url));
const DIRECTIVE_SLASH_PREFIX_RE = /^(?:\/(?:goal|swarm|hillcl?imb)\b\s*)+/i;
const DIRECTIVE_SUBCOMMAND_ONLY_RE = /^(?:status|stop|cancel|clear|off|pause|resume|wake|now|help|list)$/i;

/**
 * Returns true for pure control slash commands (/loop, /status, /compact, /sign-in, bare /goal, etc.),
 * and false for real operator directives (plain text or /goal / /swarm followed by an actual prompt).
 */
export function isControlSlashCommand(text) {
  const clean = String(text || '').trim();
  if (!clean.startsWith('/')) return false;
  const m = clean.match(DIRECTIVE_SLASH_PREFIX_RE);
  if (m) {
    const rest = clean.slice(m[0].length).trim();
    if (rest && !DIRECTIVE_SUBCOMMAND_ONLY_RE.test(rest)) return false;
  }
  return true;
}

function realOrResolved(p) {
  if (!p || typeof p !== 'string') return null;
  const abs = path.resolve(p);
  try { return fs.realpathSync(abs); } catch {}
  const suffix = [];
  let cursor = abs;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return abs;
    suffix.push(path.basename(cursor));
    cursor = parent;
    try {
      const realParent = fs.realpathSync(cursor);
      return path.join(realParent, ...suffix.reverse());
    } catch {}
  }
}

function isInsideDir(targetPath, parentDir) {
  const t = realOrResolved(targetPath);
  const p = realOrResolved(parentDir);
  if (!t || !p) return false;
  const rel = path.relative(p, t);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isTempPath(targetPath) {
  const candidates = [os.tmpdir(), '/tmp', '/private/tmp', '/var/tmp'];
  return candidates.some((dir) => dir && isInsideDir(targetPath, dir));
}

/**
 * Prevent ephemeral / test hubs (stateDir under tmpdir or running under node --test)
 * from ever writing synthetic test prompts into the owner's real non-temp host Knowledge spool.
 */
export function isEphemeralTestTargetingHostStore({ stateDir = null, configPath = null, env = process.env } = {}) {
  if (!configPath) return false;
  const configInTmp = isTempPath(configPath);
  const configInState = Boolean(stateDir && isInsideDir(configPath, stateDir));
  if (configInTmp || configInState) return false;
  if (stateDir && isTempPath(stateDir)) return true;
  if (env && (env.NODE_TEST_CONTEXT || env.TEHARNESS_DISABLE_OWNER_CAPTURE === '1')) return true;
  return false;
}

/**
 * Determine whether an incoming TEHarness chat message qualifies as an authentic
 * human operator message eligible for Knowledge `origin: "owner"` capture.
 * Synthetic, worker, loop, scheduler, twin follow-up, slash-control, and READ-mode
 * prompts are NEVER labeled `origin: "owner"`.
 */
export function classifyOwnerCaptureEligibility({
  text,
  authenticatedOperator = false,
  isWorker = false,
  mode = 'ACT',
  synthetic = false,
  twinRun = null,
  signInWorkflowPrompt = false,
  isSlashControl = false,
  knowledgeMode = 'isolated',
} = {}) {
  const clean = String(text || '').trim();
  if (!clean) return { eligible: false, reason: 'empty_text' };
  if (!authenticatedOperator) return { eligible: false, reason: 'unauthenticated_or_non_operator' };
  if (isWorker) return { eligible: false, reason: 'worker_origin_forbidden' };
  if (synthetic) return { eligible: false, reason: 'synthetic_prompt_forbidden' };
  if (twinRun && twinRun.round > 0) return { eligible: false, reason: 'twin_synthetic_round' };
  if (signInWorkflowPrompt) return { eligible: false, reason: 'workflow_prompt_override' };
  if (isSlashControl) return { eligible: false, reason: 'slash_control_command' };
  if (String(mode || 'ACT').toUpperCase() === 'READ') return { eligible: false, reason: 'read_mode' };
  if (INTERNAL_TOKEN_RE.test(clean)) {
    return { eligible: false, reason: 'internal_token_forbidden' };
  }
  if (knowledgeMode !== 'host' && knowledgeMode !== 'synced' && knowledgeMode !== 'isolated') {
    return { eligible: false, reason: 'unknown_knowledge_mode' };
  }
  return { eligible: true, origin: 'owner', text: clean };
}

export function buildOwnerCaptureRequest({ leadId, requestId, text, at = null }) {
  const rawSession = `teharness-${String(leadId || 'lead').replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 128);
  const session = SAFE_SESSION_RE.test(rawSession) ? rawSession : 'teharness-lead';
  const digest = crypto.createHash('sha256').update(`${session}:${requestId || ''}:${text}`).digest('hex').slice(0, 16);
  return {
    op: 'owner-message',
    text: String(text),
    session,
    receipt: `th_${digest}`,
    at: at || new Date().toISOString(),
    origin: 'owner',
  };
}

export function resolveKnowledgeScriptPath(env = process.env) {
  const override = typeof env?.TEHARNESS_KNOWLEDGE_PY === 'string' && env.TEHARNESS_KNOWLEDGE_PY.trim()
    ? path.resolve(env.TEHARNESS_KNOWLEDGE_PY.trim())
    : null;
  if (override && fs.existsSync(override)) return override;
  return fs.existsSync(BUNDLED_KNOWLEDGE_PY) ? BUNDLED_KNOWLEDGE_PY : null;
}

/**
 * Non-blocking fire-and-forget capture into the workspace's own Knowledge repo
 * via Python `knowledge.Knowledge(config, lazy_snapshot=True).memory_owner_message(...)`.
 */
export function dispatchOwnerCapture({
  knowledgePy = resolveKnowledgeScriptPath(),
  configPath,
  stateDir = null,
  request,
  timeoutMs = 15000,
  pythonBin = process.env.TEHARNESS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
  env = process.env,
}) {
  if (!knowledgePy || !configPath || !fs.existsSync(knowledgePy) || !fs.existsSync(configPath)) {
    return Promise.resolve({ ok: false, error: 'knowledge_unavailable' });
  }
  if (isEphemeralTestTargetingHostStore({ stateDir, configPath, env })) {
    return Promise.resolve({ ok: false, error: 'ephemeral_hub_host_spool_blocked' });
  }
  if (INTERNAL_TOKEN_RE.test(String(request?.text || ''))) {
    return Promise.resolve({ ok: false, error: 'internal_token_forbidden' });
  }
  return new Promise((resolve) => {
    const py = [
      'import json, sys, pathlib',
      'src, cfg = sys.argv[1], sys.argv[2]',
      'req = json.loads(sys.stdin.read())',
      'sys.path.insert(0, str(pathlib.Path(src).resolve().parent))',
      'import knowledge',
      'cfg_raw = json.loads(pathlib.Path(cfg).read_text(encoding="utf-8"))',
      'config = knowledge.Config.load(cfg_raw) if hasattr(knowledge, "Config") else knowledge.load_config(cfg_raw)',
      'srv = knowledge.Knowledge(config, lazy_snapshot=True)',
      'res = srv.memory_owner_message(req["text"], req["session"], receipt=req.get("receipt"), at=req.get("at"), origin=req.get("origin"))',
      'sys.stdout.write(json.dumps({"ok": True, "capture": res}, ensure_ascii=False))',
    ].join('\n');
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    const childEnv = { ...env, PYTHONDONTWRITEBYTECODE: '1' };
    delete childEnv.KNOWLEDGE_OWNER_CONFIG;
    delete childEnv.KNOWLEDGE_OWNER_PID;
    const child = spawn(pythonBin, ['-I', '-B', '-c', py, knowledgePy, configPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done({ ok: false, error: 'timeout' });
    }, timeoutMs);
    timer.unref?.();
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { if (err.length < 1000) err += c; });
    child.stdin?.on('error', () => {});
    child.on('error', (e) => { clearTimeout(timer); done({ ok: false, error: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return done({ ok: false, error: err.trim() || `exit_${code}` });
      try { return done(JSON.parse(out)); } catch { return done({ ok: false, error: 'invalid_json' }); }
    });
    try { child.stdin.end(JSON.stringify(request)); } catch {}
  });
}

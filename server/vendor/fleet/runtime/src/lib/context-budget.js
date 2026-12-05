'use strict';

// Shared per-launch compaction policy. Claude retains its existing bounded
// setting; Codex keeps its native model metadata on unmetered owner runs and
// applies bounded auto-compaction on metered customer/broker runs (or when
// TESI_CODEX_AUTO_COMPACT_TOKENS is explicitly set). Formally checked in
// verification/refinement/ContextEfficiencyPolicy.lean.
// Auth, tools, hooks, permissions and saved conversation history are unchanged.
const TRIGGER_TOKENS = 160000;
// Claude 2.1.311 subtracts up to 20K output reserve plus 13K compaction reserve.
const CLAUDE_WINDOW = TRIGGER_TOKENS + 20000 + 13000;
const MIN_CODEX_COMPACT_TOKENS = 32000;
const MAX_CODEX_COMPACT_TOKENS = 240000;
const DEFAULT_METERED_CODEX_COMPACT_TOKENS = 64000;

function claudeSettings(settings = {}) {
  return { ...settings, autoCompactEnabled: true, autoCompactWindow: CLAUDE_WINDOW };
}
function contextEnvironment(provider, source) {
  const env = { ...source };
  if (provider === 'claude') {
    delete env.DISABLE_COMPACT;
    delete env.DISABLE_AUTO_COMPACT;
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(CLAUDE_WINDOW);
  }
  return env;
}
function isMeteredBrokerEnv(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  const explicit = String(env.TESI_METERED_CONTEXT ?? '').trim().toLowerCase();
  if (explicit === '0' || explicit === 'false' || explicit === 'off') return false;
  if (explicit === '1' || explicit === 'true' || explicit === 'on') return true;
  const baseUrl = String(env.OPENAI_BASE_URL ?? '').trim();
  if (/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):4470(?:\/|$)/i.test(baseUrl)) return true;
  const brokerUrl = String(env.TESI_BROKER_URL ?? '').trim();
  if (/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):4470(?:\/|$)/i.test(brokerUrl)) return true;
  const avail = String(env.TOOLSENABLED_AVAILABLE_ACCOUNTS ?? '').trim();
  if (avail === '/opt/tesi/bootstrap/available-accounts.mjs') return true;
  return false;
}
function resolveCodexAutoCompactTokens(env = process.env) {
  const raw = env?.TESI_CODEX_AUTO_COMPACT_TOKENS;
  if (raw != null) {
    const s = String(raw).trim().toLowerCase();
    if (s === '0' || s === 'off' || s === 'false' || s === 'none') return 0;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      if (Number.isSafeInteger(n) && n > 0) {
        return Math.min(MAX_CODEX_COMPACT_TOKENS, Math.max(MIN_CODEX_COMPACT_TOKENS, n));
      }
    }
  }
  if (isMeteredBrokerEnv(env)) return DEFAULT_METERED_CODEX_COMPACT_TOKENS;
  return 0;
}
function contextArguments(provider, env = process.env) {
  if (provider === 'codex') {
    const limit = resolveCodexAutoCompactTokens(env);
    if (limit > 0) return ['-c', `model_auto_compact_token_limit=${limit}`];
  }
  // Unmetered Codex runs without an explicit override retain Codex's native
  // model-aware threshold and compaction reserve.
  return [];
}
module.exports = {
  TRIGGER_TOKENS, CLAUDE_WINDOW,
  MIN_CODEX_COMPACT_TOKENS, MAX_CODEX_COMPACT_TOKENS, DEFAULT_METERED_CODEX_COMPACT_TOKENS,
  claudeSettings, contextEnvironment, contextArguments, isMeteredBrokerEnv, resolveCodexAutoCompactTokens,
};

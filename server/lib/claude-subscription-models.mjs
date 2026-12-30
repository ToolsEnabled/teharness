import { readClaudeModelCatalog, claudeModelSupport } from './claude-model-catalog.mjs';
import path from 'node:path';
import { effectiveUserHomeDir } from './state-migration.mjs';

export function createClaudeModelLookup() {
  const cache = new Map();
  return (account, model, now) => {
    if (typeof model !== 'string' || !model || account.provider !== 'claude') return null;
    const reported = account.catalog?.models;
    const base = model.replace(/\[\d+[km]\]$/i, '');
    if (account.modelCreditHolds?.[model] > now || account.modelCreditHolds?.[base] > now) return false;
    if (Array.isArray(reported) && !reported.includes(model) && !reported.includes(base)) return false;
    if ((account.computerId || 'local') === 'local') {
      const profile = account.profileDir || process.env.CLAUDE_CONFIG_DIR || path.join(effectiveUserHomeDir(process.env), '.claude');
      let entry = cache.get(profile);
      if (!entry || entry.expires <= now) {
        const catalog = readClaudeModelCatalog(profile, now);
        if (cache.size >= 128) cache.clear();
        entry = { catalog, expires: now + 5_000 };
        cache.set(profile, entry);
      }
      const support = claudeModelSupport(entry.catalog, model);
      if (support !== null) return support;
    }
    return Array.isArray(reported) ? true : null;
  };
}

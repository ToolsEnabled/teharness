import fs from 'node:fs';
import path from 'node:path';

// Standalone because the same reader also ships in the Connect device runtime.
function readMetadata(file) {
  if (fs.statSync(file).size > 2 * 1024 * 1024) throw new Error('Oversized model catalog');
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(fs.readFileSync(file)));
}

// null means the provider hasn't supplied usable metadata. An empty Set is a known empty catalog.
export function readClaudeModelCatalog(profileDir, now, notBefore = 0) {
  try {
    const dir = path.join(profileDir, 'cache', 'model-catalog');
    const files = fs.readdirSync(dir).filter(name => name.endsWith('-cc.json'));
    if (files.length > 64) return null;
    let newest;
    for (const name of files.sort()) {
      let doc;
      try { doc = readMetadata(path.join(dir, name)); } catch { continue; }
      if (doc?.catalog?.surface !== 'cc' || !Array.isArray(doc.catalog.config?.models)) continue;
      if (!newest || (doc.fetchedAt || 0) > (newest.fetchedAt || 0)) newest = doc;
    }
    if (!newest || (notBefore > 0 && !(newest.fetchedAt >= notBefore))
      || (Number.isFinite(newest.staleAt) && now >= newest.staleAt)) return null;
    let masked = new Set();
    try {
      const mask = readMetadata(path.join(dir, 'masked-ids.json'));
      if (!Array.isArray(mask?.ids)) return null;
      masked = new Set(mask.ids);
    } catch (error) {
      if (error.code !== 'ENOENT') return null;
    }
    const config = newest.catalog.config;
    const ids = new Set();
    const denied = new Set(masked);
    for (const row of config.models) {
      if (typeof row?.id !== 'string') continue;
      if (row.confidential || row.billing === 'usage_credits') denied.add(row.id);
      else ids.add(row.id);
    }
    for (const id of denied) ids.delete(id);
    for (const [alias, target] of Object.entries(config.provider_alias_targets || {})) {
      if (denied.has(target?.default)) denied.add(alias);
      if (!denied.has(alias) && ids.has(target?.default)) ids.add(alias);
    }
    return {ids, denied};
  } catch { return null; }
}

// Context-window selectors change the requested context, not the underlying billing row.
export function claudeModelSupport(catalog, requested) {
  if (!catalog || typeof requested !== 'string') return null;
  const base = requested.replace(/\[\d+[km]\]$/i, '');
  if (catalog.denied.has(requested) || catalog.denied.has(base)) return false;
  if (catalog.ids.has(requested) || catalog.ids.has(base)) return true;
  // An older catalog can omit a CLI family alias. Only infer a denial if every
  // version of that family is explicitly excluded. The CLI resolves other aliases.
  if (/^[a-z]+$/.test(base)) {
    const prefix = 'claude-' + base + '-';
    if ([...catalog.denied].some(id => typeof id === 'string' && id.startsWith(prefix))
      && ![...catalog.ids].some(id => id.startsWith(prefix))) return false;
  }
  return null;
}

// Scope: which stored sites an agent may use. Authority model (owner decision
// 2026-10-23, BRIEF.md): the default is everything captured; the user or a
// lead restricts it; the vault only ever narrows or honours that, and never
// widens a scope it did not set.
//
// Ported from ToolsEnabled app 1.0.50 shell/vault-access-policy.cjs (MIT, see
// NOTICE), keeping:
//  - the file shape { version:1, records:{ <name>:{ access:{ <principal>:bool } } } },
//  - ABSENT file = no decisions yet = allow; a file that EXISTS and cannot be
//    parsed refuses everything (an unreadable policy is not an absent one),
//  - a deny that was SET is honoured absolutely,
//  - atomic 0600 writes, refusing to write over an unreadable policy,
//  - principal comes from the deployer's environment, never from tool input
//    (main.cjs: "who is ASKING is decided by the transport and is never read
//    from the payload").
// Added for the loginvault model: a lead/user policy file the vault only reads
// (TEAA_VAULT_LEAD_POLICY), intersected with the vault's own scope.json, plus
// default / allow / deny / expiring grants.
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE, PRINCIPAL_RE, normalizeSite, listCovers } from './names.js';
import { writePrivate } from './store.js';

export const POLICY_VERSION = 1;

const emptyPolicy = () => ({ version: POLICY_VERSION, default: 'all', allow: [], deny: [], grants: [], records: {} });

function clean(raw) {
  const p = emptyPolicy();
  if (raw.default === 'none') p.default = 'none';
  for (const k of ['allow', 'deny']) p[k] = (Array.isArray(raw[k]) ? raw[k] : []).filter(s => s === '*' || (typeof s === 'string' && NAME_RE.test(s)));
  p.grants = (Array.isArray(raw.grants) ? raw.grants : []).filter(g => g && typeof g.site === 'string' && (g.site === '*' || NAME_RE.test(g.site)));
  for (const [name, entry] of Object.entries(raw.records && typeof raw.records === 'object' ? raw.records : {})) {
    if (!NAME_RE.test(name) || !entry || typeof entry !== 'object') continue;
    const access = {};
    for (const [who, allowed] of Object.entries(entry.access || {})) if (PRINCIPAL_RE.test(who) && typeof allowed === 'boolean') access[who] = allowed;
    p.records[name] = { access };
  }
  return p;
}

// { readable, code, policy }. ENOENT is the only failure that means "no decisions yet".
export function readPolicyFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { return e.code === 'ENOENT' ? { readable: true, code: 'POLICY_ABSENT', policy: emptyPolicy() } : { readable: false, code: 'POLICY_UNREADABLE', policy: null }; }
  let raw;
  try { raw = JSON.parse(text); } catch { return { readable: false, code: 'POLICY_UNREADABLE', policy: null }; }
  if (!raw || raw.version !== POLICY_VERSION || typeof raw !== 'object') return { readable: false, code: 'POLICY_UNREADABLE', policy: null };
  return { readable: true, code: 'POLICY_READ', policy: clean(raw) };
}

// One policy's verdict for (site, principal). Pure.
export function decide(p, site, principal, now = Date.now()) {
  const rule = p.records[site]?.access?.[principal];
  if (rule === false) return false;                       // a deny that was set is absolute
  if (listCovers(p.deny, site)) return false;
  if (rule === true || listCovers(p.allow, site)) return true;
  if (p.grants.some(g => (g.site === site || g.site === '*') && (!g.until || Date.parse(g.until) > now))) return true;
  return p.default !== 'none';
}

export class Policy {
  constructor(home, env = process.env) {
    this.file = path.join(home, 'scope.json');
    this.leadFile = env.TEAA_VAULT_LEAD_POLICY || env.TEVAULT_LEAD_POLICY || null;
    const rawPrincipal = env.TEAA_VAULT_PRINCIPAL || env.TEVAULT_PRINCIPAL;
    this.principal = rawPrincipal && PRINCIPAL_RE.test(rawPrincipal) ? rawPrincipal : 'agent';
  }

  // Both files are re-read on every call: a revoke made through another
  // process (the admin instance) is in force on the next use call.
  load() {
    const own = readPolicyFile(this.file);
    const lead = this.leadFile ? readPolicyFile(this.leadFile) : null;
    return { own, lead };
  }

  // { allowed, by, code }. `by` names the policy that said no; `code` is what an
  // agent is told. Unreadable = refuse, by name.
  checkWithLoaded(site, { own, lead }) {
    if (lead) {
      if (!lead.readable) return { allowed: false, by: 'lead-policy-unreadable', code: 'SCOPE_POLICY_UNREADABLE' };
      if (!decide(lead.policy, site, this.principal)) return { allowed: false, by: 'lead-policy', code: 'SCOPE_RESTRICTED_ASK_A_LEAD' };
    }
    if (!own.readable) return { allowed: false, by: 'vault-scope-unreadable', code: 'SCOPE_POLICY_UNREADABLE' };
    if (!decide(own.policy, site, this.principal)) return { allowed: false, by: 'vault-scope', code: 'SCOPE_RESTRICTED_ASK_A_LEAD' };
    return { allowed: true, by: null, code: 'SCOPE_ALLOWED' };
  }

  check(site) {
    return this.checkWithLoaded(site, this.load());
  }

  // Is `site` restricted by the lead/user file? Used by grant: the vault does
  // not widen what that file restricts.
  leadRestricts(site) {
    if (!this.leadFile) return null;
    const lead = readPolicyFile(this.leadFile);
    if (!lead.readable) return 'lead-policy-unreadable';
    return decide(lead.policy, site, this.principal) ? null : 'lead-policy';
  }

  mutate(change) {
    const own = readPolicyFile(this.file);
    if (!own.readable) return { ok: false, code: own.code };
    change(own.policy);
    writePrivate(this.file, JSON.stringify(own.policy, null, 2) + '\n');
    return { ok: true, code: 'POLICY_WRITTEN' };
  }

  // Admin grant. Never widens a lead/user restriction. `principal` limits the
  // grant to one named principal (1.0.50 per-principal switch).
  grant(site, { until = null, principal = null } = {}) {
    site = normalizeSite(site);
    if (principal !== null && !PRINCIPAL_RE.test(principal)) return { ok: false, code: 'POLICY_PRINCIPAL_INVALID' };
    if (until !== null && !(Date.parse(until) > Date.now())) return { ok: false, code: 'GRANT_UNTIL_INVALID' };
    const by = this.leadRestricts(site);
    if (by) return { ok: false, code: 'SCOPE_LEAD_POLICY_RESTRICTS', by };
    return this.mutate(p => {
      p.deny = p.deny.filter(s => s !== site);
      if (principal) {
        p.records[site] = { access: { ...(p.records[site]?.access || {}), [principal]: true } };
      } else {
        p.grants = p.grants.filter(g => g.site !== site);
        p.grants.push({ site, at: new Date().toISOString(), ...(until ? { until } : {}) });
        if (p.records[site]) p.records[site].access = Object.fromEntries(Object.entries(p.records[site].access).filter(([, v]) => v !== false));
      }
    });
  }

  // One-call revoke: the site (or everything) becomes out of scope.
  revoke(site) {
    if (site === '*') return this.mutate(p => { Object.assign(p, { default: 'none', allow: [], deny: [], grants: [], records: {} }); });
    site = normalizeSite(site);
    return this.mutate(p => {
      p.allow = p.allow.filter(s => s !== site);
      p.grants = p.grants.filter(g => g.site !== site);
      if (p.records[site]) p.records[site].access = Object.fromEntries(Object.entries(p.records[site].access).filter(([, v]) => v === false));
      if (!p.deny.includes(site)) p.deny.push(site);
    });
  }
}

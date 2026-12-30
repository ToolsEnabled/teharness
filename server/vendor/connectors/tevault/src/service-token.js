// Administrative CLI for the same encrypted serviceCredentials records used by
// provider integrations. Value input is a pipe from a protected source.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defaultHome, Store } from './store.js';
import { Policy } from './policy.js';
import { Audit } from './audit.js';
import { labelKey, validLabel } from './accounts.js';
import { normalizeSite } from './names.js';

const kinds = new Set(['api_key', 'access_token', 'refresh_token', 'client_secret']);
const fail = code => { throw new Error(code); };

async function readToken() {
  if (process.stdin.isTTY) fail('PROTECTED_STDIN_REQUIRED');
  let size = 0;
  const parts = [];
  for await (const part of process.stdin) {
    size += part.length;
    if (size > 65536) fail('INPUT_INVALID');
    parts.push(part);
  }
  const value = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)).replace(/\r?\n$/, '');
  if (!value || /[\x00-\x1f\x7f]/.test(value)) fail('INPUT_INVALID');
  return value;
}

export async function serviceToken(args) {
  const [action, rawSite, account, name, kind] = args;
  const count = action === 'count';
  const write = action === 'save' || action === 'replace';
  if (!count && !write && action !== 'status') fail('ARGUMENT_INVALID');
  if (args.length !== (count ? 2 : 5)) fail('ARGUMENT_INVALID');
  const site = normalizeSite(rawSite);
  if (site !== rawSite.toLowerCase()) fail('ARGUMENT_INVALID');
  if (!count && (!validLabel(account) || !/^[a-zA-Z0-9_.-]{1,80}$/.test(name) || !kinds.has(kind))) fail('ARGUMENT_INVALID');
  const groups = (process.env.TEAA_VAULT_GROUPS ?? 'use,admin').split(',').map(s => s.trim());
  if (!groups.includes(write ? 'admin' : 'use') && !(groups.includes('admin') && !write)) fail('SCOPE_DENIED');
  const home = defaultHome();
  if (!fs.existsSync(path.join(home, 'vault.enc'))) fail('EXISTING_VAULT_REQUIRED');
  const policy = new Policy(home);
  if (!policy.check(site).allowed) fail('SCOPE_DENIED');
  const store = new Store(home);
  const audit = new Audit(home, store);
  const call = { call: randomUUID(), tool: 'service_token_' + action, site, group: write ? 'admin' : 'use', principal: policy.principal };
  audit.append({ ...call, phase: 'intent' });
  try {
    const read = () => {
      const result = store.read();
      if (!result.readable || result.code !== 'VAULT_READ') fail('STORE_UNREADABLE');
      return result.data.serviceCredentials || {};
    };
    let result;
    if (count) {
      result = { count: Object.values(read()).filter(c => c?.site === site && c.key).length };
    } else {
      const id = 'named-' + createHash('sha256').update(JSON.stringify([site, labelKey(account), name, kind])).digest('hex');
      if (write) {
        const value = await readToken();
        store.transact(doc => {
          if (!policy.check(site).allowed) fail('SCOPE_DENIED');
          const records = doc.serviceCredentials ??= {};
          const old = records[id];
          if (old && action === 'save') fail('ALREADY_STORED');
          if (!old && action === 'replace') fail('MISSING');
          if (old && (old.site !== site || labelKey(old.account) !== labelKey(account) || old.name !== name || old.kind !== kind)) fail('BINDING_MISMATCH');
          records[id] = { ...old, site, account, name, kind, key: value, createdAt: old?.createdAt ?? Date.now(), updatedAt: Date.now() };
          if (old?.key === value) return {save:false};
        });
        if (read()[id]?.key !== value) fail('READBACK_FAILED');
      }
      const item = read()[id];
      result = { stored: !!item?.key && item.site === site && labelKey(item.account) === labelKey(account) && item.name === name && item.kind === kind, handle: id };
    }
    audit.append({ ...call, phase: 'outcome', ok: true, code: 'OK' });
    return result;
  } catch (err) {
    audit.append({ ...call, phase: 'outcome', ok: false, code: 'REFUSED' });
    throw err;
  }
}

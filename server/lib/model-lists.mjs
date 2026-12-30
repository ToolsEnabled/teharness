/**
 * model-lists.mjs — the one list of models in TEHarness.
 *
 * The hub asks every vendor's own program (model-discovery.mjs), account by account, and keeps the last good
 * answer in model-lists.json. The terminal, the browser view, TESolo, workers and the choice by effort all read
 * it from here, so no list of names is written down by hand: a model that a vendor adds appears by itself and is
 * marked new for a week; a model that a vendor removes leaves the choice and is remembered with its successor.
 *
 * The programs are asked in the background: when the hub starts, after a program was updated, when somebody opens
 * /model and every few hours. Until an answer arrives, and when none comes, the last good list stays, with its age.
 */
import fs from 'node:fs';
import path from 'node:path';
import { modelMaker, modelNames, modelVersion, newerVersion, offeredModel } from '../../web/model-names.js';
import { KNOWN_EFFORTS, leadingModels } from './model-catalog.mjs';
import { DISCOVERY_VENDORS, discoverModels, listFiles, profileFolder, readListFile } from './model-discovery.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const RENEW_EVERY_MS = 4 * HOUR;
export const RENEW_ON_OPEN_MS = 10 * MINUTE;
export const NEW_FOR_MS = 7 * 24 * HOUR;
const RETRY_MS = 15 * MINUTE;                 // a program that did not answer is asked again after this time
const REMEMBER_GONE_MS = 180 * 24 * HOUR;
const COUNTS_BESIDE_NEWER_MS = 36 * HOUR;     // an answer this much older than another account's says nothing any more

const plain = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

function cleanRow(row) {
  if (!row || typeof row.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(row.id)) return null;
  // A level that this release cannot send yet is left out; the model and its other levels stay.
  const efforts = (Array.isArray(row.efforts) ? row.efforts : []).filter((level) => KNOWN_EFFORTS.includes(level));
  return {
    id: row.id,
    efforts,
    defaultEffort: efforts.includes(row.defaultEffort) ? row.defaultEffort : null,
    speeds: (Array.isArray(row.speeds) ? row.speeds : []).filter((speed) => speed === 'fast' || speed === 'ultrafast'),
    context: Number.isInteger(row.context) && row.context > 0 ? row.context : null,
    credits: row.credits === true,
  };
}

const cleanRows = (rows) => (Array.isArray(rows) ? rows : []).map(cleanRow).filter(Boolean).slice(0, 128);

function cleanVendor(raw) {
  const kept = plain(raw);
  const accounts = {};
  for (const [id, answer] of Object.entries(plain(kept.accounts)).slice(0, 64)) {
    const models = cleanRows(answer?.models);
    if (models.length && Number.isFinite(answer.at)) accounts[id] = { at: answer.at, models };
  }
  const first = Object.fromEntries(Object.entries(plain(kept.first)).filter(([, at]) => Number.isFinite(at)));
  const gone = {};
  for (const [id, note] of Object.entries(plain(kept.gone))) {
    const row = cleanRow({ ...plain(note?.row), id });
    if (row && Number.isFinite(note?.at)) gone[id] = { at: note.at, row };
  }
  return { accounts, first, gone, program: typeof kept.program === 'string' ? kept.program : '' };
}

export function createModelLists({
  file = () => null,                         // where the answers are kept
  seed = {},                                 // the last good lists that came with this release
  known = {},                                // vendor -> further IDs that were offered then: they are not new
  accounts = () => [],                       // vendor -> [{ id, profileDir, enabled }] in the user's order
  program = () => null,                      // vendor -> path of its program, or null when it is not installed
  discover = discoverModels,
  onChange = () => {},
  now = Date.now,
  env = process.env,
} = {}) {
  const vendors = Object.fromEntries(DISCOVERY_VENDORS.map((vendor) => [vendor, cleanVendor(null)]));
  const live = Object.fromEntries(DISCOVERY_VENDORS.map((vendor) => [vendor, { tried: {}, failed: {}, files: {} }]));
  const seeds = Object.fromEntries(DISCOVERY_VENDORS.map((vendor) => [vendor, Array.isArray(seed[vendor]) ? seed[vendor] : []]));
  const reading = new Set();
  const lifetime = new AbortController();
  let queue = Promise.resolve();
  let started = false;
  let stopped = false;
  let rev = 1;
  const answersCache = new Map();
  const offeredCache = new Map();
  const catalogCache = new Map();

  function clearDerivedCaches() {
    answersCache.clear();
    offeredCache.clear();
    catalogCache.clear();
  }

  try {
    const kept = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (kept?.version === 1) for (const vendor of DISCOVERY_VENDORS) vendors[vendor] = cleanVendor(plain(kept.vendors)[vendor]);
  } catch { /* there is none yet, or it is damaged: the next answer writes a new one */ }

  async function save() {
    try {
      const name = file();
      if (!name) return;
      await fs.promises.writeFile(`${name}.tmp`, JSON.stringify({ version: 1, vendors }), { mode: 0o600 });
      await fs.promises.rename(`${name}.tmp`, name);
    } catch { /* the list in memory stays right, and the next change writes it again */ }
  }

  const own = (vendor) => {
    const all = accounts(vendor) || [];
    return all.length ? all : [{ id: `${vendor}:this-computer`, profileDir: null, enabled: true }];
  };

  const ownSig = (vendor, list) => {
    let s = `${vendor}|${rev}`;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i];
      s += `|${a.id}:${a.enabled ? 1 : 0}`;
    }
    return s;
  };

  /** The answers that count now: those of the accounts in use, or of any account while none is switched on. */
  function answers(vendor) {
    const list = own(vendor);
    const key = ownSig(vendor, list);
    const hit = answersCache.get(key);
    if (hit) return hit;
    const kept = vendors[vendor].accounts;
    const known = list.filter((account) => kept[account.id]);
    const used = known.filter((account) => account.enabled);
    const given = (used.length ? used : known).map((account) => kept[account.id]);
    const newest = Math.max(...given.map((answer) => answer.at));
    const result = given.filter((answer) => answer.at >= newest - COUNTS_BESIDE_NEWER_MS);
    if (answersCache.size > 32) answersCache.clear();
    answersCache.set(key, result);
    return result;
  }

  /**
   * Whether every account in use has said what it offers. Until then a missing model may belong to one that has not
   * answered. After two failures in a row there is nothing to wait for.
   */
  const complete = (vendor) => own(vendor).every((account) => !account.enabled || vendors[vendor].accounts[account.id]
    || live[vendor].failed[account.id] >= 2);

  const seedRow = (vendor, id) => seeds[vendor].find((row) => row.id === id);

  function entry(vendor, row) {
    const named = seedRow(vendor, row.id) || modelNames(row.id);
    // Leads start at high effort whatever the vendor, except in a family that has another default here (the small
    // models). The vendor's own choice counts where there is no high.
    const { family } = modelVersion(row.id);
    const kin = seedRow(vendor, row.id) || seeds[vendor].find((other) => modelVersion(other.id).family === family);
    const defaultEffort = row.efforts.includes(kin?.defaultEffort) ? kin.defaultEffort
      : row.efforts.includes('high') ? 'high' : row.defaultEffort || row.efforts[0] || null;
    return {
      id: row.id, label: named.label, short: named.short, efforts: [...row.efforts], defaultEffort,
      effortInModelId: vendor === 'antigravity' && row.efforts.length > 0, speeds: [...row.speeds],
      ...(row.context ? { context: row.context } : {}),
      ...(row.credits ? { credits: true } : {}),
    };
  }

  /** Every model that a vendor offers, in the vendor's order. `extra` are entries from another source. */
  function offered(vendor, extra = []) {
    const cacheable = !extra || extra.length === 0;
    let cacheKey = '';
    if (cacheable) {
      cacheKey = ownSig(vendor, own(vendor));
      const hit = offeredCache.get(cacheKey);
      if (hit) return hit;
    }
    const given = answers(vendor);
    const rows = new Map();
    if (given.length) {
      const fullest = given.reduce((a, b) => (b.models.length > a.models.length ? b : a));
      for (const answer of [fullest, ...given]) {
        for (const row of answer.models) {
          const known = rows.get(row.id);
          if (!known) rows.set(row.id, entry(vendor, row));
          else if (!row.credits) delete known.credits;
        }
      }
    } else {
      for (const row of seeds[vendor]) rows.set(row.id, { ...row, efforts: [...row.efforts], speeds: [...(row.speeds || [])] });
    }
    for (const row of extra) if (!rows.has(row.id)) rows.set(row.id, { ...row });
    const result = [...rows.values()];
    if (cacheable) {
      if (offeredCache.size > 32) offeredCache.clear();
      offeredCache.set(cacheKey, result);
    }
    return result;
  }

  /**
   * { models, more }: the newest model of every family, and what else the vendor offers: earlier versions, and
   * models of another vendor that has a list of its own.
   */
  function catalog(vendor, extra = []) {
    const cacheable = !extra || extra.length === 0;
    let cacheKey = '';
    if (cacheable) {
      cacheKey = `${ownSig(vendor, own(vendor))}|${Math.floor(now() / 60_000)}`;
      const hit = catalogCache.get(cacheKey);
      if (hit) return hit;
    }
    const rows = offered(vendor, extra);
    if (!answers(vendor).length) {
      const res = { models: rows, more: [] };
      if (cacheable) {
        if (catalogCache.size > 32) catalogCache.clear();
        catalogCache.set(cacheKey, res);
      }
      return res;
    }
    const ownMaker = modelMaker(seeds[vendor][0]?.id || rows[0]?.id);
    const others = new Set(DISCOVERY_VENDORS.map((name) => modelMaker(seeds[name][0]?.id)).filter((name) => name && name !== ownMaker));
    const newest = new Map();
    for (const row of rows) {
      const { family, version } = modelVersion(row.id);
      const best = newest.get(family);
      if (!others.has(modelMaker(row.id)) && (!best || newerVersion(version, best.version))) newest.set(family, { id: row.id, version });
    }
    const top = new Set([...newest.values()].map((row) => row.id));
    const since = now() - NEW_FOR_MS;
    const models = rows.filter((row) => top.has(row.id)).map((row) => (vendors[vendor].first[row.id] > since ? { ...row, isNew: true } : row));
    // The first one is what a new lead gets. The others keep the vendor's order.
    const [first] = leadingModels(vendor, models);
    const res = { models: [first, ...models.filter((row) => row !== first)].filter(Boolean), more: rows.filter((row) => !top.has(row.id)) };
    if (cacheable) {
      if (catalogCache.size > 32) catalogCache.clear();
      catalogCache.set(cacheKey, res);
    }
    return res;
  }

  /** The model that follows one that is no longer offered: the newest of its family or of the nearest one. */
  function successor(vendor, id) {
    const { models } = catalog(vendor);
    const words = modelVersion(id).family.split('-');
    const near = (row) => {
      const other = modelVersion(row.id).family.split('-');
      let same = 0;
      while (same < words.length && words[same] === other[same]) same += 1;
      return same * 100 - Math.abs(other.length - words.length);
    };
    const row = models.filter((candidate) => candidate.id !== id).reduce((a, b) => (a && near(a) >= near(b) ? a : b), null);
    return row ? { id: row.id, label: row.label } : null;
  }

  /** What was known about a model that the vendor has removed, by its ID or name, or null. */
  function removed(vendor, text) {
    const gone = vendors[vendor]?.gone || {};
    const found = offeredModel(Object.values(gone).map((note) => entry(vendor, note.row)), text);
    if (!found || offered(vendor).some((row) => row.id === found.row.id)) return null;
    return { at: new Date(gone[found.row.id].at).toISOString(), entry: found.row };
  }

  /** Whether this account may use the model: true, or false when others may; null when nobody has said it. */
  function accountOffers(vendor, accountId, id) {
    if (!vendors[vendor] || typeof id !== 'string') return null;
    const given = answers(vendor);
    const has = (answer) => answer.models.some((row) => row.id === id || (vendor === 'antigravity' && row.efforts.some((level) => `${row.id}-${level}` === id)));
    if (!given.some(has)) return null;
    const answer = vendors[vendor].accounts[accountId];
    return answer && given.includes(answer) ? has(answer) : null;
  }

  /** For the windows: how old each list is and whether it is being renewed. */
  function info() {
    return Object.fromEntries(DISCOVERY_VENDORS.map((vendor) => {
      const given = answers(vendor);
      const busy = reading.has(vendor);
      return [vendor, {
        source: given.length ? 'program' : 'release',
        at: given.length ? new Date(Math.max(...given.map((answer) => answer.at))).toISOString() : null,
        reading: busy,
        failed: !busy && own(vendor).some((account) => account.enabled && live[vendor].failed[account.id]),
      }];
    }));
  }

  /** Takes over an answer. Returns whether the list has changed; an answer that makes no sense changes nothing. */
  function learn(vendor, accountId, answer) {
    const models = cleanRows(answer?.models);
    const kept = vendors[vendor];
    const makers = new Set([...seeds[vendor], ...Object.values(kept.accounts).flatMap((known) => known.models)].map((row) => modelMaker(row.id)));
    if (!models.length || (makers.size && !models.some((row) => makers.has(modelMaker(row.id))))) return null;
    const before = new Map(offered(vendor).map((row) => [row.id, row]));
    const said = JSON.stringify([kept.accounts[accountId]?.models]);
    const beginning = !Object.keys(kept.first).length && !seeds[vendor].length;
    kept.accounts[accountId] = { at: Number.isFinite(answer.at) ? Math.min(answer.at, now()) : now(), models };
    rev += 1;
    clearDerivedCaches();
    for (const row of models) {
      if (!Number.isFinite(kept.first[row.id])) kept.first[row.id] = beginning || seedRow(vendor, row.id) || known[vendor]?.includes(row.id) ? 0 : now();
      delete kept.gone[row.id];
    }
    const still = new Set(offered(vendor).map((row) => row.id));
    for (const [id, row] of before) if (!still.has(id)) kept.gone[id] = { at: now(), row: cleanRow(row) };
    for (const [id, note] of Object.entries(kept.gone)) {
      if (now() - note.at > REMEMBER_GONE_MS) { delete kept.gone[id]; delete kept.first[id]; }
    }
    return said !== JSON.stringify([models]);
  }

  const mark = (name) => {
    try { const stat = fs.statSync(name); return `${name}:${stat.size}:${Math.trunc(stat.mtimeMs)}`; } catch { return ''; }
  };
  const fileMark = (vendor, account) => listFiles(vendor, profileFolder(vendor, account.profileDir, env)).slice(0, 1).map(mark).join();

  function programMark(vendor) {
    const name = program(vendor);
    if (!name) return '';
    try { return mark(fs.realpathSync(name)); } catch { return ''; }
  }

  /** Reads what the programs have written themselves since the last look. Starts nothing. */
  function look(vendor) {
    let changed = false;
    for (const account of own(vendor)) {
      const stamp = fileMark(vendor, account);
      if (!stamp || live[vendor].files[account.id] === stamp) continue;
      live[vendor].files[account.id] = stamp;
      const found = readListFile(vendor, profileFolder(vendor, account.profileDir, env));
      if (found && !(found.at <= vendors[vendor].accounts[account.id]?.at)) changed = Boolean(learn(vendor, account.id, found)) || changed;
    }
    return changed;
  }

  async function askVendor(vendor, due) {
    let changed = false;
    const running = programMark(vendor);
    const given = [];
    for (const account of due) {
      if (stopped) return;
      given.push([account, await discover(vendor, { command: program(vendor), profileDir: account.profileDir, env, signal: lifetime.signal }).catch(() => null)]);
    }
    if (stopped) return;
    // All accounts are taken over together, so a model that only the last one has is never missing in between.
    for (const [account, found] of given) {
      const learned = found ? learn(vendor, account.id, found) : null;
      live[vendor].tried[account.id] = now();
      live[vendor].failed[account.id] = learned === null ? (live[vendor].failed[account.id] || 0) + 1 : 0;
      changed = Boolean(learned) || changed;
      live[vendor].files[account.id] = fileMark(vendor, account);
    }
    vendors[vendor].program = running;
    reading.delete(vendor);
    await save();
    if (!stopped) onChange({ vendor, changed });
  }

  /**
   * Asks the programs whose list is older than `age`. Returns at once: one program runs at a time, in the
   * background and with low priority, so nobody waits for it. Returns the vendors that are asked now.
   */
  function renew({ age = RENEW_EVERY_MS } = {}) {
    if (stopped || !started) return [];
    for (const vendor of DISCOVERY_VENDORS) {
      if (reading.has(vendor) || !program(vendor)) continue;
      const updated = Boolean(vendors[vendor].program) && programMark(vendor) !== vendors[vendor].program;
      const due = own(vendor).filter((account) => {
        if (!account.enabled) return false;
        const tried = live[vendor].tried[account.id];
        if (updated || tried === undefined) return updated || !(now() - vendors[vendor].accounts[account.id]?.at < age);
        return now() - tried >= (live[vendor].failed[account.id] ? Math.min(age, RETRY_MS) : age);
      });
      if (!due.length) continue;
      reading.add(vendor);
      queue = queue.then(() => askVendor(vendor, due)).catch(() => { reading.delete(vendor); });
    }
    return [...reading];
  }

  function check() {
    if (stopped) return;
    let changed = false;
    for (const vendor of DISCOVERY_VENDORS) {
      try { changed = look(vendor) || changed; } catch { /* a folder that cannot be read changes nothing */ }
    }
    if (changed) { void save(); onChange({ vendor: null, changed: true }); }
    renew();
  }

  /** Starts the background work. Without it the lists stay as they were kept. */
  function start({ delay = 2_000, every = MINUTE } = {}) {
    if (stopped || started) return;
    started = true;
    const first = setTimeout(() => { check(); renew({ age: RENEW_ON_OPEN_MS }); }, delay);
    const timer = setInterval(check, every);
    first.unref?.();
    timer.unref?.();
    lifetime.signal.addEventListener('abort', () => { clearTimeout(first); clearInterval(timer); }, { once: true });
  }

  async function stop() {
    stopped = true;
    lifetime.abort();
    await queue;
  }

  return { accountOffers, catalog, check, complete, getRevision: () => rev, info, learn, offered, removed, renew, start, stop, successor, settled: () => queue };
}

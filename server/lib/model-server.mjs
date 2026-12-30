// What a running model server says about itself: which model it serves, how many slots it has, how many are busy and
// how many conversations it keeps. Every window takes these facts from here, and nothing here assumes a model: a server
// that does not say what it serves is an "Unknown model".
//
// TESolo and the terminal Agent Launcher are Python programs. They hold the same rules in `tesolo_model_server.py`,
// and both are checked against the same answers: `tests/fixtures/model-servers.json`.

export const UNKNOWN_MODEL = 'Unknown model';

const MAX_BYTES = 1024 * 1024;
const MAX_MODELS = 40;

const text = (value, max = 120) => (typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, max) : '');
const whole = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const nonNegNum = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const some = (value) => whole(value) || null;
const first = (...values) => values.find((value) => value !== null && value !== undefined) ?? null;
const record = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const rowsOf = (value) => (Array.isArray(value) ? value.filter((row) => row && typeof row === 'object') : []);

/** One address for one server: `localhost`, `[::1]` and a missing `/v1` make no second one. */
export function serverAddress(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  const host = ['localhost', '[::1]', '0.0.0.0'].includes(url.hostname) ? '127.0.0.1' : url.hostname;
  const base = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}${base}`;
}

/** `/models/Name-Q4_K_M-00001-of-00004.gguf` is the file of `Name-Q4_K_M`. */
function withoutFile(id) {
  const name = /^(?:[\\/~.]|[a-z]:[\\/])|\.gguf$/i.test(id) ? id.split(/[\\/]/).filter(Boolean).pop() || '' : id;
  return name.replace(/(?:-\d{5}-of-\d{5})?\.gguf$/i, '');
}

/** Normalize lowercase model slugs into readable display labels (e.g. `custom-model-30b` -> `Custom-Model-30B`). */
const spelled = (id) => withoutFile(id).split('-').map((part) => (
  (/\d/.test(part) && part.length <= 4) || /^te(?:ci|solo)/.test(part) ? part.toUpperCase()
    : part.charAt(0).toUpperCase() + part.slice(1))).join('-');

function engineOf(health, props, row = {}) {
  const owner = text(row.owned_by);
  if (/^tesolo/i.test(text(props.runtime) || text(health.runtime)) || some(record(health.scheduler).max_interactive_slots)
    || text(row.model_family) || /^tesolo/i.test(owner)) return 'tesolo';
  if (owner === 'llamacpp' || props.build_info || some(props.total_slots)) return 'llama.cpp';
  return { vllm: 'vllm', library: 'ollama', organization_owner: 'lmstudio' }[owner] || null;
}

/**
 * Reads the answers of one server, given by path as `{ status, body }`. `answers` is false when nothing came back,
 * `loading` is true while the model is not ready yet, and `locked` when the server wants a key. A number that the
 * server does not tell is null.
 */
export function describeModelServer(answers = {}) {
  const at = (path) => (answers[path]?.status === 200 ? answers[path].body : null);
  const health = record(answers['/health']?.status === 404 ? null : answers['/health']?.body);
  const scheduler = record(health.scheduler);
  const props = record(at('/props'));
  const rows = rowsOf(record(at('/v1/models')).data)
    .filter((row) => text(row.id, 400) && !/(?:^|[-_/:])embed/i.test(row.id)).slice(0, MAX_MODELS);
  const engine = engineOf(health, props, rows[0]);

  const loaded = new Map(); // id -> context, for the models that are loaded now, as far as the server tells
  for (const row of rowsOf(record(at('/api/ps')).models)) loaded.set(text(row.model || row.name, 400), some(row.context_length));
  for (const row of rowsOf(record(at('/api/v0/models')).data)) {
    if (row.state === 'loaded') loaded.set(text(row.id, 400), some(row.loaded_context_length));
  }
  for (const row of rows) if (record(row.status).value === 'loaded') loaded.set(text(row.id, 400), null);

  const models = rows.map((row) => {
    const id = text(row.id, 400);
    return {
      id,
      name: text(row.display_name) || (engine === 'tesolo' ? spelled(id) : text(withoutFile(id))) || null,
      contextLength: first(loaded.get(id), some(row.context_length), some(row.max_model_len), some(record(row.meta).n_ctx)),
      loaded: loaded.has(id),
    };
  });
  // Our engine, llama.cpp and vLLM serve one model and list it first. Others offer all that is installed.
  const offers = engine === 'ollama' || engine === 'lmstudio' || rows.some((row) => record(row.status).value);
  let served = models.find((model) => model.loaded) || (offers && models.length > 1 ? null : models[0]) || null;
  const canonical = text(health.canonical_model, 400);
  const said = canonical || text(health.model, 400) || text(props.model_alias, 400);
  if (engine === 'tesolo' && canonical) {
    const exact = models.find((model) => model.id === canonical);
    served = exact || { id: canonical, name: spelled(canonical), contextLength: served?.contextLength ?? models[0]?.contextLength ?? null, loaded: true };
  } else if (!served && said && engine === 'tesolo') {
    served = { id: said, name: spelled(said), contextLength: null };
  }

  const slots = rowsOf(at('/slots'));
  const avail = record(at('/v1/slots/availability'));
  const count = (known, wanted) => (slots.length && slots.every(known) ? slots.filter(wanted).length : null);
  const waiting = [scheduler.queued_interactive, scheduler.queued_bulk].map(whole).filter((n) => n !== null);
  const activeSeats = first(whole(health.active_seats), whole(avail.active_seats));
  const maxSeats = first(some(health.max_seats), some(avail.max_seats));
  const freeSeatsEst = first(whole(health.free_seats_est), whole(avail.free_seats_est));
  const globalPagesFree = first(whole(health.global_pages_free), whole(avail.global_pages_free));
  const globalPagesTotal = first(some(health.global_pages_total), some(avail.global_pages_total));
  const kvFreeRatio = (globalPagesFree !== null && globalPagesTotal !== null && globalPagesTotal > 0)
    ? Math.max(0, Math.min(1, Number((globalPagesFree / globalPagesTotal).toFixed(4))))
    : null;
  const healthMetrics = record(health.metrics);
  const tokensGeneratedTotal = first(whole(health.tokens_generated_total), whole(avail.tokens_generated_total), whole(healthMetrics.tokens_generated_total));
  const promptTokensTotal = first(whole(health.prompt_tokens_total), whole(avail.prompt_tokens_total), whole(healthMetrics.prompt_tokens_total));
  const reportedTokPerSec = first(
    nonNegNum(health.aggregate_tok_s),
    nonNegNum(health.gen_tok_s),
    nonNegNum(health.tokens_per_second),
    nonNegNum(scheduler.aggregate_tok_s),
    nonNegNum(avail.aggregate_tok_s),
  );
  const aggregateTokPerSec = reportedTokPerSec !== null ? Number(reportedTokPerSec.toFixed(1)) : null;
  const reportedPromptTokPerSec = first(
    nonNegNum(health.prompt_tok_s),
    nonNegNum(health.read_tok_s),
    nonNegNum(scheduler.prompt_tok_s),
  );
  const promptTokPerSec = reportedPromptTokPerSec !== null ? Number(reportedPromptTokPerSec.toFixed(1)) : null;

  const status = ['/health', '/v1/models'].map((path) => answers[path]?.status).filter(Boolean);
  return {
    // A gateway answers 502 or 504 for a server that does not run.
    answers: status.some((code) => code < 500 || code === 503),
    loading: health.ok === false || status.includes(503),
    locked: [401, 403].includes(answers['/v1/models']?.status),
    // Several models to choose from. Our own engine serves one model, and lists other names only for older programs.
    choice: engine !== 'tesolo' && models.length > 1,
    engine,
    // Our engine keeps more conversations than it has slots, and lets the ones above wait for their turn.
    native: engine === 'tesolo',
    model: served?.id || null,
    name: served?.name || null,
    family: text(rows[0]?.model_family) || text(health.model_family) || null,
    models,
    contextLength: first(some(scheduler.context_length), served?.contextLength, some(health.ctx_per_slot),
      some(record(props.default_generation_settings).n_ctx)),
    slots: first(some(scheduler.max_interactive_slots), engine === 'tesolo' ? some(health.slots) : null,
      some(props.total_slots), some(slots.length), maxSeats),
    busy: first(whole(scheduler.active_count), count((row) => typeof row.is_processing === 'boolean', (row) => row.is_processing), activeSeats),
    waiting: waiting.length ? waiting.reduce((sum, n) => sum + n, 0) : null,
    cached: first(whole(scheduler.cached_sessions), whole(health.cached_sessions),
      count((row) => whole(row.cached_tokens) !== null, (row) => row.cached_tokens > 0)),
    ...(freeSeatsEst !== null ? { freeSeatsEst } : {}),
    ...(activeSeats !== null ? { activeSeats } : {}),
    ...(maxSeats !== null ? { maxSeats } : {}),
    ...(kvFreeRatio !== null ? { kvFreeRatio } : {}),
    ...(tokensGeneratedTotal !== null ? { tokensGeneratedTotal } : {}),
    ...(promptTokensTotal !== null ? { promptTokensTotal } : {}),
    ...(aggregateTokPerSec !== null ? { aggregateTokPerSec } : {}),
    ...(promptTokPerSec !== null ? { promptTokPerSec } : {}),
  };
}

/** What every window writes about the slots of a GPU: `6/8 slots · 10 cached`. */
export function slotsText({ slots = null, used = null, waiting = null, cached = null } = {}) {
  return [
    slots ? `${Math.min(used || 0, slots)}/${slots} slots` : used ? `${used} in use` : '',
    waiting ? `${waiting} waiting` : '',
    cached ? `${cached} cached` : '',
  ].filter(Boolean).join(' · ');
}

async function ask(fetchImpl, url, { apiKey, signal }) {
  try {
    const res = await fetchImpl(url, {
      redirect: 'error', signal, headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body || []) {
      size += chunk.length;
      if (size > MAX_BYTES) return { status: res.status, body: null };
      chunks.push(chunk);
    }
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    return { status: res.status, body };
  } catch {
    return null;
  }
}

/**
 * Asks one server and returns its answers by path. These are GET requests without content, so they cost the server next
 * to nothing. `onAnswer` gets the answers so far, each time one comes: a busy server can take seconds for one of them.
 */
export async function askModelServer(url, { fetchImpl = fetch, timeoutMs = 10_000, apiKey = '', onAnswer = null } = {}) {
  const address = serverAddress(url);
  const answers = {};
  if (!address) return answers;
  const signal = AbortSignal.timeout(timeoutMs);
  const get = (...paths) => Promise.all(paths.map(async (path) => {
    answers[path] = await ask(fetchImpl, address + path, { apiKey, signal });
    if (answers[path]) onAnswer?.(answers);
  }));
  await get('/health', '/v1/models');
  const owner = rowsOf(record(answers['/v1/models']?.body).data)[0]?.owned_by;
  if (owner === 'library') await get('/api/ps');
  else if (owner === 'organization_owner') await get('/api/v0/models');
  else if (describeModelServer(answers).answers && !record(answers['/health']?.body).scheduler) await get('/props', '/slots');
  return answers;
}

/** Says something about the server. One that restarts, has too much to do or wants another key is still the same one. */
const isNews = (path, { status, body }) => (status < 500 ? ![401, 403, 408, 429].includes(status) : path === '/health' && Boolean(body));

/** What a server was started with, as opposed to what it is doing right now. */
const setup = (reading) => JSON.stringify(reading && [reading.model, reading.name, reading.family, reading.contextLength,
  reading.slots, reading.native, reading.choice && reading.models]);

/**
 * Remembers what each server said last, by address. Callers that ask at the same time share one request, and nobody
 * waits longer than `waitMs`: a slow answer is there for the next one. A server that stops answering keeps the name it
 * had, with `answers` false. `onChange` hears of a server that says something else than before, for example because it
 * was started again with another model.
 */
export function createModelServers({ fetchImpl = (...args) => fetch(...args), now = Date.now, onChange = null } = {}) {
  const known = new Map();
  const nothing = Object.freeze({ ...describeModelServer(), address: null });
  function note(row, answers) {
    const before = setup(row.reading);
    for (const [path, answer] of Object.entries(answers)) if (answer && (isNews(path, answer) || !row.said[path])) row.said[path] = answer;
    const fresh = describeModelServer(answers);
    const { answers: any, loading, locked, busy, waiting, cached } = fresh;
    const sampleAt = now();
    let aggTps = fresh.aggregateTokPerSec !== undefined ? fresh.aggregateTokPerSec : null;
    const tokTotal = fresh.tokensGeneratedTotal !== undefined ? fresh.tokensGeneratedTotal : null;
    if (aggTps !== null) {
      row.tokRate = { lastTotal: tokTotal, lastAt: sampleAt, lastAdvanceAt: aggTps > 0 ? sampleAt : (row.tokRate?.lastAdvanceAt || 0), rate: aggTps };
    } else if (tokTotal !== null) {
      const tr = row.tokRate || { lastTotal: null, lastAt: 0, lastAdvanceAt: 0, rate: null };
      if (tr.lastTotal === null || tokTotal < tr.lastTotal) {
        tr.lastTotal = tokTotal;
        tr.lastAt = sampleAt;
        tr.lastAdvanceAt = sampleAt;
        tr.rate = busy === 0 ? 0 : null;
      } else {
        const dtSec = (sampleAt - tr.lastAt) / 1000;
        const delta = tokTotal - tr.lastTotal;
        if (delta > 0 && dtSec >= 0.25) {
          const inst = delta / dtSec;
          const smoothed = (tr.rate !== null && tr.rate > 0 && dtSec < 15) ? (0.65 * inst + 0.35 * tr.rate) : inst;
          tr.rate = Number(smoothed.toFixed(1));
          tr.lastTotal = tokTotal;
          tr.lastAt = sampleAt;
          tr.lastAdvanceAt = sampleAt;
        } else if (delta === 0 && dtSec >= 2 && (busy === 0 || (sampleAt - tr.lastAdvanceAt) >= 12_000)) {
          tr.rate = 0;
          tr.lastAt = sampleAt;
        }
      }
      row.tokRate = tr;
      aggTps = tr.rate;
    } else if (!any) {
      aggTps = null;
    } else if (row.tokRate && row.tokRate.rate !== null && (sampleAt - row.tokRate.lastAt) < 15_000) {
      aggTps = busy === 0 && (sampleAt - row.tokRate.lastAdvanceAt) >= 6_000 ? 0 : row.tokRate.rate;
    }
    const promptTotal = fresh.promptTokensTotal !== undefined ? fresh.promptTokensTotal : null;
    let promptTps = fresh.promptTokPerSec !== undefined ? fresh.promptTokPerSec : null;
    if (promptTps !== null) {
      row.promptRate = { lastTotal: promptTotal, lastAt: sampleAt, lastAdvanceAt: promptTps > 0 ? sampleAt : (row.promptRate?.lastAdvanceAt || 0), rate: promptTps };
    } else if (promptTotal !== null) {
      const pr = row.promptRate || { lastTotal: null, lastAt: 0, lastAdvanceAt: 0, rate: null };
      if (pr.lastTotal === null || promptTotal < pr.lastTotal) {
        pr.lastTotal = promptTotal;
        pr.lastAt = sampleAt;
        pr.lastAdvanceAt = sampleAt;
        pr.rate = busy === 0 ? 0 : null;
      } else {
        const dtSec = (sampleAt - pr.lastAt) / 1000;
        const delta = promptTotal - pr.lastTotal;
        if (delta > 0 && dtSec >= 0.25) {
          const inst = delta / dtSec;
          pr.rate = Number(((pr.rate && pr.rate > 0 ? (0.4 * pr.rate + 0.6 * inst) : inst)).toFixed(1));
          pr.lastTotal = promptTotal;
          pr.lastAt = sampleAt;
          pr.lastAdvanceAt = sampleAt;
        } else if (dtSec >= 6.0 && (busy === 0 || (sampleAt - pr.lastAdvanceAt) >= 10_000)) {
          pr.rate = 0;
          pr.lastAt = sampleAt;
        }
      }
      row.promptRate = pr;
      promptTps = pr.rate;
    } else if (!any) {
      promptTps = null;
    } else if (row.promptRate && row.promptRate.rate !== null && (sampleAt - row.promptRate.lastAt) < 15_000) {
      promptTps = busy === 0 && (sampleAt - row.promptRate.lastAdvanceAt) >= 6_000 ? 0 : row.promptRate.rate;
    }
    row.reading = {
      ...describeModelServer(row.said),
      address: row.address, answers: any, loading, locked, busy, waiting, cached, sampledAt: sampleAt,
      ...(fresh.freeSeatsEst !== undefined ? { freeSeatsEst: fresh.freeSeatsEst } : {}),
      ...(fresh.activeSeats !== undefined ? { activeSeats: fresh.activeSeats } : {}),
      ...(fresh.maxSeats !== undefined ? { maxSeats: fresh.maxSeats } : {}),
      ...(fresh.kvFreeRatio !== undefined ? { kvFreeRatio: fresh.kvFreeRatio } : {}),
      ...(tokTotal !== null ? { tokensGeneratedTotal: tokTotal } : {}),
      ...(aggTps !== null ? { aggregateTokPerSec: aggTps } : {}),
      ...(promptTotal !== null ? { promptTokensTotal: promptTotal } : {}),
      ...(promptTps !== null ? { promptTokPerSec: promptTps } : {}),
    };
    if (any && setup(row.reading) !== before) onChange?.(row.reading);
  }
  return {
    /** The last reading, or null. Never asks. */
    last: (url) => known.get(serverAddress(url))?.reading || null,
    async read(url, { maxAgeMs = 3000, waitMs = 2500, timeoutMs = 10_000, apiKey = '' } = {}) {
      const address = serverAddress(url);
      if (!address) return nothing;
      if (!known.has(address)) known.set(address, { address, said: {}, reading: null, at: 0, asking: null, apiKey: '' });
      const row = known.get(address);
      if (apiKey) row.apiKey = apiKey;
      // One that did not answer, or was loading, may have come back in the meantime.
      const age = row.reading?.answers && !row.reading.loading ? maxAgeMs : Math.min(maxAgeMs, 3000);
      if (row.reading && now() - row.at < age) return row.reading;
      row.asking ||= askModelServer(address, { fetchImpl, timeoutMs, apiKey: row.apiKey, onAnswer: (answers) => note(row, answers) })
        .then((answers) => {
          // Another program may answer there now. What it was not asked for is what the former one said.
          if (describeModelServer(answers).answers) for (const path of Object.keys(row.said)) if (!(path in answers)) delete row.said[path];
          note(row, answers);
          row.at = now();
        })
        .finally(() => { row.asking = null; });
      let timer;
      await Promise.race([row.asking, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
      return row.reading || { ...nothing, address };
    },
  };
}

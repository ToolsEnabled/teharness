// state-stream.js — a window's live copy of the hub state.
//
// The hub sends the whole state first (`event: state`), then, to windows that connect with
// ?patch=1, only what changed since the push the window last received (`event: patch`, made by
// server/lib/state-diff.mjs). A patch for another base means frames were lost: the window
// reconnects and starts again from the whole state. Used by the GUI (openStateStream) and the
// terminal UI (createStateStreamReader, applyStateDiff); no browser or Node globals at import.
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Two slots cover main selection and side selection, including an atomic swap.
// Across windows, a choice based on an older snapshot yields to a newer choice.
// Within one window, its own click order also survives a reload.
export function selectionIsSuperseded(order, versions, main, side, respectPeer = true) {
  if (!order || !versions) return false;
  const later = mark => mark && (mark.client === order.client
    ? mark.order >= order.order : respectPeer && mark.sequence > order.base);
  return Boolean((main && later(versions.main)) || (side && later(versions.side)));
}

export function applyStateDiff(a, d) {
  if (!isObj(d)) return a;
  if (own(d, '$v')) return d.$v;
  if (isObj(d.$o)) {
    const out = isObj(a) ? { ...a } : {};
    for (const k of Object.keys(d.$o)) {
      if (k === '__proto__') continue;
      out[k] = applyStateDiff(own(out, k) ? out[k] : undefined, d.$o[k]);
    }
    for (const k of Array.isArray(d.$x) ? d.$x : []) delete out[k];
    return out;
  }
  if (Array.isArray(d.$a)) {
    const prev = new Map((Array.isArray(a) ? a : []).filter(isObj).map((el) => [el.id, el]));
    const changes = isObj(d.$c) ? d.$c : {};
    return d.$a.map((id) => (own(changes, id) ? applyStateDiff(prev.get(id), changes[id]) : prev.get(id)));
  }
  if (isObj(d.$i)) {
    const n = Number(d.$n) || 0;
    const out = (Array.isArray(a) ? a : []).slice(0, n);
    while (out.length < n) out.push(null);
    for (const k of Object.keys(d.$i)) {
      const i = Number(k);
      if (Number.isInteger(i) && i >= 0 && i < n) out[i] = applyStateDiff(out[i], d.$i[k]);
    }
    return out;
  }
  return a;
}

// HTTP responses and stream frames can arrive in a different order from capture.
// A restarted hub starts a new sequence and an old response can still be in flight.
export function createSnapshotOrder() {
  let instance = null;
  let sequence = 0;
  const retired = new Set();
  return (version) => {
    if (!version) return true; // Older hubs do not version HTTP responses.
    if (!version.instance || !Number.isSafeInteger(version.sequence)) return false;
    if (version.instance !== instance) {
      if (retired.has(version.instance)) return false;
      if (instance !== null) retired.add(instance);
      instance = version.instance;
      sequence = 0;
    }
    if (version.sequence <= sequence) return false;
    sequence = version.sequence;
    return true;
  };
}

// Keeps one window's state from `state` and `patch` events. onState(state, rawJson|null);
// onResync() when a patch does not fit (the caller reconnects).
export function createStateKeeper({ onState, onResync }) {
  let state = null;
  let seq = null;
  return {
    reset() { state = null; seq = null; },
    seed(initialState, initialSeq) {
      if (initialState && Number.isSafeInteger(initialSeq) && initialSeq >= 0) {
        state = initialState;
        seq = initialSeq;
      }
    },
    handle(event, data) {
      if (event === 'state') {
        const next = JSON.parse(data);
        state = next;
        seq = next?.stateSeq ?? null;
        onState(state, data);
        return;
      }
      if (event === 'patch') {
        const p = JSON.parse(data);
        if (!state || p.base !== seq) {
          state = null;
          seq = null;
          onResync?.();
          return;
        }
        const next = applyStateDiff(state, p.d);
        next.serverTime = p.serverTime;
        next.stateSeq = p.seq;
        if (p.snapshotVersion) next.snapshotVersion = p.snapshotVersion;
        state = next;
        seq = p.seq;
        onState(state, null);
      }
    },
  };
}

// Browser: opens `${url}?patch=1` with EventSource and calls onState(state) for every update.
export function openStateStream(url, onState, options = {}) {
  const EventSourceCtor = options?.EventSourceImpl || globalThis.EventSource;
  const onConnectionChange = typeof options?.onConnectionChange === 'function' ? options.onConnectionChange : null;
  const inactivityTimeoutMs = options?.inactivityTimeoutMs === 0
    ? 0
    : (Number.isFinite(Number(options?.inactivityTimeoutMs)) && Number(options.inactivityTimeoutMs) > 0
      ? Number(options.inactivityTimeoutMs)
      : 40000);
  const healthUrl = typeof options?.healthUrl === 'string' && options.healthUrl ? options.healthUrl : '/health';
  const defaultProbeHealth = async () => {
    if (typeof globalThis.fetch !== 'function') return true;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
    timer?.unref?.();
    try {
      const res = await globalThis.fetch(healthUrl, { cache: 'no-store', ...(ctrl ? { signal: ctrl.signal } : {}) });
      return Boolean(res?.ok);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const probeHealth = typeof options?.probeHealth === 'function' ? options.probeHealth : defaultProbeHealth;

  let source = null;
  let closed = false;
  let reopenTimer = null;
  let watchdogTimer = null;
  let lastActivityAt = Date.now();
  let probing = false;
  let lastStatus = null;
  let seedState = options?.initialState ?? null;
  let seedSeq = Number.isSafeInteger(options?.initialSeq) && options.initialSeq >= 0 ? options.initialSeq : null;
  let seedInstance = typeof options?.initialInstance === 'string' && options.initialInstance ? options.initialInstance : null;

  const notifyStatus = (status) => {
    if (!onConnectionChange || status === lastStatus) return;
    lastStatus = status;
    try { onConnectionChange(status); } catch {}
  };
  const scheduleReopen = (delayMs = 300) => {
    if (closed || reopenTimer) return;
    reopenTimer = setTimeout(() => {
      reopenTimer = null;
      if (!closed) open();
    }, delayMs);
    reopenTimer.unref?.();
  };
  const resync = (delayMs = 300) => {
    try { source?.close(); } catch {}
    source = null;
    notifyStatus('reconnecting');
    scheduleReopen(delayMs);
  };

  const keeper = createStateKeeper({
    onState: (st) => onState(st),
    onResync: () => resync(300),
  });

  function open() {
    if (closed) return;
    if (reopenTimer) { clearTimeout(reopenTimer); reopenTimer = null; }
    try { source?.close(); } catch {}
    keeper.reset();
    lastActivityAt = Date.now();
    let target = `${url}${url.includes('?') ? '&' : '?'}patch=1`;
    if (seedState && seedSeq !== null) {
      keeper.seed(seedState, seedSeq);
      target += `&sinceSeq=${seedSeq}`;
      if (seedInstance) target += `&sinceInstance=${encodeURIComponent(seedInstance)}`;
      seedState = null;
      seedSeq = null;
      seedInstance = null;
    }
    const es = new EventSourceCtor(target);
    source = es;
    es.addEventListener('open', () => {
      if (source !== es || closed) return;
      lastActivityAt = Date.now();
      notifyStatus('connected');
    });
    es.addEventListener('error', () => {
      if (source !== es || closed) return;
      notifyStatus('reconnecting');
      if (es.readyState === 2) {
        try { es.close(); } catch {}
        source = null;
        scheduleReopen(1000);
      }
    });
    for (const ev of ['state', 'patch']) {
      es.addEventListener(ev, (msg) => {
        if (source !== es || closed) return;
        lastActivityAt = Date.now();
        notifyStatus('connected');
        try {
          keeper.handle(ev, msg.data);
        } catch {
          keeper.reset();
          resync(300);
        }
      });
    }
  }

  if (inactivityTimeoutMs > 0) {
    const checkEveryMs = Math.min(10000, Math.max(40, Math.floor(inactivityTimeoutMs / 4)));
    watchdogTimer = setInterval(async () => {
      if (closed || !source || probing) return;
      if (Date.now() - lastActivityAt < inactivityTimeoutMs) return;
      probing = true;
      try {
        const alive = await probeHealth();
        if (closed) return;
        if (alive) {
          lastActivityAt = Date.now();
        } else {
          notifyStatus('disconnected');
          try { source?.close(); } catch {}
          source = null;
          scheduleReopen(1000);
        }
      } finally {
        probing = false;
      }
    }, checkEveryMs);
    watchdogTimer.unref?.();
  }

  open();
  return {
    close() {
      closed = true;
      if (reopenTimer) { clearTimeout(reopenTimer); reopenTimer = null; }
      if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
      try { source?.close(); } catch {}
      source = null;
    },
  };
}

// Node (terminal UI): feed it the text chunks of an /api/events?patch=1 response.
export function createStateStreamReader({ onState, onResync }) {
  const keeper = createStateKeeper({ onState, onResync });
  let buf = '';
  return {
    reset() { buf = ''; keeper.reset(); },
    seed(initialState, initialSeq) { buf = ''; keeper.seed(initialState, initialSeq); },
    push(chunk) {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let event = 'message';
        const data = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith('event: ')) event = line.slice(7).trim();
          else if (line.startsWith('data: ')) data.push(line.slice(6));
        }
        if (!data.length) continue;
        try { keeper.handle(event, data.join('\n')); } catch { keeper.reset(); onResync?.(); }
      }
    },
  };
}

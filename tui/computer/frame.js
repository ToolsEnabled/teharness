const stage = document.querySelector('.computer-stage');
const frame = document.querySelector('iframe');
const status = document.querySelector('#status');
const hudStatus = document.querySelector('#hud-status');
const reconnect = document.querySelector('#reconnect');
const touch = document.querySelector('#touch');
const full = document.querySelector('#fullscreen');
const hud = document.querySelector('.computer-hud');
const hudToggle = document.querySelector('#hud-toggle');

const MAX_AUTO_RECONNECT_ATTEMPTS = 8;
const PROBE_TIMEOUT_MS = 3000;
const CONNECT_TIMEOUT_MS = 5000;
const NOVNC_LOOP_POLL_MS = 2000;

const initialFrameSrc = (typeof frame?.getAttribute === 'function' ? frame.getAttribute('src') : '')
  || frame?.src
  || 'novnc/view.html?work=0';

let direct = true;
let autoReconnectTimer = null;
let connectWatchdogTimer = null;
let probeAbortController = null;
let autoReconnectAttempts = 0;
let reconnectSeq = 0;
let reloadedSinceHttpRecovery = false;

function resolveFrameSrc() {
  const attr = typeof frame?.getAttribute === 'function' ? frame.getAttribute('src') : '';
  const prop = typeof frame?.src === 'string' ? frame.src : '';
  let raw = initialFrameSrc;
  const matchesAttr = Boolean(attr) && (
    prop === attr
    || prop.endsWith('/' + attr.replace(/^\.\//, ''))
    || (attr.startsWith('/') && prop.endsWith(attr))
  );
  if (prop && (!attr || (attr === initialFrameSrc && prop !== initialFrameSrc && !matchesAttr))) {
    raw = prop;
  } else if (attr) {
    raw = attr;
  }
  if (typeof location === 'object' && typeof location?.search === 'string' && location.search.length > 1) {
    try {
      const base = typeof location.href === 'string' && location.href ? location.href : 'http://127.0.0.1/';
      const u = new URL(raw, base);
      const outer = new URLSearchParams(location.search);
      let changed = false;
      for (const [k, v] of outer.entries()) {
        if (!u.searchParams.has(k)) {
          u.searchParams.set(k, v);
          changed = true;
        }
      }
      if (changed) {
        return raw.startsWith('http://') || raw.startsWith('https://')
          ? u.href
          : `${raw.split('?')[0]}?${u.searchParams.toString()}`;
      }
    } catch {}
  }
  return raw;
}

function isNoVncRetryLoopActive() {
  try {
    const doc = frame?.contentDocument;
    if (!doc || typeof doc.querySelector !== 'function') return false;
    const notice = doc.querySelector('#notice');
    if (!notice) return false;
    const text = String(notice.textContent || '');
    return text.includes('Reconnecting to your computer') || text.includes('Preparing your computer');
  } catch {
    return false;
  }
}

function clearAutoReconnect() {
  if (autoReconnectTimer) {
    clearTimeout(autoReconnectTimer);
    autoReconnectTimer = null;
  }
  if (connectWatchdogTimer) {
    clearTimeout(connectWatchdogTimer);
    connectWatchdogTimer = null;
  }
  if (probeAbortController) {
    try { probeAbortController.abort(); } catch {}
    probeAbortController = null;
  }
}

function scheduleAutoReconnect(customDelayMs = null) {
  if (autoReconnectTimer || stage?.dataset?.state === 'ready') return;
  if (customDelayMs === null && autoReconnectAttempts >= MAX_AUTO_RECONNECT_ATTEMPTS) return;
  const delayMs = customDelayMs !== null
    ? customDelayMs
    : Math.min(8000, 1000 * (2 ** Math.min(3, autoReconnectAttempts)));
  if (customDelayMs === null) autoReconnectAttempts += 1;
  autoReconnectTimer = setTimeout(() => {
    autoReconnectTimer = null;
    void triggerReconnect({ manual: false });
  }, delayMs);
}

async function probeReachable(targetSrc) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  probeAbortController = controller;
  const timeoutId = controller ? setTimeout(() => {
    try { controller.abort(); } catch {}
  }, PROBE_TIMEOUT_MS) : null;
  try {
    const res = await fetch(targetSrc, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      ...(controller ? { signal: controller.signal } : {}),
    });
    return Boolean(res && res.ok);
  } catch {
    return false;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (probeAbortController === controller) probeAbortController = null;
  }
}

function handleFailedAttempt() {
  setState('disconnected', 'Disconnected');
  scheduleAutoReconnect();
}

async function triggerReconnect({ manual = false } = {}) {
  clearAutoReconnect();
  // Keep noVNC's own in-memory WebSocket retry loop undisturbed while it is still retrying.
  if (!manual && isNoVncRetryLoopActive()) {
    setState('disconnected', 'Disconnected');
    scheduleAutoReconnect(NOVNC_LOOP_POLL_MS);
    return;
  }
  const seq = ++reconnectSeq;
  const targetSrc = resolveFrameSrc();
  if (manual) {
    reloadedSinceHttpRecovery = false;
    setState('connecting', 'Reconnecting…');
  }
  const ok = await probeReachable(targetSrc);
  if (seq !== reconnectSeq || stage?.dataset?.state === 'ready') return;
  if (!ok) {
    reloadedSinceHttpRecovery = false;
    handleFailedAttempt();
    return;
  }
  if (!manual && reloadedSinceHttpRecovery && isNoVncRetryLoopActive()) {
    setState('disconnected', 'Disconnected');
    scheduleAutoReconnect(NOVNC_LOOP_POLL_MS);
    return;
  }
  reloadedSinceHttpRecovery = true;
  setState('connecting', 'Reconnecting…');
  frame.src = targetSrc;
  connectWatchdogTimer = setTimeout(() => {
    connectWatchdogTimer = null;
    if (seq !== reconnectSeq || stage?.dataset?.state === 'ready') return;
    handleFailedAttempt();
  }, CONNECT_TIMEOUT_MS);
}

function setState(state, text) {
  stage.dataset.state = state;
  status.textContent = text;
  if (hudStatus) hudStatus.textContent = text;
  if (reconnect) reconnect.hidden = state !== 'disconnected';
  if (state !== 'ready' && hud) {
    hud.dataset.open = 'false';
    hudToggle?.setAttribute('aria-expanded', 'false');
  }
}

hudToggle?.addEventListener('click', () => {
  const open = hud.dataset.open !== 'true';
  hud.dataset.open = open ? 'true' : 'false';
  hudToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
});

reconnect?.addEventListener('click', () => {
  autoReconnectAttempts = 0;
  void triggerReconnect({ manual: true });
});

touch?.addEventListener('click', () => {
  frame.contentWindow?.postMessage(
    { type: 'tesi-touch-mode', mode: direct ? 'trackpad' : 'direct', persist: true },
    location.origin,
  );
});

full?.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    if (hudStatus) hudStatus.textContent = 'Full screen unavailable';
  }
});

document.addEventListener('fullscreenchange', () => {
  if (full) full.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
});

addEventListener('message', (event) => {
  if (event.origin !== location.origin || event.source !== frame.contentWindow) return;
  if (event.data?.type === 'tesi-touch-mode-changed') {
    direct = event.data.mode === 'direct';
    if (touch) touch.textContent = direct ? 'Direct touch' : 'Trackpad';
  }
  if (event.data?.type === 'tesi-display-connected') {
    reconnectSeq += 1;
    clearAutoReconnect();
    autoReconnectAttempts = 0;
    reloadedSinceHttpRecovery = false;
    setState('ready', 'Connected');
    fetch('ready', { method: 'POST' }).catch(() => {});
    try { frame.focus(); } catch {}
  }
  if (event.data?.type === 'tesi-display-disconnected') {
    setState('disconnected', 'Disconnected');
    if (isNoVncRetryLoopActive()) {
      scheduleAutoReconnect(NOVNC_LOOP_POLL_MS);
    } else {
      scheduleAutoReconnect();
    }
  }
  if (event.data?.type === 'tesi-user-input' && hud?.dataset.open === 'true') {
    hud.dataset.open = 'false';
    hudToggle?.setAttribute('aria-expanded', 'false');
  }
});

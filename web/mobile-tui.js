// TEHarness Mobile Terminal UI — terminal-first look with 1.0.50 mobile phone-ledger usability.
// Activated strictly on mobile/touch viewports (never on desktop). Works seamlessly over both
// the local hub (/api/* + /api/events) and the online E2E-encrypted WebSocket bridge (seal.mjs).

export const MOBILE_TUI_MODE_KEY = 'teharness:mobile-tui:mode';
const THEME_KEY = 'teharness:mobile-tui:theme';
const DRAFT_PREFIX = 'teharness:mobile-tui:draft:';

export function isPhoneDevice(win = globalThis) {
  try {
    const coarse = Boolean(win.matchMedia?.('(pointer: coarse)')?.matches);
    const hover = Boolean(win.matchMedia?.('(hover: hover)')?.matches);
    const width = Number(win.innerWidth) || 0;
    return (coarse && !hover) || (width > 0 && width <= 768);
  } catch {
    return false;
  }
}

export function shouldUseMobileTui(win = globalThis) {
  try {
    const qs = new URLSearchParams(win.location?.search || '');
    const ptyParam = qs.get('pty');
    const modeParam = (qs.get('mode') || '').toLowerCase();
    if (ptyParam === '1' || ptyParam === 'true' || modeParam === 'pty') return false;
    if (qs.get('mobile') === '1' || modeParam === 'mobile') return true;
    const saved = win.localStorage?.getItem?.(MOBILE_TUI_MODE_KEY);
    if (saved === 'pty') return false;
    if (saved === 'mobile') return true;
    return isPhoneDevice(win);
  } catch {
    return false;
  }
}

export function projectTxPreset(state) {
  return String(state?.activationLayer?.preset || 'off').toLowerCase();
}

export function leadTotalMessages(lead) {
  const liveLen = Array.isArray(lead?.messages) ? lead.messages.length : 0;
  if (Number.isFinite(Number(lead?.messageCount))) return Math.max(liveLen, Number(lead.messageCount));
  if (Number.isFinite(Number(lead?.messagesOmitted))) return liveLen + Math.max(0, Number(lead.messagesOmitted));
  return liveLen;
}

export function projectPoolInstances(pool) {
  if (!pool || typeof pool !== 'object') return [];
  const UNKNOWN = 'Unknown model';
  const rows = [];
  const leadNames = (row) => (Array.isArray(row?.boundLeads) ? row.boundLeads.map((l) => l?.name).filter(Boolean) : []);
  for (const row of pool.yourGpus?.local || []) {
    if (!row?.active) continue;
    rows.push({
      id: `slot-${row.slot}`,
      kind: 'local',
      name: row.label || 'Local GPU',
      provider: 'Your computer',
      gpu: row.gpu || row.label || 'GPU',
      model: row.modelLabel || row.model || UNKNOWN,
      slotsUsed: row.busySlots ?? 0,
      slotsTotal: row.nSlots || 0,
      status: row.healthy ? 'running' : 'not answering',
      ready: Boolean(row.healthy),
      leads: leadNames(row),
    });
  }
  for (const row of pool.yourGpus?.colab?.slots || []) {
    if (!row || (!row.active && !row.launchActive)) continue;
    rows.push({
      id: `colab-${row.slot}`,
      kind: 'colab',
      name: `Colab slot ${row.slot}`,
      provider: `Google Colab${row.account || row.profile ? ` · ${row.account || row.profile}` : ''}`,
      gpu: row.gpu || row.target || 'GPU',
      model: row.modelLabel || row.model || UNKNOWN,
      slotsUsed: row.busySlots ?? 0,
      slotsTotal: row.nSlots || 0,
      status: row.launchActive ? 'starting' : (row.healthy ? 'running' : 'not answering'),
      ready: Boolean(row.healthy),
      leads: leadNames(row),
    });
  }
  for (const row of pool.rentals?.active || []) {
    if (!row) continue;
    const st = String(row.status || 'running').replace(/_/g, ' ');
    rows.push({
      id: row.id || 'rental',
      kind: 'rental',
      name: row.gpu || row.id || 'Cloud GPU',
      provider: row.vendorLabel || row.vendor || 'Cloud',
      gpu: row.gpu || 'GPU',
      model: row.modelLabel || row.model || UNKNOWN,
      slotsUsed: row.busySlots ?? 0,
      slotsTotal: row.nSlots || row.slots || 0,
      status: st,
      ready: st === 'running' || st === 'ready',
      leads: leadNames(row),
    });
  }
  for (const row of pool.rentals?.pending || []) {
    if (!row) continue;
    rows.push({
      id: row.id || `pending-${row.vendor || 'cloud'}-${row.gpu || 'gpu'}`,
      kind: 'rental',
      name: row.gpu || row.label || 'Starting rental',
      provider: row.vendorLabel || row.vendor || 'Cloud',
      gpu: row.gpu || 'GPU',
      model: row.modelLabel || row.model || UNKNOWN,
      slotsUsed: 0,
      slotsTotal: row.slots || 1,
      status: String(row.status || 'starting').replace(/_/g, ' '),
      ready: false,
      leads: leadNames(row),
    });
  }
  for (const row of pool.rentals?.hpccSlots || []) {
    if (!row || (!row.active && !row.queued)) continue;
    rows.push({
      id: row.key || row.label || 'cluster',
      kind: 'cluster',
      name: row.label || 'Cluster slot',
      provider: 'Cluster',
      gpu: row.gpu || 'GPU',
      model: row.modelLabel || row.model || UNKNOWN,
      slotsUsed: row.busySlots ?? 0,
      slotsTotal: row.nSlots || 0,
      status: row.jobStatus || (row.queued ? 'queued' : 'running'),
      ready: Boolean(row.active && !row.queued),
      leads: [...leadNames(row), row.launchedByLead?.name].filter(Boolean),
    });
  }
  return rows;
}

export function projectModelGroups(state, modelsRes) {
  const groups = [];
  const teItems = [
    { key: 'te:orch', provider: 'te', model: 'orch', label: 'TE Orch (Auto)', short: 'Adaptive', kind: 'orch' },
    { key: 'te:launcher', provider: 'te', model: 'instance-manager', label: 'TE Agent Launcher', short: 'GPUs →', kind: 'route-instances' },
    { key: 'te:teci', provider: 'te', model: 'teci-preview', label: 'TECI', short: 'Hosted API', kind: 'teci' },
  ];
  groups.push({ id: 'te', name: 'TE', items: teItems });

  const providers = modelsRes?.providers || state?.providers || {};
  const SKIP = new Set(['ollama', 'custom', 'te', 'teci']);
  const priority = Array.isArray(state?.providerPriority) ? state.providerPriority : [];
  const orderedIds = [...new Set([...priority, ...Object.keys(providers)])].filter((id) => !SKIP.has(id) && providers[id]);
  for (const pid of orderedIds) {
    const prov = providers[pid];
    const list = [...(prov.models || []), ...(prov.moreModels || [])];
    const items = [];
    for (const item of list) {
      const mid = typeof item === 'string' ? item : (item?.id || item?.model || item?.name);
      const mlabel = typeof item === 'string' ? item : (item?.label || item?.name || item?.id);
      if (!mid) continue;
      items.push({ key: `${pid}:${mid}`, provider: pid, model: mid, label: mlabel, short: prov.short || pid, kind: 'frontier' });
    }
    if (items.length) groups.push({ id: pid, name: prov.name || pid, items });
  }
  return groups;
}

export function projectDiffPatch(diff) {
  if (!diff || typeof diff !== 'object') return '';
  if (typeof diff.hunk === 'string' && diff.hunk) return diff.hunk;
  if (typeof diff.patch === 'string' && diff.patch) return diff.patch;
  if (typeof diff.diff === 'string' && diff.diff) return diff.diff;
  if (Array.isArray(diff.lines) && diff.lines.length) return diff.lines.join('\n');
  return '';
}

export function projectChangelogHeadline(lead) {
  const sum = lead?.changelogSummary;
  if (!sum || typeof sum !== 'object') return '';
  if (typeof sum.latestTitle === 'string' && sum.latestTitle.trim()) return sum.latestTitle.trim();
  if (Array.isArray(sum.latestActions) && sum.latestActions.length) return String(sum.latestActions[0] || '').trim();
  if (typeof sum.latestHeadline === 'string' && sum.latestHeadline.trim()) return sum.latestHeadline.trim();
  return '';
}

export function setMobileTuiPreference(mode) {
  try {
    if (mode === 'pty' || mode === 'mobile') localStorage.setItem(MOBILE_TUI_MODE_KEY, mode);
    else localStorage.removeItem(MOBILE_TUI_MODE_KEY);
  } catch {}
}

export function ensureMobileStyles() {
  const existing = document.querySelector('link[data-mtui-css], link[href="mobile-tui.css"]');
  if (existing) {
    if (existing.sheet) return Promise.resolve();
    return new Promise((done) => {
      existing.addEventListener('load', () => done(), { once: true });
      existing.addEventListener('error', () => done(), { once: true });
      setTimeout(done, 1200);
    });
  }
  return new Promise((done) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'mobile-tui.css';
    link.dataset.mtuiCss = '1';
    link.addEventListener('load', () => done(), { once: true });
    link.addEventListener('error', () => done(), { once: true });
    document.head.append(link);
    setTimeout(done, 1200);
  });
}

export async function mountMobilePtyChrome({
  guiUrl = '../',
  computersUrl = '',
  sendKey,
  onBeforeLeave,
} = {}) {
  await ensureMobileStyles();
  document.documentElement.setAttribute('data-mobile-pty', 'on');
  document.documentElement.removeAttribute('data-mobile-tui');

  const backToMobile = () => {
    setMobileTuiPreference('mobile');
    onBeforeLeave?.();
    const u = new URL(location.href);
    u.searchParams.delete('pty');
    u.searchParams.delete('mode');
    location.assign(u.href);
  };

  if (!document.getElementById('te-pty-topbar')) {
    const top = h('div', { id: 'te-pty-topbar', className: 'te-pty-topbar' });
    for (const evt of ['pointerdown', 'pointerup', 'touchstart', 'click']) top.addEventListener(evt, (e) => e.stopPropagation());
    const right = h('div', { className: 'te-pty-group' },
      computersUrl ? h('a', { className: 'te-pty-btn', href: computersUrl, text: 'Computers' }) : null,
      h('a', {
        className: 'te-pty-btn',
        href: guiUrl,
        text: 'GUI',
        onClick: () => { onBeforeLeave?.(); },
      }),
    );
    top.append(
      h('button', { type: 'button', className: 'te-pty-btn primary', text: '‹ Mobile TUI', onClick: backToMobile }),
      right,
    );
    document.body.append(top);
  }

  if (!document.getElementById('te-touch-bar')) {
    const bar = h('div', { id: 'te-touch-bar', className: 'te-touch-bar', role: 'toolbar', 'aria-label': 'Terminal touch controls' });
    for (const evt of ['pointerdown', 'pointerup', 'touchstart', 'click']) bar.addEventListener(evt, (e) => e.stopPropagation());
    const keysEl = document.getElementById('keys');
    const buttons = [
      ['Keys', 'Toggle keyboard', () => {
        if (!keysEl) return;
        if (document.activeElement === keysEl) keysEl.blur();
        else keysEl.focus({ preventScroll: true });
      }],
      ['Esc', 'Escape', () => sendKey?.('\x1b')],
      ['Tab', 'Tab', () => sendKey?.('\t')],
      ['^C', 'Ctrl+C', () => sendKey?.('\x03')],
      ['↑', 'Up arrow', () => sendKey?.('\x1b[A')],
      ['↓', 'Down arrow', () => sendKey?.('\x1b[B')],
      ['↵', 'Enter', () => sendKey?.('\r')],
      ['TUI', 'Switch to Mobile TUI', backToMobile, 'primary'],
    ];
    for (const [label, aria, onPress, kind] of buttons) {
      bar.append(h('button', {
        type: 'button',
        className: kind === 'primary' ? 'te-touch-key primary' : 'te-touch-key',
        'aria-label': aria,
        text: label,
        onClick: (e) => { e.preventDefault(); e.stopPropagation(); onPress(); },
      }));
    }
    const placeBar = () => {
      const vv = globalThis.visualViewport;
      if (!vv) { bar.style.bottom = '0px'; return; }
      const lift = Math.max(0, Math.round(innerHeight - (vv.offsetTop + vv.height)));
      bar.style.bottom = `${lift}px`;
    };
    globalThis.visualViewport?.addEventListener('resize', placeBar);
    globalThis.visualViewport?.addEventListener('scroll', placeBar);
    addEventListener('resize', placeBar);
    placeBar();
    document.body.append(bar);
  }
}

export async function bootLocalMobile({
  hubUrl,
  guiUrl,
  requestedLead = '',
  requestedView = '',
  sendKey,
  onBeforeLeave,
}) {
  if (!shouldUseMobileTui(globalThis)) {
    if (isPhoneDevice(globalThis)) {
      await mountMobilePtyChrome({ guiUrl, sendKey, onBeforeLeave });
    }
    return false;
  }
  await ensureMobileStyles();
  const base = new URL(hubUrl, document.baseURI);
  mountMobileTui({
    mode: 'local',
    guiUrl,
    requestedLead,
    requestedView,
    apiFetch: (apiPath, init = {}) => fetch(new URL(apiPath.replace(/^\//, ''), base), { credentials: 'same-origin', ...init }),
    openEvents: (apiPath, { onOpen, onEvent, onError }) => {
      const es = new EventSource(new URL(apiPath.replace(/^\//, ''), base), { withCredentials: true });
      es.onopen = () => onOpen?.();
      es.onerror = () => onError?.();
      for (const name of ['state', 'patch', 'instances']) {
        es.addEventListener(name, (evt) => onEvent?.(name, evt.data));
      }
      return () => es.close();
    },
    onSwitchToPty: () => {
      const u = new URL(location.href);
      u.searchParams.set('pty', '1');
      u.searchParams.delete('mobile');
      location.assign(u.href);
    },
    onSwitchToGui: () => location.assign(guiUrl),
  });
  return true;
}

// -- State diff engine (matches server/lib/state-diff.mjs) -----------------------------------------------------------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function applyStateDiff(a, d) {
  if (!isObj(d)) return a;
  if (own(d, '$v')) return d.$v;
  if (isObj(d.$o)) {
    const out = isObj(a) ? { ...a } : {};
    for (const k of Object.keys(d.$o)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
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

// -- Pure helpers & formatters ---------------------------------------------------------------------------------------

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className' || k === 'class') el.className = String(v);
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'hidden' || k === 'disabled' || k === 'open' || k === 'selected' || k === 'checked' || k === 'readOnly') {
        el[k] = Boolean(v);
      } else if (k in el && k !== 'list' && k !== 'role' && !k.includes('-')) {
        el[k] = v;
      } else {
        el.setAttribute(k, String(v));
      }
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return el;
}

function oneLine(text, max = 140) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function providerClass(provider) {
  const p = String(provider || '').toLowerCase();
  if (p.includes('claude') || p.includes('anthropic')) return 'claude';
  if (p.includes('codex') || p.includes('openai')) return 'codex';
  if (p.includes('agy') || p.includes('antigravity') || p.includes('gemini')) return 'agy';
  if (p.includes('grok') || p.includes('xai')) return 'grok';
  if (p.includes('teci')) return 'teci';
  if (p.includes('custom') || p.includes('ollama') || p.includes('local')) return 'local';
  if (p === 'te' || p.includes('te-orch')) return 'te';
  return 'agy';
}

function providerShort(lead) {
  if (lead?.te?.kind === 'orch') return 'TE Orch';
  const p = String(lead?.providerLabel || lead?.provider || '').trim();
  const low = p.toLowerCase();
  if (low === 'agy' || low.includes('antigravity')) return 'AGY';
  if (low === 'claude') return 'Claude';
  if (low === 'codex') return 'Codex';
  if (low === 'grok') return 'Grok';
  if (low === 'teci') return 'TECI';
  return p || 'Agent';
}

function modelShort(lead) {
  const raw = String(lead?.modelLabel || lead?.model || '').trim();
  if (!raw) return providerShort(lead);
  return raw.length > 22 ? `${raw.slice(0, 21)}…` : raw;
}

function sandboxGlyph(lead, ws) {
  const mode = String(lead?.isolationMode || ws?.isolationMode || '').toLowerCase();
  if (mode === 'microvm-luks2' || mode === 'microvm' || mode === 'vm') return '⬢';
  if (mode === 'container' || mode === 'cluster') return '⬡';
  if (mode === 'encrypted-folder' || mode === 'folder-offline') return '▣';
  if (mode === 'folder-online' || mode === 'folder') return '◧';
  return '';
}

function leadIsWorking(lead) {
  if (!lead) return false;
  if (lead.status === 'working' || lead.status === 'running' || lead.status === 'streaming') return true;
  if (Array.isArray(lead.messages) && lead.messages.some((m) => m?.role === 'assistant' && m.streaming)) return true;
  return false;
}

function leadWorkingSince(lead) {
  if (!lead) return null;
  const live = Array.isArray(lead.messages) ? [...lead.messages].reverse().find((m) => m?.role === 'assistant' && m.streaming) : null;
  const raw = live?.startedAt || live?.at || lead.runStartedAt || lead.workingSince || lead.updatedAt;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw || ''));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function fmtElapsed(sinceMs, nowMs = Date.now()) {
  if (!sinceMs) return '';
  const sec = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m >= 60) {
    const hr = Math.floor(m / 60);
    return `${hr}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function fmtClock(at) {
  const ms = typeof at === 'number' ? at : Date.parse(String(at || ''));
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtRelative(at, nowMs = Date.now()) {
  const ms = typeof at === 'number' ? at : Date.parse(String(at || ''));
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diff = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 10_000 ? 0 : 1)}K`;
  return `${Math.round(v)}`;
}

function leadLatestActivityAt(lead) {
  const lastMsg = Array.isArray(lead?.messages) && lead.messages.length ? lead.messages[lead.messages.length - 1] : null;
  return lastMsg?.at || lead?.updatedAt || lead?.createdAt || null;
}

function leadPreviewText(lead) {
  if (!lead) return '';
  const cleanMd = (s) => oneLine(String(s || '').replace(/[`*_~]+/g, ''), 90);
  const live = Array.isArray(lead.messages) ? [...lead.messages].reverse().find((m) => m?.role === 'assistant' && m.streaming) : null;
  if (live?.statusLine) return cleanMd(live.statusLine);
  if (lead.statusLine) return cleanMd(lead.statusLine);
  if (lead.stoppedByRestart?.note) return cleanMd(lead.stoppedByRestart.note);
  const last = Array.isArray(lead.messages) ? [...lead.messages].reverse().find((m) => m?.text && !m.kind) : null;
  if (last?.text) return cleanMd(last.text);
  return lead.workspace || '';
}

function collectNeeds(state) {
  const leads = new Map((state?.leads || []).map((l) => [l.id, l]));
  const items = [];
  for (const ap of state?.pendingApprovals || []) {
    const lead = leads.get(ap.leadId);
    if (lead && ap.status === 'pending') {
      items.push({
        kind: 'approval',
        id: ap.id,
        leadId: lead.id,
        workerId: ap.workerId || null,
        leadName: lead.name || lead.id,
        text: oneLine(ap.summary || 'Approval required', 140),
        detail: ap.detail || ap.command || '',
        since: ap.requestedAt || null,
      });
    }
  }
  for (const lead of leads.values()) {
    for (const ask of lead.asks || []) {
      if (!ask.resolved && !ask.resolvedAt) {
        items.push({
          kind: 'ask',
          id: ask.id,
          leadId: lead.id,
          workerId: null,
          leadName: lead.name || lead.id,
          worker: ask.worker || '',
          options: Array.isArray(ask.options) && ask.options.length ? ask.options : ['Approve', 'Deny'],
          text: oneLine(ask.summary || ask.question || 'Worker asks for input', 140),
          since: ask.createdAt || ask.at || null,
        });
      }
    }
  }
  return items;
}

function effortLabel(effort) {
  const e = String(effort || 'high').toLowerCase();
  if (e === 'low') return 'Low';
  if (e === 'medium' || e === 'med') return 'Med';
  if (e === 'xhigh' || e === 'max') return 'XHigh';
  return 'High';
}

function fleetLabel(lead, state) {
  const mode = String(lead?.fleetMode || lead?.parallelism || state?.fleetMode || 'native').toLowerCase();
  if (lead?.fleetCustomLimit) return `${lead.fleetCustomLimit}x`;
  const map = {
    off: 'Off',
    native: 'Native',
    normal: 'Std',
    standard: 'Std',
    'efficient-fast': 'Fast',
    fast: 'Fast',
    'max-ship': 'Max',
    ultrafast: 'Max',
    twin: 'Twin',
  };
  return map[mode] || mode;
}

// -- Safe Terminal Markdown Renderer (zero innerHTML, strict CSP) ----------------------------------------------------

function copyText(text, onCopied) {
  const done = () => onCopied?.();
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    done?.();
  } catch {}
}

function renderInline(text) {
  const out = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+))/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('`')) {
      out.push(h('code', { text: tok.slice(1, -1) }));
    } else if (tok.startsWith('**')) {
      out.push(h('strong', { text: tok.slice(2, -2) }));
    } else if (tok.startsWith('[')) {
      out.push(h('a', { href: m[3], target: '_blank', rel: 'noopener noreferrer', text: m[2] }));
    } else {
      const cleanUrl = tok.replace(/[.,;:!?)\]]+$/, '');
      const trail = tok.slice(cleanUrl.length);
      out.push(h('a', { href: cleanUrl, target: '_blank', rel: 'noopener noreferrer', text: cleanUrl }));
      if (trail) out.push(document.createTextNode(trail));
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

function renderCodeBlock(lang, code, onToast) {
  const cleanLang = (lang || 'code').trim().toUpperCase().slice(0, 18);
  const isDiff = cleanLang === 'DIFF' || cleanLang === 'PATCH';
  const pre = h('pre', { className: 'mtui-code-pre' });
  if (isDiff) {
    for (const line of code.split('\n')) {
      let cls = 'mtui-diff-line';
      if (line.startsWith('+') && !line.startsWith('+++')) cls += ' add';
      else if (line.startsWith('-') && !line.startsWith('---')) cls += ' del';
      else if (line.startsWith('@@')) cls += ' hunk';
      pre.append(h('span', { className: cls, text: line || ' ' }));
    }
  } else {
    pre.textContent = code;
  }
  const copyBtn = h('button', {
    type: 'button',
    className: 'mtui-code-copy',
    text: 'Copy',
    onClick: () => copyText(code, () => {
      copyBtn.textContent = 'Copied';
      onToast?.('Copied code block');
      setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = 'Copy'; }, 1400);
    }),
  });
  return h('div', { className: 'mtui-code-box' },
    h('div', { className: 'mtui-code-head' },
      h('span', { text: `● ${cleanLang}` }),
      copyBtn,
    ),
    pre,
  );
}

function renderMarkdown(rawText, onToast) {
  const root = h('div', { className: 'mtui-md' });
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return root;

  const lines = text.split('\n');
  let i = 0;
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    const p = h('p');
    para.forEach((ln, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      p.append(...renderInline(ln));
    });
    root.append(p);
    para = [];
  };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = /^```([^\s`]*)\s*$/.exec(line);
    if (fence) {
      flushPara();
      const lang = fence[1] || '';
      const buf = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      root.append(renderCodeBlock(lang, buf.join('\n'), onToast));
      continue;
    }

    // Blank line
    if (!line.trim()) {
      flushPara();
      i += 1;
      continue;
    }

    // Heading
    const head = /^(#{1,3})\s+(.+)$/.exec(line);
    if (head) {
      flushPara();
      const tag = `h${head[1].length}`;
      root.append(h(tag, null, ...renderInline(head[2].trim())));
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      flushPara();
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      root.append(h('blockquote', null, ...renderInline(qLines.join(' '))));
      continue;
    }

    // Markdown table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      flushPara();
      const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        bodyRows.push(splitRow(lines[i]));
        i += 1;
      }
      const thead = h('thead', null, h('tr', null, ...headers.map((cell) => h('th', null, ...renderInline(cell)))));
      const tbody = h('tbody', null, ...bodyRows.map((row) =>
        h('tr', null, ...headers.map((_, ci) => h('td', null, ...renderInline(row[ci] ?? '')))),
      ));
      root.append(h('div', { className: 'mtui-table-wrap' }, h('table', { className: 'mtui-table' }, thead, tbody)));
      continue;
    }

    // Bullet list
    if (/^\s*[-*•▸]\s+/.test(line)) {
      flushPara();
      const ul = h('ul');
      while (i < lines.length && /^\s*[-*•▸]\s+/.test(lines[i])) {
        ul.append(h('li', null, ...renderInline(lines[i].replace(/^\s*[-*•▸]\s+/, ''))));
        i += 1;
      }
      root.append(ul);
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      flushPara();
      const ol = h('ol');
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        ol.append(h('li', null, ...renderInline(lines[i].replace(/^\s*\d+[.)]\s+/, ''))));
        i += 1;
      }
      root.append(ol);
      continue;
    }

    para.push(line);
    i += 1;
  }
  flushPara();
  return root;
}

// -- Slash command catalog -------------------------------------------------------------------------------------------

const SLASH_COMMANDS = [
  { cmd: '/model', desc: 'Switch provider & model', instant: true },
  { cmd: '/effort', desc: 'Set effort (low | medium | high | xhigh)', insert: '/effort ' },
  { cmd: '/fleet', desc: 'Set fleet mode (off | native | standard | fast | max | twin)', insert: '/fleet ' },
  { cmd: '/mode', desc: 'Switch Ask / Work mode', insert: '/mode ' },
  { cmd: '/goal', desc: 'Start autonomous goal loop', insert: '/goal ' },
  { cmd: '/scheduler', desc: 'Demand-scheduled continuation', insert: '/scheduler ' },
  { cmd: '/loop', desc: 'Repeating interval task', insert: '/loop ' },
  { cmd: '/stop', desc: 'Stop running turn immediately', instant: true },
  { cmd: '/compact', desc: 'Compact conversation context', insert: '/compact ' },
  { cmd: '/new', desc: 'Create a new lead', instant: true },
  { cmd: '/fork', desc: 'Fork this lead conversation', instant: true },
  { cmd: '/clear', desc: 'Clear this lead chat', instant: true },
  { cmd: '/tx', desc: 'Set t(x) offload (off | saver | auto | frontier)', insert: '/tx ' },
  { cmd: '/changes', desc: 'Open Changes & Changelogs view', instant: true },
  { cmd: '/workers', desc: 'Open Workers DAG view', instant: true },
  { cmd: '/offload', desc: 'Open Offload settings view', instant: true },
  { cmd: '/instances', desc: 'Open GPU Instances view', instant: true },
  { cmd: '/system', desc: 'Open System & Settings view', instant: true },
  { cmd: '/theme', desc: 'Switch theme (dark | tokyo-night | light)', insert: '/theme ' },
  { cmd: '/connect', desc: 'Approve a browser (6 digits)', insert: '/connect ' },
  { cmd: '/pty', desc: 'Switch to Raw PTY Terminal', instant: true },
  { cmd: '/gui', desc: 'Switch to 1.0.50 GUI', instant: true },
];

const OWN_LEAD_SLASH = {
  '/pause': 'pause',
  '/unpause': 'unpause',
  '/goal': 'goal',
  '/loop': 'loop',
  '/delay': 'delay',
  '/schedule': 'agent-schedules',
  '/schedules': 'agent-schedules',
  '/hillclimb': 'hillclimb',
  '/monitor': 'monitor',
  '/event-owner': 'event-owner',
  '/task-owner': 'task-owner',
  '/event-planner': 'event-planner',
  '/scheduler': 'scheduler',
  '/sheduler': 'scheduler',
};

const TABS = [
  { id: 'leads', label: 'Leads' },
  { id: 'workers', label: 'Workers' },
  { id: 'changes', label: 'Changes' },
  { id: 'offload', label: 'Offload' },
  { id: 'instances', label: 'Instances' },
  { id: 'system', label: 'System' },
];

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];
const FLEET_OPTIONS = [
  { id: 'off', label: 'Off', desc: 'Single lead turn only' },
  { id: 'native', label: 'Native', desc: 'Provider native subagents' },
  { id: 'normal', label: 'Standard', desc: 'Balanced TEHarness fleet' },
  { id: 'efficient-fast', label: 'Efficient Fast', desc: 'Fast parallel workers' },
  { id: 'max-ship', label: 'Max Ship', desc: 'Maximum throughput' },
  { id: 'twin', label: 'Twin', desc: 'Dual cross-verification' },
];

// -- Main Mount ------------------------------------------------------------------------------------------------------

export function mountMobileTui({
  mode = 'local',
  computerName = '',
  computerId = '',
  guiUrl = '../',
  computersUrl = '/app/?list=1',
  requestedLead = '',
  requestedView = '',
  apiFetch,
  openEvents,
  onSwitchToPty,
  onSwitchToGui,
  getPairedComputers = null,
}) {
  const doc = document;
  const html = doc.documentElement;
  html.setAttribute('data-mobile-tui', 'on');
  html.removeAttribute('data-mobile-pty');

  // Theme init
  const savedTheme = (() => { try { return localStorage.getItem(THEME_KEY) || ''; } catch { return ''; } })();
  let activeTheme = savedTheme || 'dark';
  const applyTheme = (name) => {
    const clean = name === 'light' || name === 'tokyo-night' ? name : 'dark';
    activeTheme = clean;
    if (clean === 'dark') html.removeAttribute('data-te-theme');
    else html.setAttribute('data-te-theme', clean);
    const meta = doc.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', clean === 'light' ? '#f8f9fb' : clean === 'tokyo-night' ? '#1a1b26' : '#070709');
    try { localStorage.setItem(THEME_KEY, clean); } catch {}
  };
  applyTheme(activeTheme);

  // Visual viewport height lock (keeps composer cleanly above iOS/Android keyboard)
  const syncViewport = () => {
    const vv = globalThis.visualViewport;
    const hPx = Math.round(vv ? vv.height : innerHeight);
    const topPx = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
    html.style.setProperty('--mtui-h', `${hPx}px`);
    html.style.setProperty('--mtui-top', `${topPx}px`);
  };
  syncViewport();
  globalThis.visualViewport?.addEventListener('resize', syncViewport);
  globalThis.visualViewport?.addEventListener('scroll', syncViewport);
  addEventListener('resize', syncViewport);
  addEventListener('orientationchange', syncViewport);

  // App state
  const ui = {
    state: null,
    stateSeq: null,
    connStatus: 'connecting', // connecting | connected | reconnecting | error
    connNote: '',
    tab: ['leads', 'workers', 'changes', 'offload', 'instances', 'system'].includes(requestedView) ? requestedView : 'leads',
    screen: requestedLead ? 'chat' : 'tabs', // tabs | chat
    leadId: requestedLead || '',
    search: '',
    collapsedWs: new Set(),
    expandedLeadWorkers: new Set(),
    changesLeadId: '',
    changesSubTab: 'changelogs', // changelogs | diffs
    changelogCache: new Map(),   // leadId -> { at, loading, data, error }
    modelsCache: null,
    instancesCache: { at: 0, loading: false, data: null, error: '' },
    olderMessages: new Map(),    // leadId -> { messages, start, total, loading }
    queueCache: new Map(),       // leadId -> items[]
    optimisticMsgs: new Map(),   // leadId -> [{ id, text, at }]
    sending: false,
    stickToBottom: true,
    lastChatRenderKey: '',
    sheet: null,
  };

  // Persistent DOM skeleton (composer never re-created on SSE ticks!)
  doc.getElementById('mtui-root')?.remove();
  const headerEl = h('header', { className: 'mtui-header' });
  const tabsEl = h('nav', { className: 'mtui-tabs', 'aria-label': 'TEHarness views' });
  const connBannerEl = h('div', { className: 'mtui-conn-banner', hidden: true });
  const bodyEl = h('main', { className: 'mtui-body' });

  // Persistent Chat shell (attached to bodyEl when ui.screen === 'chat')
  const chatNeedsSlot = h('div');
  const chatMessagesEl = h('div', { className: 'mtui-messages' });
  const jumpLatestBtn = h('button', {
    type: 'button',
    className: 'mtui-jump-latest',
    text: '↓ Latest',
    hidden: true,
    onClick: () => {
      ui.stickToBottom = true;
      chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
      jumpLatestBtn.hidden = true;
    },
  });
  chatMessagesEl.addEventListener('scroll', () => {
    const gap = chatMessagesEl.scrollHeight - chatMessagesEl.scrollTop - chatMessagesEl.clientHeight;
    ui.stickToBottom = gap < 90;
    jumpLatestBtn.hidden = ui.stickToBottom;
  }, { passive: true });

  const workingStripEl = h('div', { className: 'mtui-working-strip', hidden: true });
  const queueStripEl = h('div', { className: 'mtui-queue-strip', hidden: true });

  const slashPopEl = h('div', { className: 'mtui-slash-pop', hidden: true });
  const textareaEl = h('textarea', {
    className: 'mtui-textarea',
    rows: 1,
    placeholder: 'Message lead or /command…',
    'aria-label': 'Message',
    enterkeyhint: 'send',
    autocomplete: 'off',
  });
  const modePillBtn = h('button', { type: 'button', className: 'mtui-pill', onClick: () => toggleMode() });
  const effortPillBtn = h('button', { type: 'button', className: 'mtui-pill', onClick: () => cycleEffort() });
  const fleetPillBtn = h('button', { type: 'button', className: 'mtui-pill', onClick: () => openFleetSheet() });
  const modelPillBtn = h('button', { type: 'button', className: 'mtui-pill', onClick: () => openModelSheet() });
  const stopBtn = h('button', {
    type: 'button',
    className: 'mtui-stop-btn',
    text: '■',
    'aria-label': 'Stop turn',
    title: 'Stop turn',
    hidden: true,
    onClick: () => stopActiveLead(),
  });
  const sendBtn = h('button', {
    type: 'button',
    className: 'mtui-send-btn',
    text: '↑',
    'aria-label': 'Send',
    onClick: () => submitComposer(),
  });

  const composerWrapEl = h('div', { className: 'mtui-composer-wrap' },
    slashPopEl,
    h('div', { className: 'mtui-input-box' },
      h('span', { className: 'mtui-prompt-glyph', text: '›' }),
      textareaEl,
    ),
    h('div', { className: 'mtui-controls' },
      h('div', { className: 'mtui-pills-scroll' }, modePillBtn, effortPillBtn, fleetPillBtn, modelPillBtn),
      stopBtn,
      sendBtn,
    ),
  );

  const chatShellEl = h('div', { className: 'mtui-chat-shell' },
    chatNeedsSlot,
    chatMessagesEl,
    jumpLatestBtn,
    workingStripEl,
    queueStripEl,
    composerWrapEl,
  );

  // Pull-up bottom sheet
  const sheetTitleEl = h('span', { className: 'mtui-sheet-title' });
  const sheetBodyEl = h('div', { className: 'mtui-sheet-body' });
  const sheetScrimEl = h('div', { className: 'mtui-sheet-scrim', onClick: () => closeSheet() });
  const sheetCloseBtn = h('button', { type: 'button', className: 'mtui-icon-btn', text: '×', 'aria-label': 'Close', onClick: () => closeSheet() });
  const sheetWrapEl = h('div', { className: 'mtui-sheet-wrap', hidden: true, role: 'dialog', 'aria-modal': 'true' },
    sheetScrimEl,
    h('div', { className: 'mtui-sheet' },
      h('div', { className: 'mtui-sheet-grab' }),
      h('div', { className: 'mtui-sheet-head' }, sheetTitleEl, sheetCloseBtn),
      sheetBodyEl,
    ),
  );

  const toastEl = h('div', { className: 'mtui-toast', hidden: true, role: 'status' });
  let toastTimer = 0;
  function showToast(msg, ms = 2400) {
    if (!msg) return;
    clearTimeout(toastTimer);
    toastEl.textContent = String(msg);
    toastEl.hidden = false;
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, ms);
  }

  const rootEl = h('div', { id: 'mtui-root' },
    headerEl,
    tabsEl,
    connBannerEl,
    bodyEl,
    sheetWrapEl,
    toastEl,
  );
  doc.body.append(rootEl);

  // -- Draft & textarea auto-grow + slash popup -----------------------------------------------------------------------

  function saveDraft(leadId, val) {
    if (!leadId) return;
    try {
      if (val) sessionStorage.setItem(DRAFT_PREFIX + leadId, val);
      else sessionStorage.removeItem(DRAFT_PREFIX + leadId);
    } catch {}
  }

  function loadDraft(leadId) {
    if (!leadId) return '';
    try { return sessionStorage.getItem(DRAFT_PREFIX + leadId) || ''; } catch { return ''; }
  }

  function autosizeTextarea() {
    textareaEl.style.height = 'auto';
    const next = Math.min(132, Math.max(24, textareaEl.scrollHeight));
    textareaEl.style.height = `${next}px`;
  }

  function updateSlashPopup() {
    const val = textareaEl.value;
    if (!val.startsWith('/') || val.includes('\n')) {
      slashPopEl.hidden = true;
      slashPopEl.replaceChildren();
      return;
    }
    const token = val.split(/\s+/)[0].toLowerCase();
    if (val.includes(' ')) {
      slashPopEl.hidden = true;
      slashPopEl.replaceChildren();
      return;
    }
    const matches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(token)).slice(0, 10);
    if (!matches.length) {
      slashPopEl.hidden = true;
      slashPopEl.replaceChildren();
      return;
    }
    slashPopEl.replaceChildren(...matches.map((c) => h('button', {
      type: 'button',
      className: 'mtui-slash-item',
      onClick: () => {
        slashPopEl.hidden = true;
        if (c.instant) {
          textareaEl.value = c.cmd;
          autosizeTextarea();
          submitComposer();
        } else {
          textareaEl.value = c.insert || `${c.cmd} `;
          autosizeTextarea();
          textareaEl.focus();
        }
      },
    },
      h('span', { className: 'mtui-slash-cmd', text: c.cmd }),
      h('span', { className: 'mtui-slash-desc', text: c.desc }),
    )));
    slashPopEl.hidden = false;
  }

  textareaEl.addEventListener('input', () => {
    autosizeTextarea();
    saveDraft(ui.leadId, textareaEl.value);
    updateSlashPopup();
    updateComposerChrome();
  });

  textareaEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitComposer();
    } else if (e.key === 'Escape') {
      slashPopEl.hidden = true;
    }
  });

  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.sheet) closeSheet();
  });

  // -- Hub API helper -------------------------------------------------------------------------------------------------

  async function hubJson(apiPath, { method = 'GET', body, timeoutMs = 25_000 } = {}) {
    const init = {
      method,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    const res = await apiFetch(apiPath, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = res.status === 401
        ? 'This browser is not signed in. On the computer running TEHarness, run: teharness app'
        : (data?.message || data?.error || `Request failed (${res.status})`);
      throw Object.assign(new Error(msg), { status: res.status });
    }
    return data;
  }

  function activeLead() {
    const leads = ui.state?.leads || [];
    if (ui.leadId) {
      const found = leads.find((l) => l.id === ui.leadId);
      if (found) return found;
    }
    if (ui.state?.activeLeadId) {
      const found = leads.find((l) => l.id === ui.state.activeLeadId);
      if (found) return found;
    }
    return leads[0] || null;
  }

  // -- Sheet helpers --------------------------------------------------------------------------------------------------

  let sheetHideTimer = 0;
  function openSheet(title, contentNodes) {
    clearTimeout(sheetHideTimer);
    ui.sheet = title;
    sheetTitleEl.textContent = title;
    sheetBodyEl.replaceChildren(...contentNodes);
    sheetWrapEl.hidden = false;
    requestAnimationFrame(() => sheetWrapEl.classList.add('open'));
  }

  function closeSheet() {
    if (!ui.sheet) return;
    ui.sheet = null;
    sheetWrapEl.classList.remove('open');
    sheetHideTimer = setTimeout(() => {
      if (!ui.sheet) {
        sheetWrapEl.hidden = true;
        sheetBodyEl.replaceChildren();
      }
    }, 220);
  }

  // -- Navigation & Lead Actions --------------------------------------------------------------------------------------

  function openChat(leadId, { selectOnHub = true } = {}) {
    if (!leadId) return;
    saveDraft(ui.leadId, textareaEl.value);
    ui.leadId = leadId;
    ui.screen = 'chat';
    ui.stickToBottom = true;
    ui.lastChatRenderKey = '';
    textareaEl.value = loadDraft(leadId);
    autosizeTextarea();
    slashPopEl.hidden = true;
    renderAll();
    if (selectOnHub) {
      hubJson(`/api/leads/${encodeURIComponent(leadId)}/select`, { method: 'POST', body: {} }).catch(() => {});
    }
    const lead = activeLead();
    if (lead?.queue?.count) refreshQueue(leadId);
  }

  function openTab(tabId) {
    saveDraft(ui.leadId, textareaEl.value);
    ui.tab = tabId;
    ui.screen = 'tabs';
    if (tabId === 'instances') refreshInstances();
    if (tabId === 'changes' && ui.changesLeadId) refreshChangelog(ui.changesLeadId);
    renderAll();
  }

  async function refreshQueue(leadId) {
    try {
      const res = await hubJson(`/api/leads/${encodeURIComponent(leadId)}/queue`);
      ui.queueCache.set(leadId, Array.isArray(res?.items) ? res.items : []);
      updateComposerChrome();
    } catch {}
  }

  async function refreshChangelog(leadId, force = false) {
    const cur = ui.changelogCache.get(leadId);
    if (!force && cur && (cur.loading || Date.now() - cur.at < 8000)) return;
    ui.changelogCache.set(leadId, { at: Date.now(), loading: true, data: cur?.data || null, error: '' });
    if (ui.screen === 'tabs' && ui.tab === 'changes') renderBody();
    try {
      const data = await hubJson(`/api/leads/${encodeURIComponent(leadId)}/changelog?limit=60`);
      ui.changelogCache.set(leadId, { at: Date.now(), loading: false, data, error: '' });
    } catch (err) {
      ui.changelogCache.set(leadId, { at: Date.now(), loading: false, data: cur?.data || null, error: err.message });
    }
    if (ui.screen === 'tabs' && ui.tab === 'changes') renderBody();
  }

  async function refreshInstances(force = false) {
    if (!force && (ui.instancesCache.loading || Date.now() - ui.instancesCache.at < 15_000)) return;
    ui.instancesCache = { ...ui.instancesCache, loading: true, error: '' };
    if (ui.screen === 'tabs' && ui.tab === 'instances') renderBody();
    try {
      const data = await hubJson('/api/instances/pool?quick=1&slim=1', { timeoutMs: 30_000 });
      ui.instancesCache = { at: Date.now(), loading: false, data, error: '' };
    } catch (err) {
      ui.instancesCache = { at: Date.now(), loading: false, data: ui.instancesCache.data, error: err.message };
    }
    if (ui.screen === 'tabs' && ui.tab === 'instances') renderBody();
  }

  async function loadOlderMessages(lead) {
    if (!lead) return;
    const prev = ui.olderMessages.get(lead.id);
    if (prev?.loading) return;
    const curMsgs = lead.messages || [];
    const total = leadTotalMessages(lead);
    const already = prev?.messages?.length || 0;
    const before = Math.max(0, total - curMsgs.length - already);
    if (before <= 0) return;
    ui.olderMessages.set(lead.id, { messages: prev?.messages || [], start: before, total, loading: true });
    renderChatMessages(lead, { force: true });
    try {
      const res = await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/messages?before=${before}&limit=60`);
      const fetched = Array.isArray(res?.messages) ? res.messages : [];
      ui.olderMessages.set(lead.id, {
        messages: [...fetched, ...(prev?.messages || [])],
        start: Number(res?.start ?? 0),
        total: Number(res?.total ?? total),
        loading: false,
      });
    } catch (err) {
      ui.olderMessages.set(lead.id, { messages: prev?.messages || [], start: before, total, loading: false });
      showToast(err.message);
    }
    renderChatMessages(lead, { force: true });
  }

  async function resolveNeed(item, decision) {
    try {
      if (item.kind === 'approval') {
        const w = item.workerId ? `/workers/${encodeURIComponent(item.workerId)}` : '';
        await hubJson(`/api/leads/${encodeURIComponent(item.leadId)}${w}/approvals/${encodeURIComponent(item.id)}`, {
          method: 'POST',
          body: { decision },
        });
        showToast(decision === 'approve' ? 'Approved' : 'Denied');
      } else if (item.kind === 'ask') {
        const answer = decision === 'approve' ? (item.options?.[0] || 'Approve') : (item.options?.[1] || 'Deny');
        await hubJson(`/api/leads/${encodeURIComponent(item.leadId)}/asks/${encodeURIComponent(item.id)}/resolve`, {
          method: 'POST',
          body: { answer },
        });
        showToast(`Resolved: ${answer}`);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function stopActiveLead() {
    const lead = activeLead();
    if (!lead) return;
    try {
      await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/interrupt`, {
        method: 'POST',
        body: { reason: 'Stopped from TEHarness Mobile TUI' },
      });
      showToast('Stopping turn…');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function toggleMode() {
    const lead = activeLead();
    if (!lead) return;
    const next = String(lead.mode || 'ACT').toUpperCase() === 'ASK' ? 'ACT' : 'ASK';
    try {
      await hubJson(`/api/leads/${encodeURIComponent(lead.id)}`, { method: 'PATCH', body: { mode: next } });
      showToast(`Mode → ${next === 'ASK' ? 'Ask' : 'Work'}`);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function cycleEffort() {
    const lead = activeLead();
    if (!lead) return;
    const cur = String(lead.effort || 'high').toLowerCase();
    const idx = EFFORT_ORDER.indexOf(cur);
    const next = EFFORT_ORDER[(idx + 1) % EFFORT_ORDER.length];
    try {
      await hubJson(`/api/leads/${encodeURIComponent(lead.id)}`, { method: 'PATCH', body: { effort: next } });
      showToast(`Effort → ${effortLabel(next)}`);
    } catch (err) {
      showToast(err.message);
    }
  }

  function openFleetSheet() {
    const lead = activeLead();
    if (!lead) return;
    const cur = String(lead.fleetMode || lead.parallelism || ui.state?.fleetMode || 'native').toLowerCase();
    openSheet(`Fleet · ${lead.name}`, [
      ...FLEET_OPTIONS.map((opt) => h('button', {
        type: 'button',
        className: `mtui-sheet-option${cur === opt.id ? ' active' : ''}`,
        onClick: async () => {
          closeSheet();
          try {
            await hubJson(`/api/leads/${encodeURIComponent(lead.id)}`, { method: 'PATCH', body: { fleetMode: opt.id } });
            showToast(`Fleet → ${opt.label}`);
          } catch (err) { showToast(err.message); }
        },
      },
        h('span', { text: opt.label }),
        h('span', { className: 'mtui-kv-label', text: cur === opt.id ? '✓ Active' : opt.desc }),
      )),
    ]);
  }

  async function openModelSheet() {
    const lead = activeLead();
    if (!lead) return;
    openSheet(`Model · ${lead.name}`, [h('div', { className: 'mtui-empty', text: 'Loading models…' })]);
    try {
      const data = await hubJson('/api/models');
      ui.modelsCache = data;
      const groups = projectModelGroups(ui.state, data);
      const isTeOrch = lead.te?.kind === 'orch';
      const nodes = [];

      for (const grp of groups) {
        nodes.push(h('div', { className: 'mtui-sheet-section', text: grp.name }));
        for (const item of grp.items) {
          if (item.kind === 'route-instances') {
            nodes.push(h('button', {
              type: 'button',
              className: 'mtui-sheet-option',
              onClick: () => { closeSheet(); openTab('instances'); },
            },
              h('span', null, h('span', { className: 'mtui-dot local' }), ` ${item.label}`),
              h('span', { className: 'mtui-kv-label', text: item.short }),
            ));
            continue;
          }
          const active = item.kind === 'orch'
            ? isTeOrch
            : item.kind === 'teci'
              ? (!isTeOrch && lead.provider === 'teci')
              : (!isTeOrch && lead.provider === item.provider && (lead.model === item.model || lead.modelLabel === item.label));
          nodes.push(h('button', {
            type: 'button',
            className: `mtui-sheet-option${active ? ' active' : ''}`,
            onClick: async () => {
              closeSheet();
              try {
                const body = item.kind === 'orch'
                  ? { provider: 'te', model: 'orch', customProviderId: null }
                  : item.kind === 'teci'
                    ? { provider: 'te', model: 'teci-preview', customProviderId: null }
                    : { provider: item.provider, model: item.model, customProviderId: null, te: null };
                await hubJson(`/api/leads/${encodeURIComponent(lead.id)}`, { method: 'PATCH', body });
                showToast(`Model → ${item.label}`);
              } catch (err) { showToast(err.message); }
            },
          },
            h('span', null, h('span', { className: `mtui-dot ${item.kind === 'orch' ? 'online' : item.kind === 'teci' ? 'teci' : providerClass(item.provider)}` }), ` ${item.label}`),
            h('span', { className: 'mtui-kv-label', text: active ? '✓ Active' : item.short }),
          ));
        }
      }
      if (ui.sheet) sheetBodyEl.replaceChildren(...nodes);
    } catch (err) {
      if (ui.sheet) sheetBodyEl.replaceChildren(h('div', { className: 'mtui-empty', text: err.message }));
    }
  }

  function openNewLeadSheet(initialName = '') {
    const workspaces = ui.state?.workspaces || [];
    const defaultWsId = ui.state?.defaultWorkspaceId || workspaces[0]?.id || '';
    const nameInput = h('input', { type: 'text', placeholder: 'e.g. Mobile TUI Polish', value: initialName });
    const wsSelect = h('select');
    for (const ws of workspaces) {
      wsSelect.append(h('option', { value: ws.id, text: ws.name || ws.id, selected: ws.id === defaultWsId }));
    }
    const provSelect = h('select');
    for (const [val, lbl] of [
      ['te', 'TE Orch (Auto)'],
      ['claude', 'Claude'],
      ['agy', 'Antigravity (Gemini)'],
      ['codex', 'Codex (OpenAI)'],
      ['grok', 'Grok'],
      ['teci', 'TECI'],
    ]) {
      provSelect.append(h('option', { value: val, text: lbl }));
    }
    const promptInput = h('textarea', { rows: 3, placeholder: 'Optional first message…' });
    const createBtn = h('button', {
      type: 'button',
      className: 'mtui-btn primary',
      text: '+ Create Lead',
      onClick: async () => {
        createBtn.disabled = true;
        try {
          const payload = {
            name: nameInput.value.trim() || 'New Lead',
            ...(wsSelect.value ? { workspaceId: wsSelect.value } : {}),
            provider: provSelect.value,
            ...(provSelect.value === 'te' ? { model: 'orch' } : {}),
          };
          const created = await hubJson('/api/leads', { method: 'POST', body: payload });
          const newId = created?.lead?.id || created?.id;
          closeSheet();
          showToast(`Created ${payload.name}`);
          if (newId) {
            openChat(newId);
            const firstText = promptInput.value.trim();
            if (firstText) {
              textareaEl.value = firstText;
              await submitComposer();
            }
          }
        } catch (err) {
          showToast(err.message);
          createBtn.disabled = false;
        }
      },
    });
    openSheet('New Lead', [
      h('div', { className: 'mtui-field' }, h('label', { text: 'Lead Name' }), nameInput),
      ...(workspaces.length ? [h('div', { className: 'mtui-field' }, h('label', { text: 'Workspace' }), wsSelect)] : []),
      h('div', { className: 'mtui-field' }, h('label', { text: 'Provider' }), provSelect),
      h('div', { className: 'mtui-field' }, h('label', { text: 'Initial Prompt (optional)' }), promptInput),
      createBtn,
    ]);
    setTimeout(() => nameInput.focus(), 60);
  }

  function openWorkerSheet(worker, lead) {
    if (!worker) return;
    const logs = Array.isArray(worker.logs) ? worker.logs : [];
    const output = typeof worker.output === 'string' ? worker.output : (worker.output?.text || worker.receipt?.summary || '');
    const isRunning = worker.status === 'running' || worker.status === 'working';
    const nodes = [
      h('div', { className: 'mtui-kv-row' },
        h('span', { className: 'mtui-kv-label', text: 'Status' }),
        h('span', { className: 'mtui-kv-val', text: `${worker.status || 'unknown'}${worker.model ? ` · ${worker.model}` : ''}` }),
      ),
      ...(worker.objective ? [
        h('div', { className: 'mtui-sheet-section', text: 'Objective' }),
        h('div', { className: 'mtui-card' }, h('div', { className: 'mtui-card-body', text: worker.objective })),
      ] : []),
      ...(Array.isArray(worker.checks) && worker.checks.length ? [
        h('div', { className: 'mtui-sheet-section', text: 'Checks' }),
        h('div', { className: 'mtui-card' }, h('div', { className: 'mtui-card-body' },
          ...worker.checks.map((ck) => {
            const label = typeof ck === 'string' ? ck : (ck.name || ck.label || 'check');
            const pass = typeof ck === 'object' ? ck.pass !== false : true;
            return h('div', { className: 'mtui-trace-row' },
              h('span', { className: pass ? 'ok' : 'err', text: pass ? '✓' : '✕' }),
              h('span', { text: label }),
            );
          }),
        )),
      ] : []),
      ...(logs.length ? [
        h('div', { className: 'mtui-sheet-section', text: 'Quiet Log' }),
        h('pre', { className: 'mtui-quiet-log', text: logs.slice(-80).join('\n') }),
      ] : []),
      ...(output ? [
        h('div', { className: 'mtui-sheet-section', text: 'Output' }),
        renderMarkdown(output, showToast),
      ] : []),
      ...(isRunning && lead ? [h('button', {
        type: 'button',
        className: 'mtui-btn deny',
        text: '■ Stop Worker',
        onClick: async () => {
          closeSheet();
          try {
            await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/workers/${encodeURIComponent(worker.id)}/stop`, {
              method: 'POST',
              body: { reason: 'Stopped from TEHarness Mobile TUI' },
            });
            showToast(`Stopping ${worker.name || 'worker'}…`);
          } catch (err) { showToast(err.message); }
        },
      })] : []),
    ];
    openSheet(`Worker · ${worker.name || worker.id}`, nodes);
  }

  async function openMenuSheet() {
    const lead = ui.screen === 'chat' ? activeLead() : null;
    const nodes = [];

    if (lead) {
      nodes.push(h('div', { className: 'mtui-sheet-section', text: `Lead · ${lead.name}` }));
      nodes.push(
        h('button', { type: 'button', className: 'mtui-sheet-option', onClick: () => openModelSheet() },
          h('span', { text: 'Model & Provider' }),
          h('span', { className: 'mtui-kv-label', text: modelShort(lead) }),
        ),
        h('button', { type: 'button', className: 'mtui-sheet-option', onClick: () => openFleetSheet() },
          h('span', { text: 'Fleet Mode' }),
          h('span', { className: 'mtui-kv-label', text: fleetLabel(lead, ui.state) }),
        ),
        h('button', { type: 'button', className: 'mtui-sheet-option', onClick: () => { closeSheet(); ui.changesLeadId = lead.id; openTab('changes'); } },
          h('span', { text: 'Lead Changes & Diffs' }),
          h('span', { className: 'mtui-kv-label', text: `${lead.diffs?.length || 0} diffs` }),
        ),
        h('button', { type: 'button', className: 'mtui-sheet-option', onClick: () => { closeSheet(); openTab('workers'); } },
          h('span', { text: 'Lead Workers' }),
          h('span', { className: 'mtui-kv-label', text: `${lead.workers?.length || 0}` }),
        ),
        h('button', {
          type: 'button',
          className: 'mtui-sheet-option',
          onClick: async () => {
            closeSheet();
            try {
              const r = await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/compact`, { method: 'POST', body: { mode: lead.mode, effort: lead.effort } });
              showToast(r?.message || 'Conversation compacted');
            } catch (err) { showToast(err.message); }
          },
        }, h('span', { text: 'Compact Context (/compact)' }), h('span', { className: 'mtui-kv-label', text: '→' })),
        h('button', {
          type: 'button',
          className: 'mtui-sheet-option',
          onClick: async () => {
            closeSheet();
            try {
              const r = await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/fork`, { method: 'POST', body: {} });
              const fid = r?.lead?.id || r?.id;
              showToast('Forked lead');
              if (fid) openChat(fid);
            } catch (err) { showToast(err.message); }
          },
        }, h('span', { text: 'Fork Lead (/fork)' }), h('span', { className: 'mtui-kv-label', text: '→' })),
      );
    }

    nodes.push(h('div', { className: 'mtui-sheet-section', text: 'Terminal Views' }));
    for (const t of TABS) {
      nodes.push(h('button', {
        type: 'button',
        className: `mtui-sheet-option${ui.screen === 'tabs' && ui.tab === t.id ? ' active' : ''}`,
        onClick: () => { closeSheet(); openTab(t.id); },
      }, h('span', { text: t.label }), h('span', { className: 'mtui-kv-label', text: ui.screen === 'tabs' && ui.tab === t.id ? '✓' : '→' })));
    }

    if (mode === 'online' && typeof getPairedComputers === 'function') {
      const devices = getPairedComputers() || [];
      if (devices.length) {
        nodes.push(h('div', { className: 'mtui-sheet-section', text: 'Connected Computers (Stay in TUI)' }));
        for (const d of devices) {
          const isCur = d.id === computerId;
          nodes.push(h('a', {
            className: `mtui-sheet-option${isCur ? ' active' : ''}`,
            href: d.tuiUrl || `/app/${encodeURIComponent(d.id)}/terminal/`,
          },
            h('span', null, h('span', { className: `mtui-dot ${d.ready ? 'online' : ''}` }), ` ${d.name}`),
            h('span', { className: 'mtui-kv-label', text: isCur ? 'Current' : (d.ready ? 'Online' : d.state || 'Offline') }),
          ));
        }
      }
      nodes.push(h('a', { className: 'mtui-sheet-option', href: computersUrl },
        h('span', { text: 'All Connected Computers' }),
        h('span', { className: 'mtui-kv-label', text: '/app/?list=1' }),
      ));
    }

    nodes.push(h('div', { className: 'mtui-sheet-section', text: 'Surface & Theme' }));
    nodes.push(
      h('button', {
        type: 'button',
        className: 'mtui-sheet-option',
        onClick: () => {
          const order = ['dark', 'tokyo-night', 'light'];
          const next = order[(order.indexOf(activeTheme) + 1) % order.length];
          applyTheme(next);
          hubJson('/api/settings', { method: 'POST', body: { uiTheme: next } }).catch(() => {});
          showToast(`Theme → ${next}`);
          closeSheet();
        },
      }, h('span', { text: 'Terminal Theme' }), h('span', { className: 'mtui-kv-label', text: activeTheme })),
      h('button', {
        type: 'button',
        className: 'mtui-sheet-option',
        onClick: () => {
          closeSheet();
          setMobileTuiPreference('pty');
          onSwitchToPty?.();
        },
      }, h('span', { text: 'Raw PTY Terminal (Canvas)' }), h('span', { className: 'mtui-kv-label', text: '>_ PTY' })),
      h('button', {
        type: 'button',
        className: 'mtui-sheet-option',
        onClick: () => {
          closeSheet();
          if (onSwitchToGui) onSwitchToGui();
          else location.assign(guiUrl);
        },
      }, h('span', { text: 'Switch to 1.0.50 GUI' }), h('span', { className: 'mtui-kv-label', text: 'GUI →' })),
    );

    openSheet('TEHarness Terminal', nodes);
  }

  // -- Composer Submit & Slash Dispatch -------------------------------------------------------------------------------

  async function handleSlashCommand(raw, lead) {
    const trimmed = raw.trim();
    const spaceIdx = trimmed.indexOf(' ');
    const cmd = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const arg = spaceIdx < 0 ? '' : trimmed.slice(spaceIdx + 1).trim();

    if (cmd === '/model') { openModelSheet(); return true; }
    if (cmd === '/new') { openNewLeadSheet(arg); return true; }
    if (cmd === '/stop') { await stopActiveLead(); return true; }
    if (cmd === '/pty') { setMobileTuiPreference('pty'); onSwitchToPty?.(); return true; }
    if (cmd === '/gui') { if (onSwitchToGui) onSwitchToGui(); else location.assign(guiUrl); return true; }
    if (cmd === '/leads') { openTab('leads'); return true; }
    if (cmd === '/workers') { openTab('workers'); return true; }
    if (cmd === '/changes' || cmd === '/changelogs' || cmd === '/diffs') { if (lead) ui.changesLeadId = lead.id; openTab('changes'); return true; }
    if (cmd === '/offload') { openTab('offload'); return true; }
    if (cmd === '/instances') { openTab('instances'); return true; }
    if (cmd === '/system') { openTab('system'); return true; }

    if (cmd === '/theme') {
      const next = arg === 'light' || arg === 'tokyo-night' || arg === 'dark' ? arg : (activeTheme === 'dark' ? 'tokyo-night' : activeTheme === 'tokyo-night' ? 'light' : 'dark');
      applyTheme(next);
      hubJson('/api/settings', { method: 'POST', body: { uiTheme: next } }).catch(() => {});
      showToast(`Theme → ${next}`);
      return true;
    }

    if (cmd === '/tx') {
      const preset = arg.toLowerCase();
      if (!['off', 'saver', 'auto', 'frontier'].includes(preset)) { openTab('offload'); return true; }
      await hubJson('/api/tx', { method: 'POST', body: { preset, manualOverrideEnabled: false } });
      showToast(`t(x) → ${preset}`);
      return true;
    }

    if (cmd === '/connect' && arg) {
      const digits = arg.replace(/\s+/g, '');
      await hubJson('/api/connect/browser', { method: 'POST', body: { digits } });
      showToast('Browser digits submitted');
      return true;
    }

    if (!lead) return false;

    if (cmd === '/effort') {
      const next = arg.toLowerCase();
      if (!EFFORT_ORDER.includes(next)) { await cycleEffort(); return true; }
      await hubJson(`/api/leads/${encodeURIComponent(lead.id)}`, { method: 'PATCH', body: { effort: next } });
      showToast(`Effort → ${effortLabel(next)}`);
      return true;
    }

    if (cmd === '/fleet') {
      if (!arg) { openFleetSheet(); return true; }
      await hubJson(`/api/leads/${encodeURIComponent(lead.id)}`, { method: 'PATCH', body: { fleetMode: arg } });
      showToast(`Fleet → ${arg}`);
      return true;
    }

    if (cmd === '/mode') {
      const next = arg.toLowerCase() === 'ask' ? 'ASK' : arg.toLowerCase() === 'work' || arg.toLowerCase() === 'act' ? 'ACT' : null;
      if (!next) { await toggleMode(); return true; }
      await hubJson(`/api/leads/${encodeURIComponent(lead.id)}`, { method: 'PATCH', body: { mode: next } });
      showToast(`Mode → ${next === 'ASK' ? 'Ask' : 'Work'}`);
      return true;
    }

    if (cmd === '/compact') {
      const r = await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/compact`, { method: 'POST', body: { focus: arg, mode: lead.mode, effort: lead.effort } });
      showToast(r?.message || 'Compacted');
      return true;
    }

    if (cmd === '/fork') {
      const r = await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/fork`, { method: 'POST', body: {} });
      const fid = r?.lead?.id || r?.id;
      showToast('Lead forked');
      if (fid) openChat(fid);
      return true;
    }

    if (cmd === '/clear') {
      await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/clear`, { method: 'POST', body: {} });
      ui.olderMessages.delete(lead.id);
      showToast('Chat cleared');
      return true;
    }

    if (OWN_LEAD_SLASH[cmd]) {
      const r = await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/${OWN_LEAD_SLASH[cmd]}`, {
        method: 'POST',
        body: { command: trimmed, mode: lead.mode, effort: lead.effort, busyAction: 'steer' },
      });
      showToast(r?.message || `${cmd} applied`);
      return true;
    }

    return false;
  }

  async function submitComposer() {
    const text = textareaEl.value.trim();
    if (!text || ui.sending) return;
    const lead = activeLead();
    if (!lead) { showToast('Select or create a lead first'); return; }

    ui.sending = true;
    slashPopEl.hidden = true;
    const prevText = textareaEl.value;
    textareaEl.value = '';
    autosizeTextarea();
    saveDraft(lead.id, '');
    updateComposerChrome();

    try {
      if (text.startsWith('/')) {
        const handled = await handleSlashCommand(text, lead);
        if (handled) {
          ui.sending = false;
          updateComposerChrome();
          return;
        }
      }

      // Steer mode ALWAYS steers immediately (never queues!) per teharnes-chat-ui:D5
      const optId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const optList = ui.optimisticMsgs.get(lead.id) || [];
      optList.push({ id: optId, text, at: Date.now() });
      ui.optimisticMsgs.set(lead.id, optList);
      ui.stickToBottom = true;
      renderChatMessages(lead, { force: true });

      const requestId = globalThis.crypto?.randomUUID?.() || optId;
      const busy = leadIsWorking(lead);
      const res = await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/message`, {
        method: 'POST',
        timeoutMs: 40_000,
        body: {
          requestId,
          text,
          mode: lead.mode || 'ACT',
          effort: lead.effort || 'high',
          speed: lead.speed,
          busyAction: 'steer',
        },
      });
      if (busy) showToast('Steered immediately');
      if (res?.message && text.startsWith('/')) showToast(oneLine(res.message, 80));
      // Prune optimistic placeholder once hub message appears (or after short grace)
      setTimeout(() => {
        const cur = ui.optimisticMsgs.get(lead.id);
        if (cur) {
          const next = cur.filter((x) => x.id !== optId);
          if (next.length) ui.optimisticMsgs.set(lead.id, next);
          else ui.optimisticMsgs.delete(lead.id);
        }
      }, 600);
    } catch (err) {
      // Restore draft on failure
      textareaEl.value = prevText;
      autosizeTextarea();
      saveDraft(lead.id, prevText);
      ui.optimisticMsgs.delete(lead.id);
      renderChatMessages(lead, { force: true });
      showToast(err.message || 'Send failed', 3400);
    } finally {
      ui.sending = false;
      updateComposerChrome();
    }
  }

  // -- Renderers ------------------------------------------------------------------------------------------------------

  function renderHeader() {
    const needs = collectNeeds(ui.state);
    const liveDotCls = ui.connStatus === 'connected' ? 'online' : ui.connStatus === 'error' ? 'error' : 'needs';

    if (ui.screen === 'chat') {
      const lead = activeLead();
      const working = leadIsWorking(lead);
      const leadNeeds = needs.filter((n) => n.leadId === lead?.id).length;
      const otherNeeds = needs.length - leadNeeds;
      const backBtn = h('button', {
        type: 'button',
        className: 'mtui-icon-btn',
        'aria-label': 'Back to Leads',
        onClick: () => openTab('leads'),
      },
        h('span', { text: '‹' }),
        otherNeeds > 0 ? h('span', { className: 'mtui-back-badge', text: String(otherNeeds) }) : null,
      );

      const pillText = leadNeeds > 0 ? `ASK ${leadNeeds}` : working ? 'LIVE' : (lead?.stoppedByRestart ? 'STOPPED' : '');
      const pillCls = leadNeeds > 0 ? 'needs' : working ? 'working' : (lead?.stoppedByRestart ? 'stopped' : '');
      const subParts = [providerShort(lead), modelShort(lead), lead?.branch ? `◇ ${lead.branch}` : ''].filter(Boolean);

      const titleBtn = h('button', {
        type: 'button',
        className: 'mtui-brand',
        onClick: () => openModelSheet(),
      },
        h('span', { className: `mtui-dot ${working ? 'working' : providerClass(lead?.provider)}` }),
        h('div', { className: 'mtui-head-titles' },
          h('div', { className: 'mtui-head-row' },
            h('span', { className: 'mtui-head-title', text: lead?.name || 'Lead' }),
            pillText ? h('span', { className: `mtui-live-pill ${pillCls}`, text: pillText }) : null,
          ),
          h('div', { className: 'mtui-head-sub', text: subParts.join(' · ') }),
        ),
      );

      const menuBtn = h('button', {
        type: 'button',
        className: 'mtui-icon-btn',
        text: '⋯',
        'aria-label': 'Menu',
        onClick: () => openMenuSheet(),
      });

      headerEl.replaceChildren(backBtn, titleBtn, menuBtn);
      tabsEl.hidden = true;
      return;
    }

    // Top-level tabbed views (Leads Ledger, Workers, Changes, Offload, Instances, System)
    const hubName = computerName || ui.state?.hubName || 'TEHarness';
    const leadCount = (ui.state?.leads || []).length;
    const workingCount = (ui.state?.leads || []).filter(leadIsWorking).length;
    const subLine = ui.connStatus === 'connected'
      ? `${leadCount} lead${leadCount === 1 ? '' : 's'}${workingCount ? ` · ${workingCount} live` : ''}`
      : (ui.connNote || 'Connecting…');

    const brandBtn = h('button', {
      type: 'button',
      className: 'mtui-brand',
      onClick: () => openMenuSheet(),
    },
      h('span', { className: 'mtui-te-mark', text: 'TE' }),
      h('div', { className: 'mtui-head-titles' },
        h('div', { className: 'mtui-head-row' },
          h('span', { className: 'mtui-head-title', text: hubName }),
          h('span', { className: `mtui-dot ${liveDotCls}` }),
        ),
        h('div', { className: 'mtui-head-sub', text: subLine }),
      ),
    );

    const newBtn = h('button', {
      type: 'button',
      className: 'mtui-icon-btn primary',
      text: '+ New',
      onClick: () => openNewLeadSheet(),
    });
    const menuBtn = h('button', {
      type: 'button',
      className: 'mtui-icon-btn',
      text: '⋯',
      'aria-label': 'Menu',
      onClick: () => openMenuSheet(),
    });

    headerEl.replaceChildren(brandBtn, newBtn, menuBtn);

    // Terminal Tab Strip
    tabsEl.hidden = false;
    const workersTotal = (ui.state?.leads || []).reduce((acc, l) => acc + (l.workers || []).filter((w) => w.status === 'running').length, 0);
    tabsEl.replaceChildren(...TABS.map((t) => {
      let badge = null;
      if (t.id === 'leads' && needs.length > 0) badge = h('span', { className: 'mtui-tab-count warn', text: String(needs.length) });
      else if (t.id === 'workers' && workersTotal > 0) badge = h('span', { className: 'mtui-tab-count', text: String(workersTotal) });
      return h('button', {
        type: 'button',
        className: `mtui-tab${ui.tab === t.id ? ' active' : ''}`,
        onClick: () => openTab(t.id),
      }, t.label, badge);
    }));
  }

  function renderConnBanner() {
    if (ui.connStatus === 'connected') {
      connBannerEl.hidden = true;
      connBannerEl.replaceChildren();
      return;
    }
    connBannerEl.hidden = false;
    connBannerEl.replaceChildren(
      h('span', { text: ui.connNote || (ui.connStatus === 'connecting' ? 'Connecting to TEHarness…' : 'Reconnecting…') }),
      h('button', {
        type: 'button',
        className: 'mtui-btn',
        text: 'Retry',
        onClick: () => reconnectNow(),
      }),
    );
  }

  function renderNeedsCard(items, { compactLead = false } = {}) {
    if (!items.length) return null;
    return h('section', { className: 'mtui-needs-box', 'aria-label': 'Needs attention' },
      h('div', { className: 'mtui-needs-head' },
        h('span', { text: `▲ NEEDS YOU (${items.length})` }),
        h('span', { text: 'Action required' }),
      ),
      ...items.map((item) => h('div', { className: 'mtui-need-item' },
        h('div', { className: 'mtui-need-meta' },
          h('span', { text: item.kind === 'approval' ? 'APPROVAL' : 'WORKER ASK' }),
          !compactLead ? h('span', { text: `· ${item.leadName}` }) : null,
          item.worker ? h('span', { text: `· ${item.worker}` }) : null,
        ),
        h('div', { className: 'mtui-need-text', text: item.text }),
        h('div', { className: 'mtui-need-actions' },
          h('button', { type: 'button', className: 'mtui-btn approve', text: '✓ Approve', onClick: () => resolveNeed(item, 'approve') }),
          h('button', { type: 'button', className: 'mtui-btn deny', text: '✕ Deny', onClick: () => resolveNeed(item, 'deny') }),
          !compactLead ? h('button', { type: 'button', className: 'mtui-btn', text: 'Open', onClick: () => openChat(item.leadId) }) : null,
        ),
      )),
    );
  }

  function renderLeadsLedger() {
    const st = ui.state;
    const wrap = h('div');

    // Search + Continue active lead bar
    const searchInput = h('input', {
      type: 'search',
      className: 'mtui-search-input',
      placeholder: 'Filter leads, branches, models…',
      value: ui.search,
      'aria-label': 'Filter leads',
      onInput: (e) => {
        ui.search = e.target.value;
        renderLeadsListOnly();
      },
    });
    const listHost = h('div');

    wrap.append(
      h('div', { className: 'mtui-ledger-toolbar' }, searchInput),
      listHost,
    );

    function renderLeadsListOnly() {
      const nodes = [];
      if (!st) {
        listHost.replaceChildren(h('div', { className: 'mtui-empty', text: 'Connecting to TEHarness hub…' }));
        return;
      }

      const allNeeds = collectNeeds(st);
      if (allNeeds.length) nodes.push(renderNeedsCard(allNeeds));

      const q = ui.search.trim().toLowerCase();
      const wsMap = new Map((st.workspaces || []).map((w) => [w.id, w]));
      const leads = (st.leads || []).filter((l) => {
        if (!q) return true;
        const hay = `${l.name || ''} ${l.provider || ''} ${l.model || ''} ${l.modelLabel || ''} ${l.branch || ''} ${l.workspace || ''}`.toLowerCase();
        return hay.includes(q);
      });

      if (!leads.length) {
        nodes.push(h('div', { className: 'mtui-empty', text: q ? 'No matching leads.' : 'No active leads yet. Tap + New to start one.' }));
        listHost.replaceChildren(...nodes);
        return;
      }

      // Group by workspace preserving workspace order
      const groups = new Map();
      for (const lead of leads) {
        const wsId = lead.workspaceId || '_default';
        const wsObj = wsMap.get(wsId);
        const wsName = wsObj?.name || (lead.workspace ? lead.workspace.split('/').filter(Boolean).pop() : 'Workspace') || 'Workspace';
        if (!groups.has(wsId)) groups.set(wsId, { id: wsId, name: wsName, wsObj, leads: [] });
        groups.get(wsId).leads.push(lead);
      }

      const nowMs = Date.now();
      for (const grp of groups.values()) {
        const collapsed = ui.collapsedWs.has(grp.id) && !q;
        const wsEl = h('section', { className: 'mtui-ws-group' });
        wsEl.append(h('button', {
          type: 'button',
          className: 'mtui-ws-head',
          onClick: () => {
            if (ui.collapsedWs.has(grp.id)) ui.collapsedWs.delete(grp.id);
            else ui.collapsedWs.add(grp.id);
            renderLeadsListOnly();
          },
        },
          h('span', { text: `${collapsed ? '▸' : '▾'} ${grp.name}` }),
          h('span', { text: `${grp.leads.length}` }),
        ));

        if (!collapsed) {
          for (const lead of grp.leads) {
            const working = leadIsWorking(lead);
            const since = working ? leadWorkingSince(lead) : null;
            const leadNeedsCount = allNeeds.filter((n) => n.leadId === lead.id).length;
            const pCls = providerClass(lead.provider);
            const glyph = sandboxGlyph(lead, grp.wsObj);
            const unread = Number(lead.unread) || 0;
            const isSelected = lead.id === (ui.leadId || st.activeLeadId);
            const statusText = leadNeedsCount > 0 ? `▲ ask (${leadNeedsCount})`
              : working ? '● working'
              : lead.stoppedByRestart ? '■ stopped'
              : '✓ ready';
            const statusCls = leadNeedsCount > 0 ? 'needs' : working ? 'working' : lead.stoppedByRestart ? 'stopped' : '';
            const clockText = working && since ? fmtElapsed(since, nowMs) : fmtRelative(leadLatestActivityAt(lead), nowMs);
            const workers = (lead.workers || []).filter((w) => w.status === 'running' || w.status === 'working');

            wsEl.append(h('button', {
              type: 'button',
              className: `mtui-lead-row${isSelected ? ' selected' : ''}`,
              onClick: () => openChat(lead.id),
            },
              h('span', { className: `mtui-rolebar ${pCls}` }),
              h('div', { className: 'mtui-lead-main' },
                h('div', { className: 'mtui-lead-top' },
                  glyph ? h('span', { text: glyph }) : null,
                  h('span', { className: 'mtui-lead-name', text: lead.name || lead.id }),
                  unread > 0 ? h('span', { className: 'mtui-unread-badge', text: String(unread) }) : null,
                ),
                h('div', {
                  className: 'mtui-lead-meta',
                  text: [providerShort(lead), modelShort(lead), lead.branch ? `◇ ${lead.branch}` : ''].filter(Boolean).join(' · '),
                }),
                h('div', { className: 'mtui-lead-preview', text: leadPreviewText(lead) }),
              ),
              h('div', { className: 'mtui-lead-right' },
                h('span', {
                  className: `mtui-lead-clock${working ? ' live' : ''}`,
                  text: clockText,
                  dataset: working && since ? { tickSince: String(since) } : {},
                }),
                h('span', { className: `mtui-lead-status ${statusCls}`, text: statusText }),
              ),
            ));

            // Nested live worker sub-rows (1.0.50 phone-ledger tree hierarchy!)
            for (let wi = 0; wi < workers.length; wi++) {
              const w = workers[wi];
              const isLast = wi === workers.length - 1;
              wsEl.append(h('button', {
                type: 'button',
                className: 'mtui-worker-subrow',
                onClick: () => openWorkerSheet(w, lead),
              },
                h('span', { className: 'mtui-worker-tree', text: isLast ? '└' : '├' }),
                h('span', { className: 'mtui-dot working' }),
                h('span', { className: 'mtui-worker-name', text: w.name || w.objective || 'Worker' }),
                h('span', { text: w.status || 'run' }),
              ));
            }
          }
        }
        nodes.push(wsEl);
      }

      listHost.replaceChildren(...nodes);
    }

    renderLeadsListOnly();
    return wrap;
  }

  function renderMessageNode(msg, lead) {
    if (!msg) return null;
    if (msg.role === 'user') {
      return h('div', { className: 'mtui-msg-user' },
        h('div', { text: `› ${msg.text || ''}` }),
        h('div', { className: 'mtui-msg-user-meta' },
          h('span', { text: fmtClock(msg.at) }),
        ),
      );
    }
    if (msg.role === 'system' || msg.kind === 'note' || msg.kind === 'system') {
      return h('div', { className: 'mtui-msg-note', text: oneLine(msg.text || msg.message || '', 300) });
    }

    const pCls = providerClass(msg.provider || lead?.provider);
    const who = msg.modelLabel || msg.model || msg.providerLabel || providerShort(lead);
    const parts = [];

    // Collapsible Thinking block
    if (typeof msg.thinking === 'string' && msg.thinking.trim()) {
      parts.push(h('details', { className: 'mtui-trace' },
        h('summary', null,
          h('span', { text: `◌ Thinking${msg.streaming ? '…' : ''}` }),
          h('span', { text: `${Math.ceil(msg.thinking.length / 4)} tok` }),
        ),
        h('div', { className: 'mtui-thinking-body', text: msg.thinking }),
      ));
    }

    // Collapsible Activity / Tool Trace block (1.0.50 m4 style!)
    const tools = Array.isArray(msg.toolEvents) ? msg.toolEvents : [];
    if (tools.length) {
      const runningCount = tools.filter((t) => t.status === 'running' || t.status === 'pending').length;
      const traceSummary = runningCount > 0
        ? `● Running activity · ${tools.length} step${tools.length === 1 ? '' : 's'}`
        : `● Gathered activity · ${tools.length} step${tools.length === 1 ? '' : 's'}`;
      parts.push(h('details', { className: 'mtui-trace', open: Boolean(msg.streaming && runningCount > 0) },
        h('summary', null,
          h('span', { text: traceSummary }),
          h('span', { text: msg.elapsedSec ? `${Number(msg.elapsedSec).toFixed(1)}s` : '' }),
        ),
        h('div', { className: 'mtui-trace-list' }, ...tools.slice(-30).map((ev) => {
          const st = ev.status || 'done';
          const icon = st === 'running' || st === 'pending' ? '●' : st === 'error' || st === 'failed' ? '✕' : '✓';
          const cls = st === 'running' || st === 'pending' ? 'run' : st === 'error' || st === 'failed' ? 'err' : 'ok';
          const label = oneLine(ev.label || ev.name || ev.tool || ev.summary || 'tool', 120);
          return h('div', { className: 'mtui-trace-row' },
            h('span', { className: cls, text: icon }),
            h('span', { text: label }),
          );
        })),
      ));
    }

    // Assistant Markdown Body
    if (typeof msg.text === 'string' && msg.text.trim()) {
      parts.push(renderMarkdown(msg.text, showToast));
    } else if (msg.streaming) {
      parts.push(h('div', { className: 'mtui-kv-label', text: msg.statusLine || 'Working…' }));
    }

    // Footer
    const footLeft = msg.streaming
      ? `● ${oneLine(msg.statusLine || 'Streaming…', 44)}`
      : msg.turnStatus
        ? oneLine(msg.turnStatus, 44)
        : `✓ Done${msg.elapsedSec ? ` · ${Number(msg.elapsedSec).toFixed(1)}s` : ''}`;
    const footRight = fmtClock(msg.finishedAt || msg.at);

    return h('article', { className: `mtui-msg-assistant ${pCls}` },
      h('div', { className: 'mtui-msg-head' },
        h('span', { className: 'mtui-msg-who' },
          h('span', { className: `mtui-dot ${pCls}` }),
          who,
        ),
        h('span', { className: 'mtui-msg-time', text: fmtClock(msg.at) }),
      ),
      ...parts,
      h('div', { className: 'mtui-msg-foot' },
        h('span', { text: footLeft }),
        h('span', { text: footRight }),
      ),
    );
  }

  function renderChatMessages(lead, { force = false } = {}) {
    if (!lead) {
      chatNeedsSlot.replaceChildren();
      chatMessagesEl.replaceChildren(h('div', { className: 'mtui-empty', text: 'Lead not found.' }));
      return;
    }

    // Pending approvals / asks for THIS lead
    const leadNeeds = collectNeeds(ui.state).filter((n) => n.leadId === lead.id);
    const needsCard = renderNeedsCard(leadNeeds, { compactLead: true });
    if (needsCard) chatNeedsSlot.replaceChildren(needsCard);
    else chatNeedsSlot.replaceChildren();

    const older = ui.olderMessages.get(lead.id);
    const liveMsgs = Array.isArray(lead.messages) ? lead.messages : [];
    const optMsgs = ui.optimisticMsgs.get(lead.id) || [];
    const last = liveMsgs[liveMsgs.length - 1];
    const renderKey = `${lead.id}|${older?.messages?.length || 0}|${older?.loading ? 1 : 0}|${liveMsgs.length}|${last?.id || ''}|${last?.text?.length || 0}|${last?.thinking?.length || 0}|${last?.toolEvents?.length || 0}|${last?.streaming ? 1 : 0}|${last?.statusLine || ''}|${optMsgs.length}`;
    if (!force && renderKey === ui.lastChatRenderKey) return;
    ui.lastChatRenderKey = renderKey;

    const prevTop = chatMessagesEl.scrollTop;
    const nodes = [];
    const total = leadTotalMessages(lead);
    const shownCount = (older?.messages?.length || 0) + liveMsgs.length;
    if (total > shownCount) {
      nodes.push(h('button', {
        type: 'button',
        className: 'mtui-btn mtui-load-more',
        disabled: Boolean(older?.loading),
        text: older?.loading ? 'Loading earlier…' : `Load earlier (${total - shownCount} more)`,
        onClick: () => loadOlderMessages(lead),
      }));
    }

    const seenIds = new Set();
    const combined = [...(older?.messages || []), ...liveMsgs];
    for (const m of combined) {
      if (!m) continue;
      if (m.id) {
        if (seenIds.has(m.id)) continue;
        seenIds.add(m.id);
      }
      const el = renderMessageNode(m, lead);
      if (el) nodes.push(el);
    }

    for (const om of optMsgs) {
      // Skip optimistic if hub already echoed an identical recent user message
      const echoed = liveMsgs.slice(-4).some((m) => m?.role === 'user' && String(m.text || '').trim() === om.text);
      if (!echoed) {
        nodes.push(h('div', { className: 'mtui-msg-user' },
          h('div', { text: `› ${om.text}` }),
          h('div', { className: 'mtui-msg-user-meta' }, h('span', { text: 'sending…' })),
        ));
      }
    }

    if (!nodes.length) {
      nodes.push(h('div', { className: 'mtui-empty', text: `Ready. Type a prompt or / for commands in "${lead.name}".` }));
    }

    chatMessagesEl.replaceChildren(...nodes);
    if (ui.stickToBottom) {
      chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
      jumpLatestBtn.hidden = true;
    } else {
      chatMessagesEl.scrollTop = prevTop;
    }
  }

  function updateComposerChrome() {
    const lead = activeLead();
    const working = leadIsWorking(lead);
    const isAsk = String(lead?.mode || 'ACT').toUpperCase() === 'ASK';

    modePillBtn.textContent = isAsk ? 'Ask' : '✦Work';
    modePillBtn.className = `mtui-pill${isAsk ? '' : ' lit'}`;
    effortPillBtn.textContent = effortLabel(lead?.effort);
    fleetPillBtn.textContent = `Fleet:${fleetLabel(lead, ui.state)}`;
    modelPillBtn.textContent = modelShort(lead);
    textareaEl.placeholder = lead ? `Message "${lead.name}" or /command…` : 'Message or /command…';

    stopBtn.hidden = !working;
    const hasText = Boolean(textareaEl.value.trim());
    sendBtn.disabled = ui.sending || !hasText;
    sendBtn.className = `mtui-send-btn${working && hasText ? ' steer' : ''}`;
    sendBtn.textContent = working && hasText ? '⚡' : '↑';
    sendBtn.setAttribute('aria-label', working ? 'Steer immediately' : 'Send');

    // Live working strip
    if (working && lead) {
      const since = leadWorkingSince(lead);
      const live = Array.isArray(lead.messages) ? [...lead.messages].reverse().find((m) => m?.role === 'assistant' && m.streaming) : null;
      const step = oneLine(live?.statusLine || lead.statusLine || 'Working…', 64);
      workingStripEl.hidden = false;
      workingStripEl.replaceChildren(
        h('span', { className: 'mtui-dot working' }),
        h('span', { className: 'mtui-working-text', text: step }),
        h('span', {
          className: 'mtui-lead-clock live',
          text: since ? fmtElapsed(since) : '',
          dataset: since ? { tickSince: String(since) } : {},
        }),
      );
    } else {
      workingStripEl.hidden = true;
      workingStripEl.replaceChildren();
    }

    // Queue strip
    const qCount = Number(lead?.queue?.count) || 0;
    if (qCount > 0 && lead) {
      queueStripEl.hidden = false;
      queueStripEl.replaceChildren(
        h('span', { text: `${qCount} queued message${qCount === 1 ? '' : 's'}` }),
        h('button', {
          type: 'button',
          className: 'mtui-btn',
          text: 'Clear queue',
          onClick: async () => {
            try {
              await hubJson(`/api/leads/${encodeURIComponent(lead.id)}/queue/clear`, { method: 'POST', body: {} });
              showToast('Queue cleared');
            } catch (err) { showToast(err.message); }
          },
        }),
      );
    } else {
      queueStripEl.hidden = true;
      queueStripEl.replaceChildren();
    }
  }

  function renderWorkersView() {
    const leads = ui.state?.leads || [];
    const lead = activeLead();
    const workers = lead?.workers || [];
    const nodes = [];

    nodes.push(h('section', { className: 'mtui-card' },
      h('div', { className: 'mtui-card-head' },
        h('span', { text: `Workers · ${lead?.name || 'Active Lead'}` }),
        h('span', { text: `${workers.length}` }),
      ),
      workers.length
        ? h('div', null, ...workers.map((w) => h('button', {
            type: 'button',
            className: 'mtui-list-btn',
            onClick: () => openWorkerSheet(w, lead),
          },
            h('div', { className: 'mtui-lead-main' },
              h('div', { className: 'mtui-lead-name', text: w.name || w.id }),
              h('div', { className: 'mtui-lead-meta', text: oneLine(w.objective || w.model || '', 80) }),
            ),
            h('span', { className: `mtui-live-pill ${w.status === 'running' ? 'working' : w.status === 'failed' ? 'stopped' : ''}`, text: w.status || 'done' }),
          )))
        : h('div', { className: 'mtui-empty', text: 'No workers spawned on this lead yet.' }),
    ));

    nodes.push(h('section', { className: 'mtui-card' },
      h('div', { className: 'mtui-card-head' },
        h('span', { text: 'All Leads — Fleet Summary' }),
        h('span', { text: `${leads.length}` }),
      ),
      ...leads.map((l) => {
        const wRun = (l.workers || []).filter((w) => w.status === 'running').length;
        const wTot = (l.workers || []).length;
        return h('button', {
          type: 'button',
          className: 'mtui-list-btn',
          onClick: () => { ui.leadId = l.id; renderBody(); },
        },
          h('div', { className: 'mtui-lead-main' },
            h('div', { className: 'mtui-lead-top' },
              h('span', { className: `mtui-dot ${providerClass(l.provider)}` }),
              h('span', { className: 'mtui-lead-name', text: l.name }),
            ),
            h('div', { className: 'mtui-lead-meta', text: `${providerShort(l)} · ◇ ${l.branch || 'main'}` }),
          ),
          h('span', { className: 'mtui-kv-label', text: `${wRun} run / ${wTot}w` }),
        );
      }),
    ));

    return h('div', { className: 'mtui-view-pad' }, ...nodes);
  }

  function renderChangesView() {
    const leads = ui.state?.leads || [];
    if (!ui.changesLeadId) {
      // Level 1: Always list all leads first (teharness-tui-views:D8)
      return h('div', { className: 'mtui-view-pad' },
        h('section', { className: 'mtui-card' },
          h('div', { className: 'mtui-card-head' },
            h('span', { text: `Changes — All Leads (${leads.length})` }),
            h('span', { text: 'Tap lead' }),
          ),
          leads.length
            ? h('div', null, ...leads.map((l) => {
                const headline = projectChangelogHeadline(l);
                const logCount = Number(l.changelogSummary?.count) || 0;
                const diffCount = Array.isArray(l.diffs) ? l.diffs.length : 0;
                return h('button', {
                  type: 'button',
                  className: 'mtui-list-btn',
                  onClick: () => {
                    ui.changesLeadId = l.id;
                    ui.changesSubTab = 'changelogs';
                    refreshChangelog(l.id, true);
                    renderBody();
                  },
                },
                  h('div', { className: 'mtui-lead-main' },
                    h('div', { className: 'mtui-lead-top' },
                      h('span', { className: `mtui-dot ${providerClass(l.provider)}` }),
                      h('span', { className: 'mtui-lead-name', text: l.name }),
                    ),
                    h('div', { className: 'mtui-lead-meta', text: headline ? oneLine(headline, 76) : `◇ ${l.branch || 'main'}` }),
                  ),
                  h('span', { className: 'mtui-kv-label', text: `${logCount} log · ${diffCount}d` }),
                );
              }))
            : h('div', { className: 'mtui-empty', text: 'No leads available.' }),
        ),
      );
    }

    // Level 2: Lead Changes — [Changelogs | Diffs]
    const lead = leads.find((l) => l.id === ui.changesLeadId);
    const cache = ui.changelogCache.get(ui.changesLeadId);
    const entries = cache?.data?.entries || [];
    const diffs = cache?.data?.diffs || lead?.diffs || [];

    const topBar = h('div', { className: 'mtui-kv-row' },
      h('button', {
        type: 'button',
        className: 'mtui-btn',
        text: '‹ All Leads',
        onClick: () => { ui.changesLeadId = ''; renderBody(); },
      }),
      h('button', {
        type: 'button',
        className: 'mtui-btn',
        text: 'Refresh',
        onClick: () => refreshChangelog(ui.changesLeadId, true),
      }),
    );

    const subTabs = h('div', { className: 'mtui-subtabs' },
      h('button', {
        type: 'button',
        className: `mtui-subtab${ui.changesSubTab === 'changelogs' ? ' active' : ''}`,
        text: `Changelogs (${entries.length})`,
        onClick: () => { ui.changesSubTab = 'changelogs'; renderBody(); },
      }),
      h('button', {
        type: 'button',
        className: `mtui-subtab${ui.changesSubTab === 'diffs' ? ' active' : ''}`,
        text: `Diffs (${diffs.length})`,
        onClick: () => { ui.changesSubTab = 'diffs'; renderBody(); },
      }),
    );

    const content = [];
    if (cache?.loading && !cache?.data) {
      content.push(h('div', { className: 'mtui-empty', text: 'Loading changelog…' }));
    } else if (cache?.error) {
      content.push(h('div', { className: 'mtui-empty', text: cache.error }));
    } else if (ui.changesSubTab === 'changelogs') {
      if (!entries.length) {
        content.push(h('div', { className: 'mtui-empty', text: 'No changelog entries recorded yet.' }));
      } else {
        for (const e of entries.slice(0, 40)) {
          const highlights = Array.isArray(e.highlights) ? e.highlights.filter(Boolean) : [];
          content.push(h('section', { className: 'mtui-card' },
            h('div', { className: 'mtui-card-head' },
              h('span', { text: oneLine(e.title || e.headline || 'Update', 56) }),
              h('span', { text: fmtClock(e.at) }),
            ),
            h('div', { className: 'mtui-card-body' },
              e.summary ? h('div', { text: e.summary }) : null,
              highlights.length ? h('div', { className: 'mtui-trace-list' }, ...highlights.slice(0, 8).map((hl) =>
                h('div', { className: 'mtui-trace-row' }, h('span', { className: 'ok', text: '▸' }), h('span', { text: String(hl) })),
              )) : null,
              e.toolSummary ? h('div', { className: 'mtui-lead-meta', text: oneLine(e.toolSummary, 100) }) : null,
              Array.isArray(e.files) && e.files.length
                ? h('div', { className: 'mtui-lead-meta', text: e.files.slice(0, 6).join(', ') })
                : null,
            ),
          ));
        }
      }
    } else {
      if (!diffs.length) {
        content.push(h('div', { className: 'mtui-empty', text: 'No uncommitted diffs on this lead.' }));
      } else {
        for (const d of diffs.slice(0, 30)) {
          const patch = projectDiffPatch(d);
          content.push(h('section', { className: 'mtui-card' },
            h('div', { className: 'mtui-card-head' },
              h('span', { text: d.file || d.path || 'file' }),
              h('span', { text: `+${d.added ?? d.additions ?? 0} -${d.removed ?? d.deletions ?? 0}` }),
            ),
            patch ? renderCodeBlock('diff', patch, showToast) : h('div', { className: 'mtui-card-body', text: 'Binary or summary-only diff.' }),
          ));
        }
      }
    }

    return h('div', { className: 'mtui-view-pad' },
      topBar,
      h('div', { className: 'mtui-lead-name', text: lead?.name || ui.changesLeadId }),
      subTabs,
      ...content,
    );
  }

  function renderOffloadView() {
    const pol = ui.state?.offloadPolicy || {};
    const curPreset = projectTxPreset(ui.state);
    const localGpu = Boolean(pol.localGpuOffload);
    const metrics = pol.metrics || {};

    const presets = [
      { id: 'off', title: 'Off', desc: 'Bypass t(x) completely (0 ms)' },
      { id: 'saver', title: 'Saver', desc: 'Max frontier quota savings' },
      { id: 'auto', title: 'Auto', desc: 'Adaptive checkable offload' },
      { id: 'frontier', title: 'Frontier', desc: 'Stay on frontier CLI' },
    ];

    return h('div', { className: 'mtui-view-pad' },
      h('section', { className: 'mtui-card' },
        h('div', { className: 'mtui-card-head' },
          h('span', { text: 't(x) Activation Preset' }),
          h('span', { text: curPreset.toUpperCase() }),
        ),
        h('div', { className: 'mtui-card-body' },
          h('div', { className: 'mtui-preset-grid' }, ...presets.map((p) => h('button', {
            type: 'button',
            className: `mtui-preset-btn${curPreset === p.id ? ' active' : ''}`,
            onClick: async () => {
              try {
                await hubJson('/api/tx', { method: 'POST', body: { preset: p.id, manualOverrideEnabled: false } });
                showToast(`t(x) → ${p.title}`);
              } catch (err) { showToast(err.message); }
            },
          },
            h('strong', { text: `${curPreset === p.id ? '● ' : ''}${p.title}` }),
            h('span', { className: 'mtui-preset-desc', text: p.desc }),
          ))),
        ),
      ),
      h('section', { className: 'mtui-card' },
        h('div', { className: 'mtui-card-head' }, h('span', { text: 'Local GPU Offload' }), h('span', { text: localGpu ? 'ON' : 'OFF' })),
        h('div', { className: 'mtui-card-body' },
          h('button', {
            type: 'button',
            className: `mtui-btn${localGpu ? ' primary' : ''}`,
            text: localGpu ? 'Turn Local GPU Offload OFF' : 'Turn Local GPU Offload ON',
            onClick: async () => {
              try {
                await hubJson('/api/offload', { method: 'POST', body: { enabled: !localGpu } });
                showToast(`Local GPU Offload → ${!localGpu ? 'ON' : 'OFF'}`);
              } catch (err) { showToast(err.message); }
            },
          }),
        ),
      ),
      h('section', { className: 'mtui-card' },
        h('div', { className: 'mtui-card-head' }, h('span', { text: 'Live Offload Metrics' })),
        h('div', { className: 'mtui-card-body' },
          h('div', { className: 'mtui-kv-row' }, h('span', { className: 'mtui-kv-label', text: 'Offload %' }), h('span', { className: 'mtui-kv-val', text: `${metrics.offloadPct ?? 0}%` })),
          h('div', { className: 'mtui-kv-row' }, h('span', { className: 'mtui-kv-label', text: 'Quota Saved' }), h('span', { className: 'mtui-kv-val', text: `${metrics.todayQuotaSavedPct ?? metrics.quotaSavedPct ?? 0}%` })),
          h('div', { className: 'mtui-kv-row' }, h('span', { className: 'mtui-kv-label', text: 'CLI Tokens' }), h('span', { className: 'mtui-kv-val', text: fmtTokens((ui.state?.savings?.cliTokensIn || 0) + (ui.state?.savings?.cliTokensOut || 0)) })),
        ),
      ),
    );
  }

  function renderInstancesView() {
    const cache = ui.instancesCache;
    const pool = cache.data;
    const nodes = [
      h('div', { className: 'mtui-kv-row' },
        h('span', { className: 'mtui-kv-label', text: 'GPU & Compute Pool' }),
        h('button', { type: 'button', className: 'mtui-btn', text: cache.loading ? 'Refreshing…' : 'Refresh', onClick: () => refreshInstances(true) }),
      ),
    ];

    if (cache.error) {
      nodes.push(h('div', { className: 'mtui-empty', text: cache.error }));
    } else if (!pool) {
      nodes.push(h('div', { className: 'mtui-empty', text: 'Loading instances pool…' }));
    } else {
      const items = projectPoolInstances(pool);
      if (!items.length) {
        nodes.push(h('section', { className: 'mtui-card' },
          h('div', { className: 'mtui-card-head' }, h('span', { text: 'Active Instances (0)' })),
          h('div', { className: 'mtui-empty', text: 'No active GPU instances right now.' }),
        ));
      } else {
        nodes.push(h('section', { className: 'mtui-card' },
          h('div', { className: 'mtui-card-head' }, h('span', { text: `Instances (${items.length})` })),
          ...items.map((inst) => h('div', { className: 'mtui-list-btn' },
            h('div', { className: 'mtui-lead-main' },
              h('div', { className: 'mtui-lead-name', text: inst.name }),
              h('div', {
                className: 'mtui-lead-meta',
                text: [inst.gpu, inst.model, inst.provider, inst.slotsTotal ? `${inst.slotsUsed}/${inst.slotsTotal} slots` : ''].filter(Boolean).join(' · '),
              }),
            ),
            h('span', { className: `mtui-live-pill ${inst.ready ? 'working' : ''}`, text: inst.status }),
          )),
        ));
      }
    }
    return h('div', { className: 'mtui-view-pad' }, ...nodes);
  }

  function renderSystemView() {
    const st = ui.state || {};
    const computers = st.computers || [];
    return h('div', { className: 'mtui-view-pad' },
      h('section', { className: 'mtui-card' },
        h('div', { className: 'mtui-card-head' }, h('span', { text: 'TEHarness Hub' }), h('span', { text: st.version || '' })),
        h('div', { className: 'mtui-card-body' },
          h('div', { className: 'mtui-kv-row' }, h('span', { className: 'mtui-kv-label', text: 'Host' }), h('span', { className: 'mtui-kv-val', text: computerName || st.hubName || 'Local' })),
          h('div', { className: 'mtui-kv-row' }, h('span', { className: 'mtui-kv-label', text: 'Connection' }), h('span', { className: 'mtui-kv-val', text: `${mode === 'online' ? 'E2E Sealed' : 'Local'} · ${ui.connStatus}` })),
          h('div', { className: 'mtui-kv-row' }, h('span', { className: 'mtui-kv-label', text: 'Active Leads' }), h('span', { className: 'mtui-kv-val', text: String((st.leads || []).length) })),
          h('div', { className: 'mtui-kv-row' }, h('span', { className: 'mtui-kv-label', text: 'Default Fleet' }), h('span', { className: 'mtui-kv-val', text: String(st.fleetMode || 'native') })),
        ),
      ),
      h('section', { className: 'mtui-card' },
        h('div', { className: 'mtui-card-head' }, h('span', { text: 'Terminal Theme' })),
        h('div', { className: 'mtui-card-body' },
          h('div', { className: 'mtui-subtabs' }, ...[
            ['dark', 'Obsidian'],
            ['tokyo-night', 'Tokyo'],
            ['light', 'Light'],
          ].map(([id, lbl]) => h('button', {
            type: 'button',
            className: `mtui-subtab${activeTheme === id ? ' active' : ''}`,
            text: lbl,
            onClick: () => {
              applyTheme(id);
              hubJson('/api/settings', { method: 'POST', body: { uiTheme: id } }).catch(() => {});
              renderBody();
            },
          }))),
        ),
      ),
      h('section', { className: 'mtui-card' },
        h('div', { className: 'mtui-card-head' }, h('span', { text: 'Switch Surface' })),
        h('div', { className: 'mtui-card-body' },
          h('button', {
            type: 'button',
            className: 'mtui-btn',
            text: '>_ Open Raw PTY Terminal',
            onClick: () => { setMobileTuiPreference('pty'); onSwitchToPty?.(); },
          }),
          h('button', {
            type: 'button',
            className: 'mtui-btn',
            text: 'Open 1.0.50 GUI',
            onClick: () => { if (onSwitchToGui) onSwitchToGui(); else location.assign(guiUrl); },
          }),
          mode === 'online' ? h('a', { className: 'mtui-btn', href: computersUrl, text: 'Switch Computer' }) : null,
        ),
      ),
      computers.length ? h('section', { className: 'mtui-card' },
        h('div', { className: 'mtui-card-head' }, h('span', { text: `Computers (${computers.length})` })),
        ...computers.map((c) => h('div', { className: 'mtui-list-btn' },
          h('div', { className: 'mtui-lead-main' },
            h('div', { className: 'mtui-lead-name', text: c.name || c.id }),
            h('div', { className: 'mtui-lead-meta', text: c.folder || c.id || '' }),
          ),
          h('span', { className: `mtui-live-pill ${c.connected || c.status === 'connected' || c.status === 'online' ? 'working' : ''}`, text: c.status || (c.connected ? 'online' : 'offline') }),
        )),
      ) : null,
    );
  }

  function renderBody() {
    if (ui.screen === 'chat') {
      bodyEl.classList.add('chat-mode');
      if (chatShellEl.parentNode !== bodyEl) {
        bodyEl.replaceChildren(chatShellEl);
      }
      const lead = activeLead();
      renderChatMessages(lead);
      updateComposerChrome();
      return;
    }

    bodyEl.classList.remove('chat-mode');
    if (chatShellEl.parentNode === bodyEl) chatShellEl.remove();
    let content;
    if (ui.tab === 'workers') content = renderWorkersView();
    else if (ui.tab === 'changes') content = renderChangesView();
    else if (ui.tab === 'offload') content = renderOffloadView();
    else if (ui.tab === 'instances') content = renderInstancesView();
    else if (ui.tab === 'system') content = renderSystemView();
    else content = renderLeadsLedger();
    bodyEl.replaceChildren(content);
  }

  function renderAll() {
    renderHeader();
    renderConnBanner();
    renderBody();
  }

  // Coalesced render on SSE state updates (never destroys focused input!)
  let rafId = 0;
  function scheduleRender() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      renderHeader();
      renderConnBanner();
      if (ui.screen === 'chat') {
        const lead = activeLead();
        renderChatMessages(lead);
        updateComposerChrome();
      } else if (doc.activeElement?.tagName !== 'INPUT') {
        renderBody();
      }
    });
  }

  // 1-second live elapsed timer tick (updates ONLY clock text nodes, 0 layout thrash)
  const clockTimer = setInterval(() => {
    const now = Date.now();
    for (const el of rootEl.querySelectorAll('[data-tick-since]')) {
      const since = Number(el.dataset.tickSince);
      if (since > 0) el.textContent = fmtElapsed(since, now);
    }
  }, 1000);

  // -- Live State + SSE Connection ------------------------------------------------------------------------------------

  let closeStream = null;
  let reconnectTimer = 0;
  let disposed = false;

  function applyIncomingState(next) {
    if (!next || typeof next !== 'object') return;
    const prevInst = ui.state?.snapshotVersion?.instance;
    const nextInst = next.snapshotVersion?.instance;
    const sameInstance = !prevInst || !nextInst || prevInst === nextInst;
    if (sameInstance && ui.stateSeq !== null && Number.isSafeInteger(next.stateSeq) && next.stateSeq < ui.stateSeq) {
      return;
    }
    ui.state = next;
    ui.stateSeq = next.stateSeq ?? null;
    const hubTheme = next.uiTheme || next.settings?.uiTheme;
    if (!savedTheme && hubTheme) applyTheme(hubTheme);
    if (ui.screen === 'chat' && !ui.leadId && next.activeLeadId) {
      ui.leadId = next.activeLeadId;
    }
    scheduleRender();
  }

  function startStream() {
    if (disposed) return;
    closeStream?.();
    closeStream = null;
    clearTimeout(reconnectTimer);

    ui.connStatus = ui.state ? 'reconnecting' : 'connecting';
    ui.connNote = ui.state ? 'Reconnecting to hub…' : 'Connecting to hub…';
    renderHeader();
    renderConnBanner();

    // Fast initial snapshot fetch alongside SSE stream
    hubJson('/api/state', { timeoutMs: 15_000 }).then((snap) => {
      if (disposed) return;
      ui.connStatus = 'connected';
      ui.connNote = '';
      applyIncomingState(snap);
    }).catch((err) => {
      if (disposed) return;
      if (err?.status === 401) {
        ui.connStatus = 'error';
        ui.connNote = err.message;
        renderHeader();
        renderConnBanner();
      }
    });

    closeStream = openEvents('/api/events?patch=1', {
      onOpen: () => {
        if (disposed) return;
        ui.connStatus = 'connected';
        ui.connNote = '';
        renderHeader();
        renderConnBanner();
      },
      onEvent: (eventType, rawData) => {
        if (disposed) return;
        try {
          if (eventType === 'state') {
            const next = JSON.parse(rawData);
            ui.connStatus = 'connected';
            ui.connNote = '';
            applyIncomingState(next);
          } else if (eventType === 'patch') {
            const p = JSON.parse(rawData);
            if (!ui.state || p.base !== ui.stateSeq) {
              // Missed patch frame -> clean resync
              startStream();
              return;
            }
            const next = applyStateDiff(ui.state, p.d);
            next.serverTime = p.serverTime;
            next.stateSeq = p.seq;
            if (p.snapshotVersion) next.snapshotVersion = p.snapshotVersion;
            applyIncomingState(next);
          } else if (eventType === 'instances') {
            ui.instancesCache.at = 0;
            if (ui.screen === 'tabs' && ui.tab === 'instances') refreshInstances(true);
          }
        } catch {}
      },
      onError: () => {
        if (disposed) return;
        ui.connStatus = 'reconnecting';
        ui.connNote = 'Connection interrupted. Reconnecting…';
        renderHeader();
        renderConnBanner();
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => startStream(), 2000);
      },
    });
  }

  function reconnectNow() {
    startStream();
  }

  doc.addEventListener('visibilitychange', () => {
    if (!doc.hidden && ui.connStatus !== 'connected') startStream();
  });

  renderAll();
  startStream();

  // Test & diagnostic hook
  globalThis.teharnessMobileTui = {
    version: '1.0.0',
    getState: () => ({ screen: ui.screen, tab: ui.tab, leadId: ui.leadId, connStatus: ui.connStatus, theme: activeTheme, leads: ui.state?.leads?.length || 0 }),
    openChat,
    openTab,
    openMenuSheet,
    openModelSheet,
    closeSheet,
  };

  return {
    reconnect: reconnectNow,
    destroy() {
      disposed = true;
      clearInterval(clockTimer);
      clearTimeout(reconnectTimer);
      clearTimeout(toastTimer);
      clearTimeout(sheetHideTimer);
      if (rafId) cancelAnimationFrame(rafId);
      closeStream?.();
      globalThis.visualViewport?.removeEventListener('resize', syncViewport);
      globalThis.visualViewport?.removeEventListener('scroll', syncViewport);
      removeEventListener('resize', syncViewport);
      removeEventListener('orientationchange', syncViewport);
      rootEl.remove();
      html.removeAttribute('data-mobile-tui');
      html.style.removeProperty('--mtui-h');
      html.style.removeProperty('--mtui-top');
    },
  };
}

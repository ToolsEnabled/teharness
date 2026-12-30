/* TEHarness site v7: panoramic Terminal-Hero collective field + auto-updating build screenshots. Zero external dependencies. */
import { mountCollectiveField, MIND_HUES } from '../web/collective-field.js';

const html = document.documentElement;
const $ = (id) => document.getElementById(id);
const BEAT = 4800; // ms; locks the Terminal-Hero wave field, core tile pulse, and phase beat together
const fields = [];

// Electric Terminal-Hero hues for the panoramic hero wave field (Claude coral, Antigravity cobalt, Codex emerald, Grok violet)
const HERO_HUES = {
  claude: [255, 140, 66],
  antigravity: [94, 168, 255],
  codex: [62, 230, 154],
  grok: [176, 124, 255],
};

/* ---------- Auto-updating build screenshots (theme-synced + cache-busted from shots-manifest.json) ---------- */
const SHOTS_BASE = './assets/shots';
let shotCacheTag = '';
let activePreviewTab = 'tui';

function shotUrl(file) {
  const base = `${SHOTS_BASE}/${file}`;
  return shotCacheTag ? `${base}?v=${encodeURIComponent(shotCacheTag)}` : base;
}

const preloadedShotUrls = new Set();
function preloadShot(url) {
  if (!url || preloadedShotUrls.has(url)) return;
  preloadedShotUrls.add(url);
  const img = new Image();
  img.decoding = 'sync';
  img.src = url;
  img.decode?.().catch(() => {});
}

function syncShotImages(theme) {
  const isLight = theme === 'light';
  const tuiImg = $('shot-tui');
  const heroImg = $('shot-hero');
  const tuiNext = shotUrl(isLight ? 'tui-light.png' : 'tui-dark.png');
  const heroNext = shotUrl('tui-hero.png');
  if (tuiImg) {
    if (tuiImg.getAttribute('src') !== tuiNext) tuiImg.setAttribute('src', tuiNext);
    tuiImg.decode?.().catch(() => {});
  }
  if (heroImg) {
    if (heroImg.getAttribute('src') !== heroNext) heroImg.setAttribute('src', heroNext);
    heroImg.decode?.().catch(() => {});
  }
  preloadShot(tuiNext);
  preloadShot(heroNext);
  const scheduleIdle = window.requestIdleCallback || ((fn) => setTimeout(fn, 350));
  scheduleIdle(() => {
    preloadShot(shotUrl(isLight ? 'tui-dark.png' : 'tui-light.png'));
  });
  const tuiTag = $('shot-tui-theme');
  if (tuiTag) tuiTag.textContent = isLight ? 'Porcelain Light' : 'Obsidian Dark';
  const tuiPane = $('preview-tui');
  if (tuiPane) tuiPane.classList.toggle('shot-term', !isLight);
}

async function loadShotsManifest() {
  try {
    const res = await fetch(`${SHOTS_BASE}/shots-manifest.json`, { cache: 'no-store' });
    if (!res.ok) return;
    const manifest = await res.json();
    const tag = String(manifest.uiBuildId || manifest.capturedAt || '').trim();
    if (tag) shotCacheTag = tag;
    syncShotImages(html.getAttribute('data-theme') || 'dark');
    const meta = $('preview-build-meta');
    if (meta) {
      const ver = manifest.version ? `v${manifest.version}` : 'current';
      const shortId = manifest.uiBuildId ? String(manifest.uiBuildId).slice(0, 8) : '';
      meta.textContent = shortId ? `${ver} · build ${shortId} · auto-captured` : `${ver} · auto-captured`;
    }
  } catch {
    // Graceful fallback: static default shot URLs + default caption stay intact
  }
}

/* ---------- Theme ---------- */
const THEME_KEY = 'teharness-site-preview-theme';
function applyTheme(next) {
  const mode = next === 'light' ? 'light' : 'dark';
  html.setAttribute('data-theme', mode);
  const icon = $('theme-icon'), label = $('theme-label');
  if (icon) icon.textContent = mode === 'dark' ? '☀' : '☾';
  if (label) label.textContent = mode === 'dark' ? 'Light' : 'Dark';
  try { localStorage.setItem(THEME_KEY, mode); } catch { /* storage may be unavailable */ }
  syncShotImages(mode);
  for (const f of fields) f.setMode('auto');
}
let saved = 'dark';
try { const s = localStorage.getItem(THEME_KEY); if (s === 'light' || s === 'dark') saved = s; } catch { /* default dark */ }
applyTheme(saved);
$('btn-theme')?.addEventListener('click', () => applyTheme(html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));

/* ---------- Launch-ready links (populate data-launch-url at release; no dead links before launch) ---------- */
for (const a of document.querySelectorAll('[data-launch-url]')) {
  const url = (a.getAttribute('data-launch-url') || '').trim();
  if (url) {
    a.setAttribute('href', url);
    a.setAttribute('rel', 'noopener');
    a.removeAttribute('aria-disabled');
    a.querySelector('.launch-tag')?.remove();
  }
}

/* ---------- WAI-ARIA Tablist keyboard helper (ArrowLeft / ArrowRight / Home / End + roving tabindex) ---------- */
function wireTablistKeyboard(tabs, activateTab) {
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    tab.addEventListener('keydown', (e) => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (i + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabs.length - 1;
      else return;
      e.preventDefault();
      const target = tabs[nextIdx];
      if (!target) return;
      activateTab(target);
      target.focus();
    });
  }
}

/* ---------- Quickstart tabs and copy ---------- */
const qsTabs = [...document.querySelectorAll('.qs-tab')];
const qsCommand = $('qs-command');
const qsPanel = $('qs-panel');
function activateQsTab(tab) {
  for (const other of qsTabs) {
    const on = other === tab;
    other.classList.toggle('active', on);
    other.setAttribute('aria-selected', String(on));
    other.setAttribute('tabindex', on ? '0' : '-1');
  }
  if (qsPanel && tab.id) qsPanel.setAttribute('aria-labelledby', tab.id);
  if (qsCommand && tab.dataset.cmd) qsCommand.textContent = tab.dataset.cmd;
}
for (const tab of qsTabs) {
  tab.addEventListener('click', () => activateQsTab(tab));
}
wireTablistKeyboard(qsTabs, activateQsTab);

async function copyText(text, btn, idleText) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; }
  if (!btn) return;
  const orig = idleText || btn.dataset.idleLabel || btn.textContent;
  btn.dataset.idleLabel = orig;
  btn.textContent = ok ? 'Copied' : 'Select & copy';
  clearTimeout(Number(btn.dataset.copyTimer || 0));
  btn.dataset.copyTimer = String(setTimeout(() => { btn.textContent = orig; }, 1600));
}

for (const btn of document.querySelectorAll('[data-copy-target]')) {
  btn.addEventListener('click', () => {
    const target = $(btn.dataset.copyTarget);
    if (target) copyText(target.textContent || '', btn);
  });
}
for (const btn of document.querySelectorAll('[data-copy]')) {
  btn.addEventListener('click', () => {
    const cmd = btn.dataset.copy || '';
    if (btn.classList.contains('inline-cmd')) {
      if (btn.closest('#quickstart')) {
        const matchingTab = qsTabs.find((t) => t.dataset.cmd === cmd);
        if (matchingTab) matchingTab.click();
        copyText(cmd, $('btn-copy-cmd'));
      } else {
        const closingCmd = $('closing-command');
        if (closingCmd) closingCmd.textContent = cmd;
        copyText(cmd, $('btn-copy-closing'));
      }
    } else {
      copyText(cmd, btn);
    }
  });
}

/* ---------- 2-Tab Real Build Terminal Switcher (Leads / Hero) ---------- */
const PREVIEW_TABS = [
  ['tui', 'prev-tab-tui', 'preview-tui', 'TEHarness Terminal'],
  ['hero', 'prev-tab-hero', 'preview-hero', 'TEHarness Terminal Hero'],
];

function showPreview(which) {
  activePreviewTab = PREVIEW_TABS.some(([k]) => k === which) ? which : 'tui';
  for (const [key, btnId, paneId, title] of PREVIEW_TABS) {
    const on = key === activePreviewTab;
    $(paneId)?.classList.toggle('hidden', !on);
    const btn = $(btnId);
    if (btn) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', String(on));
      btn.setAttribute('tabindex', on ? '0' : '-1');
    }
    if (on) {
      const label = $('preview-mode-label');
      if (label) label.textContent = title;
    }
  }
}
$('prev-tab-tui')?.addEventListener('click', () => showPreview('tui'));
$('prev-tab-hero')?.addEventListener('click', () => showPreview('hero'));
const segTabs = PREVIEW_TABS.map(([, btnId]) => $(btnId)).filter(Boolean);
wireTablistKeyboard(segTabs, (btn) => {
  const match = PREVIEW_TABS.find(([, btnId]) => btnId === btn.id);
  if (match) showPreview(match[0]);
});

/* ---------- Feedback: no email required; optional reply address; composes a local mail draft ---------- */
const backdrop = $('feedback-backdrop');
const fbForm = $('feedback-form');
const fbEmail = $('fb-email');
const fbMessage = $('fb-message');
const fbStatus = $('fb-status');
const topicPills = [...document.querySelectorAll('.topic-pill')];
let topic = 'General';
let lastFeedbackTrigger = null;
function selectTopic(t) {
  topic = t;
  for (const p of topicPills) {
    const on = p.dataset.topic === t;
    p.classList.toggle('active', on);
    p.setAttribute('aria-pressed', String(on));
  }
}
for (const p of topicPills) p.addEventListener('click', () => selectTopic(p.dataset.topic || 'General'));
function openFeedback(t, triggerEl) {
  lastFeedbackTrigger = (triggerEl instanceof HTMLElement)
    ? triggerEl
    : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  if (t) selectTopic(t);
  if (fbStatus) { fbStatus.textContent = ''; fbStatus.classList.add('hidden'); }
  backdrop?.classList.remove('hidden');
  fbMessage?.focus();
}
function closeFeedback() {
  if (!backdrop || backdrop.classList.contains('hidden')) return;
  backdrop.classList.add('hidden');
  const restore = lastFeedbackTrigger;
  lastFeedbackTrigger = null;
  if (restore && restore.isConnected) restore.focus();
}
for (const [id, t] of [
  ['btn-feedback-nav', 'General'],
  ['btn-feedback-closing', 'General'],
  ['btn-feedback-footer', 'General'],
  ['btn-security-footer', 'Security'],
  ['btn-pro-burst', 'Connect relay'],
]) {
  const el = $(id);
  el?.addEventListener('click', () => openFeedback(t, el));
}
$('btn-feedback-close')?.addEventListener('click', closeFeedback);
$('btn-feedback-cancel')?.addEventListener('click', closeFeedback);
backdrop?.addEventListener('click', (e) => { if (e.target === backdrop) closeFeedback(); });
addEventListener('keydown', (e) => {
  if (!backdrop || backdrop.classList.contains('hidden')) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeFeedback();
    return;
  }
  if (e.key === 'Tab') {
    const focusables = [...backdrop.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
});
fbForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  const message = (fbMessage?.value || '').trim();
  if (!message) return;
  const replyEmail = (fbEmail?.value || '').trim();
  const body = replyEmail ? `Reply email: ${replyEmail}\n\n${message}` : message;
  const dest = ['support', 'toolsenabled.ai'].join('@');
  const url = `mailto:${dest}?subject=${encodeURIComponent(`TEHarness feedback: ${topic}`)}&body=${encodeURIComponent(body)}`;
  if (fbStatus) { fbStatus.textContent = 'Opening a draft in your mail app. Nothing has been sent automatically.'; fbStatus.classList.remove('hidden'); }
  location.href = url;
});

/* ---------- Quorum glyphs: sixteen collective grid dots ---------- */
for (const q of document.querySelectorAll('.quorum')) {
  for (let i = 0; i < 16; i++) { const dot = document.createElement('i'); dot.style.setProperty('--i', String(i)); q.appendChild(dot); }
}
function setQuorum(el, count) { if (!el) return; [...el.children].forEach((d, i) => { d.style.transitionDelay = `${i * 45}ms`; d.classList.toggle('on', i < count); }); }

/* ---------- Pause off-screen CSS animations ---------- */
const liveSections = [...document.querySelectorAll('#hero, #surface, #collective')];
let heroLive = true;
if (globalThis.IntersectionObserver && liveSections.length) {
  for (const s of liveSections) s.classList.add('js-live');
  const secIo = new IntersectionObserver((entries) => {
    for (const e of entries) {
      e.target.classList.toggle('is-live', e.isIntersecting);
      if (e.target.id === 'hero') heroLive = e.isIntersecting;
    }
  }, { rootMargin: '80px 0px' });
  for (const s of liveSections) secIo.observe(s);
  $('hero')?.classList.add('is-live');
}

/* ---------- The panoramic Terminal-Hero collective field ---------- */
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

function mountFields() {
  const heroCanvas = $('hero-field');
  const constellation = $('constellation');
  if (heroCanvas && constellation) {
    const minds = [...constellation.querySelectorAll('.mind')];
    const tile = constellation.querySelector('.core-tile');
    const at = (el) => {
      const c = heroCanvas.getBoundingClientRect(), r = el.getBoundingClientRect();
      return { x: (r.left + r.width / 2 - c.left) / c.width, y: (r.top + r.height / 2 - c.top) / c.height };
    };
    const readSources = () => minds.map((m) => ({
      id: m.dataset.mind,
      hue: HERO_HUES[m.dataset.mind] || MIND_HUES[m.dataset.mind],
      ...at(m.querySelector('i')),
      marker: false,
    }));
    const field = mountCollectiveField(heroCanvas, {
      sources: readSources(),
      focus: { ...at(tile), marker: false },
      spacing: 20,
      wavelength: 300,
      crest: 0.11,
      reach: 0.92,
      dot: 1.3,
      swell: 1.1,
      glow: 0.72,
      answer: 0.85,
      period: BEAT,
      fps: 18,
      autoplay: 'always',
      pointer: true,
      markers: false,
      layers: true,
      lightDpr: 1,
    });
    fields.push(field);

    // Hovering a mind pill pulses its wavefront across the panoramic lattice.
    for (const m of minds) {
      m.addEventListener('pointerenter', () => field.pulse(m.dataset.mind, 0.55), { passive: true });
    }

    const heroEl = $('hero');
    let lastW = heroEl ? heroEl.clientWidth : constellation.clientWidth;
    let lastH = heroEl ? heroEl.clientHeight : constellation.clientHeight;
    const syncGeometry = () => {
      const srcs = readSources(), foc = at(tile);
      if (typeof field.setGeometry === 'function') {
        field.setGeometry(srcs, foc);
      } else {
        field.setSources?.(srcs);
        field.setFocus?.(foc);
      }
    };
    const ro = new ResizeObserver(() => {
      const w = heroEl ? heroEl.clientWidth : constellation.clientWidth;
      const h = heroEl ? heroEl.clientHeight : constellation.clientHeight;
      if (w === lastW && h === lastH) return;
      lastW = w; lastH = h;
      syncGeometry();
    });
    ro.observe(constellation);
    if (heroEl) ro.observe(heroEl);
    document.fonts?.ready.then(() => requestAnimationFrame(syncGeometry));

    // The tile beats in time with the field: both count from the same clock.
    tile.style.animationDelay = `${-(performance.now() % BEAT)}ms`;

    const text = $('core-text'), quorum = $('core-quorum');
    const phases = [
      { t: '4 leads working', q: 4 },
      { t: 'side chats synced · multi-lead terminal', q: 8 },
      { t: 'worktree diff ready · 2 files changed', q: 12 },
      { t: 'one answer · receipt attached', q: 16 },
    ];
    let phase = 0;
    const show = (p) => {
      text.classList.add('swap');
      setTimeout(() => { text.textContent = p.t; text.classList.remove('swap'); }, 260);
      setQuorum(quorum, p.q);
    };
    if (reduce) { text.textContent = phases[3].t; setQuorum(quorum, 16); } else {
      const tick = () => {
        if (heroLive && !document.hidden) {
          phase = (phase + 1) % phases.length;
          show(phases[phase]);
          if (phase === 0) for (const m of minds) field.pulse(m.dataset.mind, 0.35);
        }
        setTimeout(tick, BEAT - (performance.now() % BEAT) + 20);
      };
      setTimeout(tick, BEAT - (performance.now() % BEAT) + 20);
    }
  }
}

let closingMounted = false;
function mountClosingField() {
  if (closingMounted) return;
  const closingCanvas = $('closing-field');
  if (!closingCanvas) return;
  closingMounted = true;
  fields.push(mountCollectiveField(closingCanvas, {
    sources: [
      { id: 'claude', x: 0.07, y: 0.2, hue: HERO_HUES.claude },
      { id: 'antigravity', x: 0.93, y: 0.16, hue: HERO_HUES.antigravity },
      { id: 'codex', x: 0.1, y: 0.84, hue: HERO_HUES.codex },
      { id: 'grok', x: 0.9, y: 0.86, hue: HERO_HUES.grok },
    ],
    focus: { x: 0.5, y: 0.5, marker: false },
    spacing: 22, wavelength: 300, crest: 0.11, reach: 0.9, period: BEAT, fps: 18, autoplay: 'always', glow: 0.45, layers: true, lightDpr: 1,
  }));
}

requestAnimationFrame(() => setTimeout(mountFields, 0));
loadShotsManifest();

let warmDelay = 700;
for (const id of ['adopt', 'collective', 'open-core']) {
  const sec = $(id);
  if (sec) { setTimeout(() => sec.classList.add('cv-ready'), warmDelay); warmDelay += 260; }
}
const closingSec = $('closing-field')?.closest('section');
if (closingSec && globalThis.IntersectionObserver) {
  const cIo = new IntersectionObserver((es) => {
    if (es.some((e) => e.isIntersecting)) { cIo.disconnect(); mountClosingField(); }
  }, { rootMargin: '600px 0px' });
  cIo.observe(closingSec);
} else {
  requestAnimationFrame(() => setTimeout(mountClosingField, 300));
}

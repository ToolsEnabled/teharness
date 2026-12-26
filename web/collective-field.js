/**
 * Collective field: the TEHarness signature visual.
 *
 * A lattice of nodes. Every mind (a lead, a model) is a point source of light in its own hue,
 * and its wavefronts travel across the lattice. Hues add: where minds overlap, the lattice
 * turns white. All wavefronts are timed to reach the focus at the same moment, so the focus
 * beats in white light and answers with one white ring. Many minds, one answer.
 *
 * On a light page the same field is drawn in ink: hues mix toward black instead of white.
 *
 * Zero dependencies. One 2D canvas. It animates only while it is on screen, the tab is
 * visible and a source is active; otherwise it holds a still frame and uses no CPU.
 */

const TAU = Math.PI * 2;

const DEFAULTS = {
  spacing: 22,          // lattice pitch, CSS px
  wavelength: 0.34,     // crest spacing: a fraction of the canvas diagonal when <= 4, else CSS px
  period: 5600,         // ms between crests (and between beats at the focus)
  crest: 0.09,          // lit part of each wavelength, 0..1
  reach: 0.8,           // how far a source carries, as a fraction of the diagonal
  dot: 1.05,            // resting node radius, CSS px
  swell: 0.95,          // how much a lit node grows
  baseAlpha: 0.085,     // resting node brightness
  glow: 0.6,            // halo strength around bright nodes, 0 turns it off
  answer: 0.75,         // strength of the white ring leaving the focus, 0 turns it off
  markers: true,        // draw the sources and the focus as nodes
  fps: 30,
  autoplay: 'active',   // 'always' | 'active' (only while a source is above idle) | 'never'
  idleLevel: 0.3,       // a source at or below this level counts as idle
  mode: 'auto',         // 'light' (light adds to white), 'ink' (ink adds to black), 'auto' from the page theme
  pointer: false,       // the pointer becomes a white source: the person is part of the collective
};

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function pageMode(el) {
  const html = el.ownerDocument.documentElement;
  const t = html.getAttribute('data-te-theme') || html.getAttribute('data-theme') || '';
  if (t === 'light') return 'ink';
  if (t === 'dark' || t === 'tokyo-night') return 'light';
  return globalThis.matchMedia && globalThis.matchMedia('(prefers-color-scheme: light)').matches ? 'ink' : 'light';
}

export function mountCollectiveField(canvas, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const ctx = canvas.getContext('2d', { alpha: true });
  const base = canvas.ownerDocument.createElement('canvas');
  const bctx = base.getContext('2d', { alpha: true });
  const reduceMotion = globalThis.matchMedia ? globalThis.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  let W = 0, H = 0, dpr = 1, diag = 1, lambda = 1;
  let n = 0;                      // nodes
  let px = new Float32Array(0), py = new Float32Array(0);
  let dist = new Float32Array(0), att = new Float32Array(0);
  let sources = [];               // { id, x, y, hue:[r,g,b], level, cur, boost }
  let focus = { x: 0.5, y: 0.5, ...(opt.focus || {}) };
  let pointerSrc = null;
  let mode = opt.mode === 'auto' ? pageMode(canvas) : opt.mode;
  let raf = 0, lastPaint = 0, visible = true, destroyed = false, frozenAt = null;
  // scratch buffers for the lit nodes of one frame
  let litI = new Uint32Array(0), litW = new Float32Array(0), litR = new Float32Array(0), litG = new Float32Array(0), litB = new Float32Array(0);

  function normSources(list) {
    return (list || []).slice(0, 8).map((s, i) => {
      const prev = sources.find((p) => p.id === (s.id ?? i));
      const level = s.level === undefined ? 1 : clamp01(s.level);
      return { id: s.id ?? i, x: s.x, y: s.y, hue: s.hue || [255, 255, 255], level, cur: prev ? prev.cur : level, boost: prev ? prev.boost : 0, phi: 0, marker: s.marker !== false };
    });
  }

  function layout() {
    const rect = canvas.getBoundingClientRect();
    W = Math.max(1, Math.round(rect.width));
    H = Math.max(1, Math.round(rect.height));
    dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    for (const c of [canvas, base]) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    diag = Math.hypot(W, H);
    lambda = opt.wavelength <= 4 ? opt.wavelength * diag : opt.wavelength;

    // Triangular lattice, centred so the margins are even.
    const s = opt.spacing, rowH = s * 0.8660254;
    const rows = Math.max(1, Math.floor((H - s * 0.5) / rowH) + 1);
    const cols = Math.max(1, Math.floor((W - s * 0.5) / s) + 1);
    const y0 = (H - (rows - 1) * rowH) / 2;
    n = 0;
    const xs = [], ys = [];
    for (let r = 0; r < rows; r++) {
      const odd = r & 1;
      const count = odd ? cols - 1 : cols;
      const x0 = (W - (cols - 1) * s) / 2 + (odd ? s / 2 : 0);
      for (let c = 0; c < count; c++) { xs.push(x0 + c * s); ys.push(y0 + r * rowH); n++; }
    }
    px = Float32Array.from(xs); py = Float32Array.from(ys);
    litI = new Uint32Array(n); litW = new Float32Array(n); litR = new Float32Array(n); litG = new Float32Array(n); litB = new Float32Array(n);
    bake();
    paintBase();
  }

  // Distances and attenuation from every source (plus the focus, as the last column) to every node.
  function bake() {
    const all = sources.concat(pointerSrc ? [pointerSrc] : []);
    const k = all.length + 1;
    dist = new Float32Array(n * k); att = new Float32Array(n * k);
    const fx = focus.x * W, fy = focus.y * H;
    const R = Math.max(1, opt.reach * diag);
    all.forEach((s, i) => {
      const sx = s.x * W, sy = s.y * H;
      // Phase offset that makes this source's crests reach the focus exactly on the beat.
      s.phi = -TAU * (Math.hypot(fx - sx, fy - sy) / lambda);
      const reach = s === pointerSrc ? R * 0.42 : R;
      for (let j = 0; j < n; j++) {
        const d = Math.hypot(px[j] - sx, py[j] - sy);
        dist[j * k + i] = d;
        const q = d / reach;
        att[j * k + i] = 1 / (1 + q * q * q * 2.4);
      }
    });
    const Rf = R * 0.5;
    for (let j = 0; j < n; j++) {
      const d = Math.hypot(px[j] - fx, py[j] - fy);
      dist[j * k + k - 1] = d;
      const q = d / Rf;
      att[j * k + k - 1] = 1 / (1 + q * q * q * 3);
    }
  }

  function inkRGB() { return mode === 'ink' ? [24, 24, 27] : [255, 255, 255]; }

  function paintBase() {
    bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bctx.clearRect(0, 0, W, H);
    const [r, g, b] = inkRGB();
    bctx.fillStyle = `rgba(${r},${g},${b},${mode === 'ink' ? opt.baseAlpha * 1.5 : opt.baseAlpha})`;
    bctx.beginPath();
    for (let j = 0; j < n; j++) { bctx.moveTo(px[j] + opt.dot, py[j]); bctx.arc(px[j], py[j], opt.dot, 0, TAU); }
    bctx.fill();
  }

  function paint(now) {
    const all = sources.concat(pointerSrc ? [pointerSrc] : []);
    const k = all.length + 1;
    const kw = TAU / lambda, tw = TAU * (now / opt.period);
    const c0 = Math.cos(Math.PI * opt.crest), inv = 1 / (1 - c0);
    const ink = mode === 'ink';

    // Ease source levels; the answer ring is as strong as the collective is active.
    let sum = 0, live = 0;
    for (const s of all) {
      s.cur += (s.level - s.cur) * 0.08;
      s.boost *= 0.985;
      const lv = clamp01(s.cur + s.boost);
      s.lv = lv; sum += lv; if (lv > 0.02) live++;
    }
    const answerLv = opt.answer * clamp01(live ? sum / Math.max(2, live) : 0) * (live >= 2 ? 1 : 0.35);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(base, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let m = 0;
    for (let j = 0; j < n; j++) {
      const o = j * k;
      let r = 0, g = 0, b = 0, wt = 0;
      for (let i = 0; i < k - 1; i++) {
        const s = all[i];
        if (s.lv <= 0.004) continue;
        const c = Math.cos(dist[o + i] * kw - tw + s.phi);
        if (c <= c0) continue;
        let w = (c - c0) * inv;
        w = w * w * (3 - 2 * w) * att[o + i] * s.lv;
        r += s.hue[0] * w; g += s.hue[1] * w; b += s.hue[2] * w; wt += w;
      }
      if (answerLv > 0.004) {
        const c = Math.cos(dist[o + k - 1] * kw - tw);
        if (c > c0) {
          let w = (c - c0) * inv;
          w = w * w * (3 - 2 * w) * att[o + k - 1] * answerLv;
          r += 255 * w; g += 255 * w; b += 255 * w; wt += w;
        }
      }
      if (wt < 0.035) continue;
      litI[m] = j; litW[m] = wt; litR[m] = r; litG[m] = g; litB[m] = b; m++;
    }

    // Halos first (additive on dark pages), then the nodes themselves.
    if (opt.glow > 0 && !ink) {
      ctx.globalCompositeOperation = 'lighter';
      for (let q = 0; q < m; q++) {
        const wt = litW[q];
        if (wt < 0.4) continue;
        const j = litI[q];
        ctx.globalAlpha = Math.min(0.2, (wt - 0.3) * 0.14 * opt.glow);
        ctx.fillStyle = `rgb(${Math.min(255, litR[q] / wt) | 0},${Math.min(255, litG[q] / wt) | 0},${Math.min(255, litB[q] / wt) | 0})`;
        ctx.beginPath(); ctx.arc(px[j], py[j], opt.dot * (2.6 + 1.6 * Math.min(1.4, wt)), 0, TAU); ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';
    }
    for (let q = 0; q < m; q++) {
      const j = litI[q], wt = litW[q];
      const e = Math.min(1, wt);
      // One mind keeps its hue. Each further mind on the same node moves it toward white
      // light (or, on a light page, toward black ink): three together read as the collective.
      const meet = clamp01((wt - 1.02) / 1.15);
      const ar = litR[q] / wt, ag = litG[q] / wt, ab = litB[q] / wt;
      if (ink) {
        const mr = ar * 0.7, mg = ag * 0.7, mb = ab * 0.7;
        ctx.globalAlpha = Math.min(1, 0.12 + e * 0.88);
        ctx.fillStyle = `rgb(${(mr + (24 - mr) * meet) | 0},${(mg + (24 - mg) * meet) | 0},${(mb + (27 - mb) * meet) | 0})`;
      } else {
        const lift = 255 * opt.baseAlpha, gain = 0.16 + 0.84 * e;
        ctx.globalAlpha = 1;
        ctx.fillStyle = `rgb(${Math.min(255, lift + (ar + (255 - ar) * meet) * gain) | 0},${Math.min(255, lift + (ag + (255 - ag) * meet) * gain) | 0},${Math.min(255, lift + (ab + (255 - ab) * meet) * gain) | 0})`;
      }
      ctx.beginPath(); ctx.arc(px[j], py[j], opt.dot * (1 + opt.swell * e), 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (opt.markers) {
      const beat = 0.5 + 0.5 * Math.cos(tw);            // 1 on the beat
      for (const s of sources) {
        if (!s.marker) continue;
        const x = s.x * W, y = s.y * H;
        const [hr, hg, hb] = ink ? s.hue.map((v) => v * 0.62) : s.hue;
        ctx.fillStyle = `rgba(${hr | 0},${hg | 0},${hb | 0},${0.1 + 0.14 * s.lv})`;
        ctx.beginPath(); ctx.arc(x, y, 9, 0, TAU); ctx.fill();
        ctx.fillStyle = `rgb(${hr | 0},${hg | 0},${hb | 0})`;
        ctx.beginPath(); ctx.arc(x, y, 3.2, 0, TAU); ctx.fill();
      }
      if (focus.marker !== false) {
        const x = focus.x * W, y = focus.y * H;
        const [ir, ig, ib] = inkRGB();
        const a = clamp01(answerLv) * Math.pow(beat, 6);
        ctx.fillStyle = `rgba(${ir},${ig},${ib},${0.06 + 0.2 * a})`;
        ctx.beginPath(); ctx.arc(x, y, 12 + 8 * a, 0, TAU); ctx.fill();
        ctx.fillStyle = `rgb(${ir},${ig},${ib})`;
        ctx.beginPath(); ctx.arc(x, y, 3.6, 0, TAU); ctx.fill();
      }
    }
  }

  function shouldAnimate() {
    if (destroyed || !visible || frozenAt !== null || opt.autoplay === 'never' || reduceMotion.matches) return false;
    if (canvas.ownerDocument.hidden) return false;
    if (opt.autoplay === 'always') return true;
    if (pointerSrc && pointerSrc.level > 0) return true;
    return sources.some((s) => s.level > opt.idleLevel || s.boost > 0.03 || Math.abs(s.level - s.cur) > 0.01);
  }

  // Wake when the next frame is due (opt.fps), not on every display refresh: a frame callback at
  // 60 Hz made the page run its full update cycle 60 times a second for 20 painted frames.
  let wakeTimer = 0;
  function frame(now) {
    raf = 0;
    if (!shouldAnimate()) { paint(stillTime()); return; }
    if (now - lastPaint >= 1000 / opt.fps - 2) { lastPaint = now; paint(now); }
    const due = Math.max(0, lastPaint + 1000 / opt.fps - performance.now() + 2);
    wakeTimer = setTimeout(() => { wakeTimer = 0; if (!destroyed && !raf) raf = requestAnimationFrame(frame); }, due);
  }

  // A still frame shortly after a beat reads best: the answer ring is leaving the focus.
  function stillTime() { return frozenAt !== null ? frozenAt : opt.period * 0.16; }

  function kick() {
    if (destroyed) return;
    if (shouldAnimate()) { if (!raf && !wakeTimer) raf = requestAnimationFrame(frame); } else { cancelAnimationFrame(raf); raf = 0; clearTimeout(wakeTimer); wakeTimer = 0; paint(stillTime()); }
  }

  const ro = globalThis.ResizeObserver ? new ResizeObserver(() => { layout(); kick(); }) : null;
  const io = globalThis.IntersectionObserver ? new IntersectionObserver((es) => { visible = es[es.length - 1].isIntersecting; kick(); }) : null;
  const onVis = () => kick();
  const onMotion = () => kick();
  const onMove = (ev) => {
    const r = canvas.getBoundingClientRect();
    const x = (ev.clientX - r.left) / r.width, y = (ev.clientY - r.top) / r.height;
    const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    if (!pointerSrc) {
      if (!inside) return;
      // A new source changes the shape of the baked tables, so bake at once.
      pointerSrc = { id: '__you', x, y, hue: [255, 255, 255], level: 0, cur: 0, boost: 0, phi: 0, lv: 0, marker: false };
      bake();
    }
    pointerSrc.level = inside ? 0.7 : 0;
    if (inside && (Math.abs(pointerSrc.x - x) > 0.012 || Math.abs(pointerSrc.y - y) > 0.012)) { pointerSrc.x = x; pointerSrc.y = y; bake(); }
    kick();
  };

  sources = normSources(opt.sources);
  layout();
  if (ro) ro.observe(canvas);
  if (io) io.observe(canvas);
  canvas.ownerDocument.addEventListener('visibilitychange', onVis);
  if (reduceMotion.addEventListener) reduceMotion.addEventListener('change', onMotion);
  if (opt.pointer) globalThis.addEventListener('pointermove', onMove, { passive: true });
  kick();

  return {
    /** Replace the sources. Levels ease to their new values; positions apply at once. */
    setSources(list) { sources = normSources(list); bake(); kick(); },
    /** Set one source's activity, 0..1. */
    setLevel(id, level) { const s = sources.find((p) => p.id === id); if (s) { s.level = clamp01(level); kick(); } },
    /** One strong crest from a source: a finished task, a passed check. */
    pulse(id, strength = 0.6) { const s = sources.find((p) => p.id === id); if (s) { s.boost = Math.min(1, s.boost + strength); kick(); } },
    setFocus(f) { focus = { ...focus, ...f }; bake(); kick(); },
    /** Re-read the page theme (light adds to white, ink adds to black). */
    setMode(next = 'auto') { mode = next === 'auto' ? pageMode(canvas) : next; paintBase(); kick(); },
    /** Hold one frame at a fixed time in ms; pass null to resume. */
    freeze(ms) { frozenAt = ms; kick(); },
    get animating() { return raf !== 0; },
    destroy() {
      destroyed = true; cancelAnimationFrame(raf); raf = 0; clearTimeout(wakeTimer); wakeTimer = 0;
      if (ro) ro.disconnect(); if (io) io.disconnect();
      canvas.ownerDocument.removeEventListener('visibilitychange', onVis);
      if (reduceMotion.removeEventListener) reduceMotion.removeEventListener('change', onMotion);
      globalThis.removeEventListener('pointermove', onMove);
    },
  };
}

/** The hues of the individual minds. Evenly spaced, equal weight: together they add up to white. */
export const MIND_HUES = {
  claude: [255, 146, 84],       // ember
  codex: [72, 224, 158],        // mint
  antigravity: [86, 156, 255],  // azure
  grok: [182, 124, 255],        // violet
  local: [255, 110, 170],       // rose
  teci: [255, 255, 255],        // the collective itself is white light
};

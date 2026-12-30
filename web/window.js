// Shows the TEHarness TUI in a page and sends keys, clicks and text back to it. Writing is set in the font of an app,
// code in one of equal widths. Boxes, labels, bars and signs are drawn as real shapes, each at the place that the TUI gave it; what is not known for certain is drawn as the character it is. The
// other end, and the messages between the two, are in server/lib/tui-window.mjs. Every address here is relative, so the page
// works below any path.
import { VTScreen } from './vt-screen.mjs';

const canvas = document.getElementById('screen'), keys = document.getElementById('keys'), g = canvas.getContext('2d', { alpha: false });
const switchGui = document.getElementById('switch-gui');
const HUB = new URL('..', document.baseURI);   // this page is /terminal/
const options = new URLSearchParams(location.search), TOUCH = matchMedia('(pointer: coarse)').matches, MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const REQUESTED_LEAD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.get('lead') || '') ? options.get('lead') : '';
function resolveGuiUrl() {
  const override = document.querySelector('meta[name="teharness-gui-url"]')?.getAttribute('content') || options.get('gui') || '';
  if (override) {
    try {
      const candidate = new URL(override, document.baseURI);
      if (/^https?:$/.test(candidate.protocol) && candidate.origin === location.origin) return candidate.href;
    } catch { /* fall back to HUB */ }
  }
  return HUB.href;
}
const GUI_URL = resolveGuiUrl();
let _mobileBooted = false;
if (!globalThis.TeharnessSocket && ((TOUCH && !matchMedia('(hover: hover)').matches) || innerWidth <= 768 || /[?&](mobile|mode)=/.test(location.search))) {
  const mobile = await import('./mobile-tui.js');
  _mobileBooted = await mobile.bootLocalMobile({
    hubUrl: HUB.href,
    guiUrl: GUI_URL,
    requestedLead: REQUESTED_LEAD,
    requestedView: options.get('view') || '',
    sendKey: (k) => send(k),
    onBeforeLeave: () => tell({ bye: true }),
  });
}
if (switchGui) {
  switchGui.setAttribute('href', GUI_URL);
  const stop = (e) => e.stopPropagation();
  for (const name of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) switchGui.addEventListener(name, stop);
  switchGui.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    tell({ bye: true });
    location.assign(GUI_URL);
  });
}
const FAMILY = '"TE Mono","Noto Sans Mono","DejaVu Sans Mono","Noto Sans Symbols2",monospace', SANS = '"TE Sans","Noto Sans","DejaVu Sans","Noto Sans Symbols2",sans-serif', FONT = 14, SIZE = 1.05, LINE = 1.42, EDGE = 6;
const INK = 0xe6e6e6, DARK = 0x0b0c0f;

// -- colours ---------------------------------------------------------------------------------------------------------

const LEVELS = [0, 95, 135, 175, 215, 255], names = new Map();
const BASIC = [0x000000, 0xcd3131, 0x0dbc79, 0xe5e510, 0x2472c8, 0xbc3fbc, 0x11a8cd, 0xe5e5e5, 0x666666, 0xf14c4c, 0x23d18b, 0xf5f543, 0x3b8eea, 0xd670d6, 0x29b8db, 0xffffff];
const rgb = (r, green, b) => (r << 16) | (green << 8) | b;
function css(n) { let name = names.get(n); if (!name) names.set(n, name = `#${n.toString(16).padStart(6, '0')}`); return name; }
function palette(n) {
  if (n < 16) return BASIC[n];
  if (n > 231) return (8 + (n - 232) * 10) * 0x010101;
  return rgb(LEVELS[Math.floor((n - 16) / 36)], LEVELS[Math.floor((n - 16) / 6) % 6], LEVELS[(n - 16) % 6]);
}
// The screen keeps a colour as the terminal code that set it: 38;2;R;G;B, 48;5;N, 31, 97, …
function colour(code) {
  const [kind, mode, ...rest] = code.split(';').map(Number);
  return mode === 2 ? rgb(...rest) : palette(mode === 5 ? rest[0] : kind % 10 + (kind >= 90 ? 8 : 0));
}

// The TUI's three themes, known by the background of the first cell (the second one: a dialog is open). `backs` says what a
// background is, the colour it gets here, and the TUI's own colours that it stands for: five almost equal blacks become one.
// `inks` and `lines` do the same for text and for the lines of boxes. A colour that is not listed stays exactly as it is.
const SURFACE = 1, TOP = 2, SELECT = 3, LABEL = 4, KINDS = { surface: SURFACE, top: TOP, select: SELECT, label: LABEL };
const THEMES = [{
  code: '101117 0e241a 321218', shadow: 0x040406, chip: 'f4f4f8 f4f5f9', first: '0c0c10 040406', marked: '39405c', track: '2e3242', groove: '272a37', rail: '2a2d3a', thumb: '969db0', slide: '282c3a', slot: '101015', diff: '48e09e ff6870', field: '101116 1a1b22',
  backs: `surface 070709 070709 0a0a0d 09090c 0c0c10 0b0b0f 0b0c11
    surface 040406 040406 030305
    surface 0d0d12 0e0e13
    surface 101016 0f0f14 101016 101117 0f1016
    top 16161d 14141a
    surface 1b1b24 1a1a22
    surface 101116 1c1f2b
    surface 38240a 38240a
    surface 12192a 12192a
    surface 0e241a 0e241a
    surface 321218 321218
    select 1d1e25 1b1b23
    select 202129 20202a
    select 24262f 2c3042
    label 15161b 101015
    label 1c1d24 18181f 1c1c23
    label 1c1d24 181b26
    label 262831 24242c
    label 262831 22283a
    label 3a3e4c 424962 464e6e
    label 3a3e4c 4a5276
    label 3a3e4c f4f4f8
    label f0b23c fbb424
    label 10281f 10281f
    label 101d32 101d32
    label 231636 231636
    label 341c0e 341c0e
    label 321222 321222
    label 38121c 38121c
    label 0c283c 0c283c
    label 40121c 40121c
    label 12402a 12402a
    label 681a26 681a26
    select 1b2d4d 1b2d4d
    label 35151f 35151f
    label 302413 302413
    label 0b2924 0b2924`,
  inks: `f4f5f9 ffffff
    e6e8ef f5f6fa f4f4f7
    bcc0cd c4c8d4
    949bab 9ca3b2
    848a9a 868c9c`,
  lines: `24252f 2c2e3a 2e2e38 1e1e26
    3b3e4d 3e4150 404454
    494d60 62687e
    50535f 6c6e7c
    7d8496 969db0
    1f212a 2a2d3a
    282a33 525460`,
}, {
  text: 0x464d5c, code: 'f2f5fa e2f7ec fee4e8', shadow: 0xe2e6ee, chip: '111318 1a1c22', side: 'ffffff f4f6fa', first: 'ffffff e2e6ee', marked: 'c6d2ee', track: 'ccd2e0', groove: 'dde2ec', rail: 'd0d6e2', thumb: '646c7e', slide: 'dee3ec', slot: 'f4f6fa', diff: '046e48 b00e30', field: '',
  backs: `surface f8f9fb f8f9fb
    surface f4f6fa f1f3f7 f4f6fa f3f5f9 f3f5fa
    surface e2e6ee e2e6ee ced3de
    surface ffffff ffffff f8fafd
    surface f2f4f8 f2f4f8
    top f5f7fb f6f7fb
    surface f3f5f9 f2f5fa
    surface e9edf5 eaeef6
    surface fef3c7 fef3c7
    surface e8f0fe e8f0fe
    surface e2f7ec e2f7ec
    surface fee4e8 fee4e8
    select d9e0ee d4dcec
    label e9edf5 e8ecf4 eceff5 ecf0f8 ebeef4
    label e6ebf5 e6ebf5
    label e2e7f0 e2e7f0
    label bec9e0 bec9e0 bec8de
    label becce8 becce8
    label c6cede 111318
    label fbb424 fbb424
    label e0f7ed e0f7ed
    label e2eeff e2eeff
    label f0e8ff f0e8ff
    label ffede0 ffede0
    label fde8f3 fde8f3
    label fee2e8 fee2e8
    label daeefc daeefc
    label aceec8 aceec8
    label feccd4 feccd4
    surface e6edf7 e6edf7
    select dbeafe dbeafe
    label 183452 183452
    label ffe4ea ffe4ea
    label fff1d4 fff1d4
    label d9f6eb d9f6eb`,
  inks: `1a1c22 0c0c0e
    464d5c 3e4554`,
  lines: `d8dce6 cbd1dd cad1de e0e4ec
    a9b1c2 848c9e
    98a0b0 788090
    7e8698 565d6c`,
}, {
  code: '161722 1c2d26 3b2229', shadow: 0x101119, chip: '7aa2f7 d5dcfa', side: '1f2233 1a1b26', first: '1f2233 101119', marked: '3d4870', track: '4e5678', groove: '323850', rail: '414868', thumb: '9aa5ce', slide: '3a4364', slot: '1c1f2e', diff: '9ece6a ff7c7c', field: '',
  backs: `surface 1a1b26 1a1b26 181a26 161722
    surface 101119 101119
    surface 1f2233 1f2233 1e2130
    top 24283b 24283b
    surface 23273a 23273a
    surface 222b44 222b44
    surface 14151f 14151f
    surface 352b19 352b19
    surface 1c2d26 1c2d26
    surface 3b2229 3b2229
    select 292e42 292e42
    select 303855 303855
    label 1c1f2e 1c1f2e
    label 2e3652 2e3652
    label 2b314a 2b314a
    label 465076 465076 48547e
    label 4e5a86 4e5a86
    label 465a96 7aa2f7
    label ffc75c ffc75c
    label 1a3236 1a3236
    label 2b2246 2b2246
    label 38241a 38241a
    label 183448 183448
    label 224032 224032
    label 632b3b 632b3b`,
  inks: '',
  lines: `363c58 565f89 414868
    4a5278 646d98
    7079a0 9aa5ce`,
}];
for (const theme of THEMES) {
  const hex = (text) => text.trim().split(/\s+/).map((n) => parseInt(n, 16));
  const table = (text, add) => new Map(text.trim() ? text.trim().split('\n').flatMap((line, rank) => add(line.trim(), rank)) : []);
  theme.backs = table(theme.backs, (line, rank) => { const [kind, ...rest] = line.split(' '), [to, ...from] = hex(rest.join(' ')); return from.map((n) => [n, { kind: KINDS[kind], to, rank }]); });
  for (const name of ['inks', 'lines']) theme[name] = table(theme[name], (line) => { const [to, ...from] = hex(line); return from.map((n) => [n, to]); });
  theme.first = hex(theme.first);
  theme.side = hex(theme.side ?? '');   // the list at the left: this shade is drawn as the one of its other rows
  theme.code = hex(theme.code);   // what lies on these keeps letters of equal width
  theme.diff = hex(theme.diff);
  theme.chip = hex(theme.chip ?? '');   // the TUI's inverted chip becomes a calm one, with the normal ink on it
  theme.field = hex(theme.field);   // a field that stands free, without a frame around it, is a little lighter
  for (const name of ['marked', 'track', 'groove', 'rail', 'thumb', 'slide', 'slot']) theme[name] = parseInt(theme[name], 16);
  theme.ground = theme.backs.get(theme.first[0]).to;
}
let theme = null, paper = DARK;   // no theme: an editor or another program fills the screen, and nothing about it is known
let veil = -1;   // while a dialog is open: the one colour of everything behind it

// -- the screen ------------------------------------------------------------------------------------------------------

// Equal cells are one and the same object here. So a changed row is found by comparing references, and what was worked out
// about a cell stays with it. `age` goes up when all of that has to be worked out again.
const BLANK = 0, LETTER = 1, BOX = 2, BLOCK = 3, DOTS = 4, SIGN = 5, GLYPH = 6, looks = new Map();
const LETTERS = /^[\x21-\x7e\u00a1-\u00bf\u00d7\u00df-\u00ff·‹›…–—−’‘“”]$/;   // the font has them, and they fit a cell
let age = 0, drawnAge = -1;   // the age of what is drawn
function kindOf(ch, code) {
  if (!ch.trim()) return BLANK;
  if (LETTERS.test(ch)) return LETTER;
  if (ARMS[ch]) return BOX;
  if (code >= 0x2580 && code < 0x25a0) return BLOCK;
  if (code >= 0x2800 && code < 0x2900) return DOTS;
  return SIGNS[ch] ? SIGN : GLYPH;
}
function lookOf({ fg, bg, bold, dim, italic, underline, inverse, strike }) {
  const name = `${fg}/${bg}/${(bold ? 1 : 0) + (dim ? 2 : 0) + (italic ? 4 : 0) + (underline ? 8 : 0) + (inverse ? 16 : 0) + (strike ? 32 : 0)}`;
  let look = looks.get(name);
  if (look) return look;
  if (looks.size > 12_000) { looks.clear(); age++; }   // another program inside may use thousands of colours
  const front = fg ? colour(fg) : theme === THEMES[1] ? THEMES[1].text : INK, under = bg ? colour(bg) : paper, marked = Boolean(inverse && theme);   // selected text: it looks as before, with the mark behind it
  if (marked) inverse = false;
  const known = inverse ? null : theme?.backs.get(under);
  look = {
    fg, bg, bold, dim, italic, underline, inverse: inverse || marked, strike, marked, age, back: inverse ? front : under, front: inverse ? under : front,
    fill: known ? known.to : inverse ? front : under, kind: known ? known.kind : 0, rank: known ? known.rank : 99,
    ink: theme && !inverse && under === theme.chip[0] ? theme.chip[1] : theme ? theme.inks.get(front) ?? front : inverse ? under : front, line: theme?.lines.get(front) ?? (inverse && !theme ? under : front),
    face: `${italic ? 'italic ' : ''}${bold ? BOLD : NORMAL} ${font * ratio}px ${FAMILY}`, sans: `${italic ? 'italic ' : ''}${bold ? BOLD : NORMAL} ${font * SIZE * ratio}px ${SANS}`, code: !theme || theme.code.includes(under), advances: null, ascii: [], more: null, next: null,
  };
  looks.set(name, look);
  return look;
}
function cellOf(look, ch, w) {
  const code = ch.length === 1 ? ch.charCodeAt(0) : -1, plain = code >= 32 && code < 127;
  let cell = plain ? look.ascii[code] : look.more?.get(ch);
  if (cell) return cell;
  const { fg, bg, bold, dim, italic, underline, inverse, strike } = look;
  cell = { ch, w, fg, bg, bold, dim, italic, underline, inverse, strike, look, code, kind: kindOf(ch, code), arms: ARMS[ch] ?? 0, fit: null, roomy: null };
  if (plain) look.ascii[code] = cell; else (look.more ??= new Map()).set(ch, cell);
  return cell;
}
const swapped = (cell) => cellOf(lookOf({ ...cell, inverse: !cell.inverse }), cell.ch, cell.w);

/** VTScreen with a short way for what the TUI sends all the time: letters and colours. What it leaves on the screen is the same. */
const widths = new Map(), probe = new VTScreen(4, 1);
function widthOf(ch) {   // VTScreen's own answer: 0, 1 or 2 cells
  let w = widths.get(ch);
  if (w === undefined) { probe.write(`\r${ch}`); widths.set(ch, w = probe.buf.c); }
  return w;
}
const FIELD = '\x1b]777;';   // the message box: windowComposerText in tui/teharness-tui.mjs
let box = null;
class Screen extends VTScreen {
  _rest = '';
  write(chunk) {
    let text = this._rest + (typeof chunk === 'string' ? chunk : this._decoder.decode(chunk, { stream: true })), i = 0;
    this._rest = '';
    const cut = text.lastIndexOf('\x1b');   // a sequence that is read in one piece here may arrive in two
    if (cut >= 0 && text.length - cut < FIELD.length && FIELD.startsWith(text.slice(cut)) && this._state === 'text') { this._rest = text.slice(cut); text = text.slice(0, cut); }
    const n = text.length;
    while (i < n && this._state !== 'text') this._plain(text[i++]);
    while (i < n) {
      const code = text.charCodeAt(i);
      if (code >= 32 && code !== 127) { i = this._letters(text, i); continue; }
      if (code === 27 && text.startsWith(FIELD, i)) {
        const end = text.indexOf('\x07', i);
        if (end < 0) { this._rest = text.slice(i); return false; }   // the other half is still on its way
        try { box = JSON.parse(text.slice(i + FIELD.length, end) || 'null'); } catch { box = null; }
        this.dirty = true;
        i = end + 1;
        continue;
      }
      if (code === 27 && text.charCodeAt(i + 1) === 91) {
        let end = i + 2, last = text.charCodeAt(end);
        const colours = (last >= 48 && last < 60) || last === 109;   // not the ones that begin with < = > ?
        while (last >= 32 && last < 64) last = text.charCodeAt(++end);
        if (last >= 64 && last < 127 && end - i < 120) {
          if (last === 109 && colours) this._applySgr(text.slice(i + 2, end)); else this._csiDispatch(text.slice(i + 2, end), text[end]);
          i = end + 1;
          continue;
        }
      }
      do this._plain(text[i++]); while (i < n && this._state !== 'text');
    }
    if (this.syncDepth || !this.dirty) return false;
    this.dirty = false;
    return true;
  }
  // One character the long way. That way reports a change only once, so it is kept here until the whole piece is read.
  _plain(ch) { const was = this.dirty; this.dirty = false; if (super.write(ch) || was) this.dirty = true; }
  _letters(text, i) {
    const b = this.buf, n = text.length;
    let row = b.grid[b.r], look = this.attr;
    if (look.age !== age) look = this.attr = lookOf(look);
    for (; i < n; i++) {
      const code = text.charCodeAt(i);
      if (code < 32 || code === 127) break;
      let ch = text[i], cell = code < 127 ? look.ascii[code] : null;
      if (!cell) {
        if (code > 127 && text.codePointAt(i) > 0xffff) ch += text[++i];
        if (code < 127 || widthOf(ch) === 1) cell = cellOf(look, ch, 1);
      }
      if (!cell || b.pendingWrap || row[b.c].w !== 1) {
        this._putChar(ch, ch.codePointAt(0));
        row = b.grid[b.r];
        continue;
      }
      row[b.c] = cell;
      this.dirty = this.hasOutput = true;
      if (++b.c === this.cols) { b.c--; b.pendingWrap = true; }
    }
    return i;
  }
  _putChar(ch, point) {
    super._putChar(ch, point);
    if (widthOf(ch)) return;
    const b = this.buf, row = b.grid[b.r];   // an accent of its own: it joined the letter before it
    let c = b.pendingWrap ? this.cols - 1 : b.c - 1;
    if (c > 0 && row[c].w === 0) c--;
    if (c >= 0) row[c] = cellOf(lookOf(row[c]), row[c].ch, row[c].w);
  }
  _applySgr(raw) {
    let look = this.attr;
    if (look.age !== age) look = lookOf(look);
    let next = look.next?.get(raw);
    if (!next) {
      const { fg, bg, bold, dim, italic, underline, inverse, strike } = look;
      this.attr = { fg, bg, bold, dim, italic, underline, inverse, strike };
      super._applySgr(raw);
      next = lookOf(this.attr);
      if (look.age === age) (look.next ??= new Map()).set(raw, next);
    }
    this.attr = next;
  }
}
const screen = new Screen(1, 1), grid = () => screen.buf.grid;
const textOf = (row) => row.map((cell) => cell.ch).join('');

// -- drawing ---------------------------------------------------------------------------------------------------------

let font = Number(localStorage['teharness-font']) || FONT, ratio = 1, cellW = 8, cellH = 18, baseline = 13, writing = 13, cols = 0, rows = 0;
let plans = [], painting = 0, note = '', selection = null, cursor = null;   // plans: what is drawn in each row
const BOLD = 560, NORMAL = 400, HAIR = 1;
// In dots of the screen: a cell's width, a row, a line and where it runs in its row, the middle of the letters and the height of a capital one.
let wide = 8, H = 18, THIN = 1, MID = 8, TEXT = 9, CAP = 10;
const left = (c) => Math.round(c * wide), top = (r) => r * H, lineX = (c) => ((left(c) + left(c + 1)) >> 1) - (THIN >> 1), dots = (n) => Math.max(1, Math.round(n * ratio));
// Where a cell of the row that is being drawn begins: letters of an app's font are not all as wide as a cell.
let places = null;
const at = (c) => Math.round(places ? places[c] : c * wide);
g.roundRect ??= g.rect;   // an older browser gets square corners
const rect = (x, y, x1, y1, n) => { g.fillStyle = css(n); g.fillRect(x, y, x1 - x, y1 - y); };
const round = (x, y, x1, y1, n, r) => { g.fillStyle = css(n); g.beginPath(); g.roundRect(x, y, x1 - x, y1 - y, r); g.fill(); };

// Arms of a box character: up, right, down, left. 1 thin, 2 thick, 3 double; a: a round corner.
const ARMS = {
  '─': '0101', '│': '1010', '┌': '0110', '┐': '0011', '└': '1100', '┘': '1001', '├': '1110', '┤': '1011', '┬': '0111', '┴': '1101', '┼': '1111',
  '━': '0202', '┃': '2020', '┏': '0220', '┓': '0022', '┗': '2200', '┛': '2002', '┣': '2220', '┫': '2022', '┳': '0222', '┻': '2202', '╋': '2222',
  '═': '0303', '║': '3030', '╔': '0330', '╗': '0033', '╚': '3300', '╝': '3003', '╠': '3330', '╣': '3033', '╦': '0333', '╩': '3303', '╬': '3333',
  '╴': '0001', '╵': '1000', '╶': '0100', '╷': '0010', '╸': '0002', '╹': '2000', '╺': '0200', '╻': '0020',
  '╭': 'a0110', '╮': 'a0011', '╰': 'a1100', '╯': 'a1001',
};
const UP = 3, RIGHT = 12, DOWN = 48, LEFT = 192, CORNER = 256, UPRIGHT = UP | DOWN, ACROSS = LEFT | RIGHT, THICK = 0xaa;
for (const ch in ARMS) { const [u, r, d, l] = ARMS[ch].slice(-4); ARMS[ch] = u | (r << 2) | (d << 4) | (l << 6) | (ARMS[ch][0] === 'a' ? CORNER : 0); }
const post = (cell) => cell && (cell.arms & THICK & UPRIGHT) && !(cell.arms & ACROSS) && cell.ch !== '║';   // ┃ ╹ ╻: an accent, or a scrollbar's thumb

// A box line drawn as in a terminal: one character, by itself.
function lines(arms, x0, y0, x1, y1) {
  const cx = Math.floor((x0 + x1) / 2) + (THIN % 2) / 2, cy = Math.floor((y0 + y1) / 2) + (THIN % 2) / 2, [u, r, d, l] = [0, 2, 4, 6].map((n) => (arms >> n) & 3);
  g.beginPath();
  g.lineWidth = THIN;
  if (arms & CORNER) {
    const size = Math.min(x1 - cx, cx - x0, y1 - cy, cy - y0);
    g.moveTo(cx, u ? y0 : y1);
    g.lineTo(cx, u ? cy - size : cy + size);
    g.arcTo(cx, cy, r ? cx + size : cx - size, cy, size);
    g.lineTo(r ? x1 : x0, cy);
    return g.stroke();
  }
  const weight = Math.max(u, r, d, l), gap = weight === 3 ? Math.max(1.5, ratio) * 1.5 : 0;
  if (weight === 2) g.lineWidth = THIN * 2 + (THIN % 2);
  for (const off of gap ? [-gap, gap] : [0]) {
    if (gap && (u || d) && (r || l)) {   // a double corner: the outer line turns outside, the inner one inside
      const sx = r ? 1 : -1, sy = d ? 1 : -1, x = cx + off * sx, y = cy + off * sy;
      g.moveTo(sx > 0 ? x1 : x0, y); g.lineTo(x, y); g.lineTo(x, sy > 0 ? y1 : y0);
      continue;
    }
    const over = r || l ? g.lineWidth / 2 : 0;
    if (u) { g.moveTo(cx + off, y0); g.lineTo(cx + off, cy + over); }
    if (d) { g.moveTo(cx + off, y1); g.lineTo(cx + off, cy - over); }
    if (l) { g.moveTo(x0, cy + off); g.lineTo(cx, cy + off); }
    if (r) { g.moveTo(x1, cy + off); g.lineTo(cx, cy + off); }
  }
  g.stroke();
}
const QUARTERS = { 0x96: 4, 0x97: 8, 0x98: 1, 0x99: 13, 0x9a: 9, 0x9b: 7, 0x9c: 11, 0x9d: 2, 0x9e: 6, 0x9f: 14 };
function block(code, x0, y0, x1, y1) {
  const n = code - 0x2500, w = x1 - x0, h = y1 - y0, fill = (x, y, a, b) => g.fillRect(x, y, a, b);
  if (n === 0x80) fill(x0, y0, w, Math.round(h / 2));
  else if (n <= 0x88) { const part = Math.round(h * (n - 0x80) / 8); fill(x0, y1 - part, w, part); }
  else if (n <= 0x8f) fill(x0, y0, Math.max(1, Math.round(w * (0x90 - n) / 8)), h);
  else if (n === 0x90) fill(x0 + Math.round(w / 2), y0, w - Math.round(w / 2), h);
  else if (n <= 0x93) { const before = g.globalAlpha; g.globalAlpha = before * (n - 0x90) / 4; fill(x0, y0, w, h); g.globalAlpha = before; }
  else if (n === 0x94) fill(x0, y0, w, Math.round(h / 8));
  else if (n === 0x95) fill(x1 - Math.round(w / 8), y0, Math.round(w / 8), h);
  else for (let q = 0; q < 4; q++) if (QUARTERS[n] & (1 << q)) {
    const mx = x0 + Math.round(w / 2), my = y0 + Math.round(h / 2);
    fill(q % 2 ? mx : x0, q > 1 ? my : y0, q % 2 ? x1 - mx : mx - x0, q > 1 ? y1 - my : my - y0);
  }
}
function braille(code, x0, y0, x1, y1) {
  const w = x1 - x0, h = y1 - y0, size = Math.min(w / 2, h / 4) * 0.34;
  g.beginPath();
  for (let d = 0; d < 8; d++) if ((code - 0x2800) & (1 << d)) {
    const x = x0 + w * (d > 2 && d !== 6 ? 0.75 : 0.25), y = y0 + h * (0.125 + (d < 6 ? d % 3 : 3) * 0.25);
    g.moveTo(x + size, y);
    g.arc(x, y, size, 0, 7);
  }
  g.fill();
}

// Signs. No font has them all, and every fallback font has them in another size. So they are drawn here: on the middle of the
// letters, a full and a hollow one with the same outline, and as large beside the letters as in a terminal. 1 is the height
// of a capital letter.
let pen = 1, thin = 1, half = 0, edge = 0;   // a sign's line in dots, and that of an outline; what puts its lines, and its edges, on whole dots
const snap = (n) => Math.round(n + edge) - edge, reach = (r, u) => Math.max(1, Math.round(r * u - half) + half);
const path = (...p) => (x, y, u) => { for (let i = 0; i < p.length; i += 2) g[i ? 'lineTo' : 'moveTo'](x + snap(p[i] * u), y + snap(p[i + 1] * u)); };
const closed = (...p) => { const draw = path(...p); return (x, y, u) => { draw(x, y, u); g.closePath(); }; };
const arc = (r, from = 0, to = 2 * Math.PI, inner = 0) => (x, y, u) => { const n = reach(r, u) - inner * thin / 2; g.moveTo(x + Math.cos(from) * n, y + Math.sin(from) * n); g.arc(x, y, n, from, to); };
const gem = (r, inner = 0) => (x, y, u) => { const n = reach(r, u) - inner * thin * 0.71; g.moveTo(x, y - n); g.lineTo(x + n, y); g.lineTo(x, y + n); g.lineTo(x - n, y); g.closePath(); };
const fill = (...parts) => (x, y, u) => { edge = half; g.beginPath(); for (const part of parts) part(x, y, u); g.fill('evenodd'); };
const stroke = (...parts) => (x, y, u) => { edge = half - (pen % 2) / 2; g.beginPath(); for (const part of parts) part(x, y, u); g.lineWidth = pen; g.lineJoin = g.lineCap = 'round'; g.stroke(); g.lineJoin = 'miter'; g.lineCap = 'butt'; };
const lined = (n, ...parts) => { const draw = stroke(...parts); return (x, y, u) => { const was = pen; pen = n ? Math.max(pen, n * u) : thin; draw(x, y, u); pen = was; }; }, outline = (...parts) => lined(0, ...parts);
const both = (...parts) => (x, y, u) => { for (const part of parts) part(x, y, u); };
const star = (points, outer, inner) => closed(...Array.from({ length: points * 2 }, (_, i) => { const r = i % 2 ? inner : outer, a = Math.PI * i / points - Math.PI / 2; return [r * Math.cos(a), r * Math.sin(a)]; }).flat());
const square = (x, y = x) => closed(-x, -y, x, -y, x, y, -x, y), spot = (px, py, r) => (x, y, u) => { g.moveTo(x + (px + r) * u, y + py * u); g.arc(x + px * u, y + py * u, r * u, 0, 7); };
const DOT = 0.4, GEM = 0.46, RING = outline(arc(DOT, 0, 2 * Math.PI, 1)), DISC = fill(arc(DOT)), GEMS = [fill(gem(GEM)), outline(gem(GEM, 1))];
const CROSS = lined(0.15, path(-0.3, -0.3, 0.3, 0.3), path(0.3, -0.3, -0.3, 0.3)), BALLOT = lined(0.15, path(-0.27, -0.33, 0.27, 0.38), path(0.33, -0.4, -0.3, 0.4)), TICK = lined(0.12, path(-0.34, 0.03, -0.11, 0.28, 0.34, -0.3));
const POSTS = stroke(path(-0.15, -0.52, -0.15, 0.52), path(0.15, -0.52, 0.15, 0.52)), ENTER = stroke(path(0.32, -0.34, 0.32, 0.12, -0.32, 0.12), path(-0.1, -0.1, -0.32, 0.12, -0.1, 0.34)), PAUSE = fill(square(0.24, 0.42), square(0.08, 0.42));
const SIGNS = {
  '●': DISC, '⬤': DISC, '○': RING, '◯': RING, '•': fill(arc(0.23)), '∙': fill(arc(0.14)), '◦': outline(arc(0.24, 0, 2 * Math.PI, 1)),
  '◎': both(RING, fill(arc(0.2))), '◉': both(RING, fill(arc(0.32))), '⊙': both(RING, fill(arc(0.14))), '⛔': fill(arc(0.56), square(0.34, 0.1)),
  '◐': both(RING, fill(arc(DOT, Math.PI / 2, Math.PI * 1.5))), '◑': both(RING, fill(arc(DOT, -Math.PI / 2, Math.PI / 2))), '◒': both(RING, fill(arc(DOT, 0, Math.PI))), '◓': both(RING, fill(arc(DOT, Math.PI, Math.PI * 2))),
  '◌': fill(...Array.from({ length: 10 }, (_, i) => spot(0.44 * Math.cos(Math.PI * i / 5), 0.44 * Math.sin(Math.PI * i / 5), 0.055))),
  '◷': both(RING, outline(path(0, -0.3, 0, 0, 0.27, 0))), '⏱': both(outline(arc(0.48, 0, 2 * Math.PI, 1)), outline(path(0, -0.26, 0, 0), path(-0.15, -0.68, 0.15, -0.68))), '⏳': outline(path(-0.32, -0.5, 0.32, -0.5), path(-0.32, 0.5, 0.32, 0.5), closed(-0.25, -0.5, 0.25, -0.5, -0.25, 0.5, 0.25, 0.5)),
  '◆': GEMS[0], '⬥': GEMS[0], '◇': GEMS[1], '⬦': outline(gem(0.34, 1)), '◈': both(GEMS[1], fill(gem(0.19))), '◊': outline(closed(0, -0.5, 0.3, 0, 0, 0.5, -0.3, 0)),
  '▲': fill(closed(0, -0.5, 0.54, 0.46, -0.54, 0.46)), '▼': fill(closed(0, 0.5, 0.54, -0.46, -0.54, -0.46)), '△': outline(closed(0, -0.4, 0.45, 0.4, -0.45, 0.4)), '▽': outline(closed(0, 0.4, 0.45, -0.4, -0.45, -0.4)),
  '▶': fill(closed(0.5, 0, -0.44, 0.52, -0.44, -0.52)), '◀': fill(closed(-0.5, 0, 0.44, 0.52, 0.44, -0.52)), '►': fill(closed(0.5, 0, -0.44, 0.4, -0.44, -0.4)), '◄': fill(closed(-0.5, 0, 0.44, 0.4, 0.44, -0.4)),
  '▸': fill(closed(0.33, 0, -0.29, 0.34, -0.29, -0.34)), '◂': fill(closed(-0.33, 0, 0.29, 0.34, 0.29, -0.34)), '▴': fill(closed(0, -0.33, 0.34, 0.29, -0.34, 0.29)), '▾': fill(closed(0, 0.33, 0.34, -0.29, -0.34, -0.29)),
  '■': fill(square(0.46)), '⏹': fill(square(0.4)), '□': outline(square(0.42)), '▢': outline(square(0.42)), '▣': both(outline(square(0.42)), fill(square(0.22))), '▪': fill(square(0.3)), '▫': outline(square(0.26)), '▮': fill(square(0.26, 0.52)), '▯': outline(square(0.22, 0.48)),
  '⬡': outline(closed(0, -0.52, 0.46, -0.26, 0.46, 0.26, 0, 0.52, -0.46, 0.26, -0.46, -0.26)), '⬢': fill(closed(0, -0.56, 0.49, -0.28, 0.49, 0.28, 0, 0.56, -0.49, 0.28, -0.49, -0.28)),
  '✓': TICK, '✔': lined(0.17, path(-0.34, 0.03, -0.11, 0.28, 0.34, -0.3)), '✗': BALLOT, '✘': BALLOT, '✕': CROSS, '✖': CROSS, '✦': fill(star(4, 0.5, 0.2)), '✧': outline(star(4, 0.44, 0.18)), '★': fill(star(5, 0.56, 0.23)), '☆': outline(star(5, 0.5, 0.21)),
  '→': stroke(path(-0.35, 0, 0.35, 0), path(0.1, -0.25, 0.35, 0, 0.1, 0.25)), '←': stroke(path(0.35, 0, -0.35, 0), path(-0.1, -0.25, -0.35, 0, -0.1, 0.25)),
  '↑': stroke(path(0, 0.43, 0, -0.43), path(-0.25, -0.18, 0, -0.43, 0.25, -0.18)), '↓': stroke(path(0, -0.43, 0, 0.43), path(-0.25, 0.18, 0, 0.43, 0.25, 0.18)),
  '↔': stroke(path(-0.36, 0, 0.36, 0), path(-0.16, -0.2, -0.36, 0, -0.16, 0.2), path(0.16, -0.2, 0.36, 0, 0.16, 0.2)), '↕': stroke(path(0, -0.45, 0, 0.45), path(-0.2, -0.25, 0, -0.45, 0.2, -0.25), path(-0.2, 0.25, 0, 0.45, 0.2, 0.25)),
  '⇄': stroke(path(-0.35, -0.2, 0.35, -0.2), path(0.17, -0.38, 0.35, -0.2, 0.17, -0.02), path(0.35, 0.2, -0.35, 0.2), path(-0.17, 0.02, -0.35, 0.2, -0.17, 0.38)), '↵': ENTER, '⏎': ENTER,
  '↳': stroke(path(-0.27, -0.42, -0.27, 0.12, 0.3, 0.12), path(0.08, -0.1, 0.3, 0.12, 0.08, 0.34)), '⇥': stroke(path(-0.35, 0, 0.26, 0), path(0.05, -0.2, 0.26, 0, 0.05, 0.2), path(0.36, -0.24, 0.36, 0.24)), '⚡': fill(closed(0.14, -0.66, -0.4, 0.09, -0.05, 0.09, -0.14, 0.66, 0.4, -0.11, 0.05, -0.11)),
  '⚠': both(outline(closed(0, -0.46, 0.52, 0.44, -0.52, 0.44), path(0, -0.12, 0, 0.13)), fill(spot(0, 0.3, 0.06))), '⌘': outline(...[[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy], i) => (x, y, u) => { const a = snap(0.17 * u), r = 0.16 * u; g.moveTo(x + sx * a, y + sy * (a + r)); g.arc(x + sx * (a + r), y + sy * (a + r), r, sx > 0 ? Math.PI : 0, [0.5, 0.5, 1.5, 1.5][i] * Math.PI, sx * sy > 0); }), path(-0.17, -0.33, -0.17, 0.33), path(0.17, -0.33, 0.17, 0.33), path(-0.33, -0.17, 0.33, -0.17), path(-0.33, 0.17, 0.33, 0.17)),
  '⌕': stroke((x, y, u) => { g.moveTo(x + 0.28 * u, y - 0.08 * u); g.arc(x + 0.06 * u, y - 0.08 * u, 0.22 * u, 0, 7); }, (x, y, u) => { g.moveTo(x - 0.1 * u, y + 0.08 * u); g.lineTo(x - 0.3 * u, y + 0.28 * u); }), '‖': POSTS, '║': POSTS, '⏸': PAUSE,
};
const BROAD = new Set('●⬤○◯◎◉⊙◐◑◒◓◌◷◆⬥◇◈⬡⬢▲▼△▽▶◀►◄■□▢▣★☆⚠⌘');   // wider than a cell: in a terminal they reach into the blank after them
function sign(cell, c, y0, open) {
  const broad = BROAD.has(cell.ch), u = broad && !open ? wide * 0.9 : CAP, x = broad && open ? at(c) + Math.round(0.54 * u) : at(c) + (Math.round(cell.w * wide) >> 1);
  thin = Math.max(1, Math.round(CAP * 0.1));
  pen = Math.max(1, Math.round(CAP * (cell.bold ? 0.17 : 0.1)));
  half = (thin % 2) / 2;
  g.strokeStyle = g.fillStyle = css(cell.look.ink);
  SIGNS[cell.ch](x + half, y0 + TEXT + half, u);
}

// -- what a row shows ------------------------------------------------------------------------------------------------

// A row is looked at by itself. `base` is the surface under each cell; SPLIT where a box's line runs across, whose halves
// belong to the rows above and below (`fill` is the colour that the TUI gave it, `outer` the side that lies outside a box); SIDES where a line runs down, whose halves belong to the cells beside it. `boxes` are the
// labels, highlights and tinted blocks on the surface, `meters` the bars, `done` marks the cells that those have drawn.
const SPLIT = -2, SIDES = -3, NONE = -1;
/** How wide a letter or a word is in the app's font. Figures are all equally wide, so that a number that counts does not shake. */
function advance(look, ch) {
  const known = look.advances ??= new Map();
  let n = known.get(ch);
  if (n === undefined) {
    if (known.size > 4000) known.clear();
    g.font = look.sans;
    known.set(ch, n = g.measureText(ch >= '0' && ch <= '9' ? '0' : ch).width);
  }
  return n;
}
const flows = (cell, done, code) => done === 2 || !done && !code && (cell.kind === LETTER || cell.kind === SIGN || cell.kind === GLYPH || cell.ch === '▏' || cell.w === 0) && !cell.arms;
const FIGURE = /^[-+−$~≈<>]{0,2}\d[\d.,:/]*\s?([%a-zA-Z]{0,3})$/;
/**
 * Gives the words of a row their places. Words with one blank between them follow each other as in any text. Two blanks or a
 * line begin a new piece, which keeps the place that the TUI gave it: its beginning, its end for a column of numbers and for
 * what stands at the right edge, or its middle in a button.
 */
function arrange(plan, raw, above, below) {
  const { line, done, boxes, code } = plan, places = plan.places = new Float64Array(cols + 1);
  for (let c = 0; c <= cols; c++) places[c] = c * wide;
  plan.caps = [];
  for (let c = 1; c < raw; c++) code[c] = line[c].look.code && (code[c - 1] || (line[c - 1].arms & UPRIGHT)) ? 1 : 0;   // code stands beside a line; other things may have its colour
  if (raw) for (const found of textOf(line).matchAll(/\[[\w+/↵←→↑↓]{1,8}\](?=\s|·|$)/g)) {
    const a = found.index, b = a + found[0].length;
    if (line.length === cols && line[a]?.ch === '[' && line[b - 1]?.ch === ']' && flows(line[a], done[a], code[a]) && line[a - 1]?.kind !== LETTER && !/^\[[a-z]{2,}\]$/.test(found[0])) plan.caps.push({ a, b });
  }
  // A label with blanks of its own is a button: it stands by itself.
  const walls = new Set(boxes.filter((box) => box.label && (line[box.a].kind === BLANK || line[box.b - 1].kind === BLANK)).flatMap(({ a, b }) => [a, b]));
  const hidden = new Set(plan.caps.flatMap(({ a, b }) => [a, b - 1]));
  for (let c = 0; c < raw; c++) {
    if (!flows(line[c], done[c], code[c])) continue;
    let e = c + 1;
    const joined = (n) => {   // blanks between words of one text; around a dot that parts two of them there may be more
      let to = n;
      while (to < raw && line[to].kind === BLANK && !done[to] && !walls.has(to)) to++;
      return to > n && to < raw && !walls.has(to) && flows(line[to], done[to], code[to]) && ((to - n < 2 && !(line[to].look.ink !== line[n - 1].look.ink && [above?.line, below].some((row) => row && row[to].kind !== BLANK && row[to - 1].kind === BLANK && row[to - 2]?.kind === BLANK && row[to].look.ink === line[to].look.ink))) || (to - n < 4 && (line[to].ch === '·' || line[n - 1].ch === '·'))) ? to : 0;
    };
    while (e < raw && !walls.has(e) && (flows(line[e], done[e], code[e]) || joined(e))) e = joined(e) || e + 1;
    const widths = [];
    let whole = 0;
    for (let i = c; i < e; i++) {
      const cell = line[i], { look } = cell, turn = cell.kind === BLANK && line[i - 1].look.fill !== line[i + 1]?.look.fill;
      const n = hidden.has(i) ? wide * 0.6 : cell.ch === '▏' ? wide * 0.35 : cell.w === 0 ? 0 : cell.kind === BLANK ? line[i + 1]?.kind === BLANK || line[i - 1].kind === BLANK ? wide * 0.5 : Math.max(advance(look, ' '), wide * (turn ? 0.95 : line[i - 1].kind === SIGN || line[i - 1].kind === GLYPH ? 0.8 : 0.5)) : cell.kind === LETTER ? advance(look, cell.ch) : done[i] ? wide * 1.1 : cell.w * wide;
      widths.push(n);
    }
    for (let i = c + 1; i < e; i++) {   // some letters stand closer together than they are wide alone
      const { look, ch } = line[i], before = line[i - 1], word = (cell) => cell.kind === LETTER && !(cell.ch >= '0' && cell.ch <= '9');
      if (before.look === look && word(before) && word(line[i]) && !hidden.has(i - 1) && !hidden.has(i)) widths[i - 1 - c] += advance(look, before.ch + ch) - advance(look, before.ch) - advance(look, ch);
    }
    for (const n of widths) whole += n;
    let before = c, after = e;
    while (before > 0 && line[before - 1].kind === BLANK && !done[before - 1]) before--;
    while (after < raw && line[after].kind === BLANK && !done[after]) after++;
    const block = boxes.find((one) => !one.label && one.a <= c && one.b >= e), room = (Math.min(e + 1, Math.max(after - 0.5, e), block?.b ?? cols) - c) * wide, size = Math.min(1, room / whole), box = boxes.find((one) => one.label && one.a <= c && one.b >= e);
    whole *= size;
    const text = textOf(line.slice(c, e)), edge = after === raw || (line[after].arms & UPRIGHT) || line[after].look.fill !== line[e - 1].look.fill;
    let x = c * wide;
    const lead = box ? c - box.a : 0, trail = box ? box.b - e : 0;
    const same = (row) => box && row && row[box.a].look.fill === line[c].look.fill && row[box.b - 1].look.fill === line[c].look.fill && row[box.a - 1]?.look.fill !== line[c].look.fill && row[box.b]?.look.fill !== line[c].look.fill;   // labels below each other begin below each other
    if (box ? lead && trail && Math.abs(lead - trail) < 2 && !same(above?.line) && !same(below) : plan.first && after - e > 1 && c - before > 1) x = box ? ((box.a + box.b) * wide - whole) / 2 : ((c + e) * wide - whole) / 2;   // the open tab does not move its word
    else if (!box && c - before > 1 && (FIGURE.test(text) || (edge && after - e < 4 && c - before > 7))) x = e * wide - whole;
    else if (!box && c - before > 2 && above?.line[c].kind !== BLANK && above?.line[c - 1]?.kind === BLANK && (above.line[c - 2]?.kind !== BLANK || above.snaps.has(c)) && Math.abs(above.places[c] - x) < 3 * wide && above.places[c] > places[before]) { x = above.places[c]; plan.snaps.add(c); }   // the next line of a text begins below its first word
    else if (c && walls.has(c) && line[c - 1].kind === BLANK) x += 0.6 * wide;
    for (let i = c - 1; i >= before && places[i] > x; i--) places[i] = x;   // the blanks before a text that moved to the left
    for (let i = c; i < e; i++) { places[i] = x; x += widths[i - c] * size; }
    for (let i = e; i <= cols && (i === e || places[i] < x); i++) places[i] = x;
    if (size < 1) (plan.tight ??= []).push({ a: c, b: e, size });
    c = e - 1;
  }
  return plan;
}
const surface = (look) => look.kind === SURFACE || look.kind === TOP;
const across = (cell) => (cell.arms & ACROSS) && !(cell.arms & UPRIGHT);

function study(line, raw, first = false, above = null, below = null) {
  const base = new Int32Array(cols), plan = { line, raw, base, fill: new Int32Array(cols), outer: new Int8Array(cols), boxes: [], meters: [], done: new Uint8Array(cols), code: new Uint8Array(cols), snaps: new Set(), first };
  for (let c = raw; c < cols; c++) base[c] = line[c].look.back;
  for (let c = 0; c < raw; c++) if (line[c].kind === BLOCK || line[c].ch === '─') c = meter(plan, c);
  for (let c = 0, a = 0; c <= raw; c++) {
    if (c < raw && (plan.done[c] || !cuts(line, c))) continue;
    if (c > a) segment(plan, a, c);
    if (c < raw) base[c] = SIDES;
    a = c + 1;
  }
  return arrange(plan, raw, raw ? above : null, raw ? below : null);
}
// Lines that run down cut a row into pieces. ┃ does so only where it stands between two surfaces, not as the accent on one.
function cuts(line, c) {
  const cell = line[c];
  if (!(cell.arms & UPRIGHT) || cell.ch === '║' || (cell.inverse && !cell.look.marked)) return false;
  const other = (cell2) => cell2 && !(cell2.arms & UPRIGHT) && cell2.look.fill !== cell.look.fill;
  return !post(cell) || other(line[c - 1]) || other(line[c + 1]);
}

// The TUI's bars: ██████▌───── with a mark ┃ and the band ▓ or ░ before it, ██████▌░░░░, or ████ in the two colours of a diff. A single ▆
// before a percentage is a small gauge.
function meter(plan, c) {
  const { line } = plan, first = line[c], faded = first.look.back === theme.first[1], diff = theme.diff.includes(first.look.front);
  if (first.code > 0x2580 && first.code <= 0x2588 && line[c + 1]?.ch === ' ' && line[c + 2]?.code > 47 && line[c + 2].code < 58 && /^\d*%/.test(textOf(line.slice(c + 2, c + 6)))) {
    plan.meters.push({ gauge: first.code - 0x2580, a: c, b: c + 1, ink: first.look.ink });
    plan.done[c] = 2;   // it goes with the words beside it
    return c;
  }
  const bar = { a: c, b: c, full: 0, ink: 0, turn: -1, before: 0, mark: -1, from: -1, to: -1 };
  let open = true, track = false, shade = -1, e = c;
  for (; e < cols; e++) {
    const { ch, code, look } = line[e], part = code - 0x2588;
    if (open && part >= 0 && part < 8 && theme.diff.includes(look.front) === diff) { if (diff && e > c && look.ink !== bar.ink) { bar.turn = e; bar.before = bar.ink; } bar.full = e - c + 1 - part / 8; bar.ink = look.ink; if (part) open = false; }
    else if (open && ch === '▓') { bar.full = e - c + 1; bar.ink = look.ink; if (bar.from < 0) bar.from = e; bar.to = e + 1; }
    else if (ch === '░') { track = true; open = false; if (shade < 0) shade = e; }
    else if (ch === '─' && (look.front === theme.track || (faded && e > c))) { track = true; open = false; }
    else if (ch === '┃' && e > c && line[e + 1]?.look.back === first.look.back) { bar.mark = e; track = true; if (open) bar.full = e - c + 1; else if (shade >= 0) { bar.from = shade; bar.to = e; } }
    else break;
  }
  if (e - c < 4 || !(track || diff || first.look.back === theme.slot)) return c;
  bar.b = e;
  plan.meters.push(bar);
  plan.done.fill(1, c, e);
  return e - 1;
}

function segment({ line, base, fill, outer, boxes, done }, a, b) {
  let first = null, last = null, lowest = null, same = true, run = 0;
  for (let c = a; c < b; c++) {
    if (done[c]) continue;
    const { look } = line[c];
    if (across(line[c])) run++;
    first ??= look;
    last = look;
    if (look.fill !== first.fill) same = false;
    if (surface(look) && (!lowest || look.rank < lowest.rank)) lowest = look;
  }
  if (!first) return void base.fill(theme.ground, a, b);
  // The line of a box, with whatever is written into it, or a line all the way across.
  const opens = a > 0 && (line[a - 1].arms & RIGHT), closes = b < cols && (line[b].arms & LEFT), starts = across(line[a]), ends = across(line[b - 1]);
  if (run === b - a ? run > 2 || opens || closes : run && (opens && closes ? starts || ends : (opens && b === cols || closes && !a) && starts && ends)) {
    const own = line[starts ? a : b - 1].look.fill, turn = opens ? line[a - 1].arms : closes ? line[b].arms : UPRIGHT;
    base.fill(SPLIT, a, b);
    fill.fill(own, a, b);
    outer.fill(turn & UP ? turn & DOWN ? 0 : 1 : -1, a, b);
    for (let c = a; c < b; c++) if (line[c].look.fill !== own && !line[c].look.kind) base[c] = line[c].look.fill;
    return labels(line, done, a, b, a, b, own, boxes);
  }
  // The list at the left is one plain surface: no strips of another shade.
  const list = a === 0 && b < cols / 2 && veil < 0, side = (fill) => (list && fill === theme.side[0] ? theme.side[1] : fill);
  if (same && (surface(first) || !first.kind)) return void base.fill(list && theme === THEMES[0] && first.kind === SURFACE ? theme.ground : side(first.fill), a, b);
  // The surface is what lies around everything else: at one of the ends, else the lowest one, else the ground.
  let under = surface(first) ? first : null;
  if (surface(last) && (!under || last.rank < under.rank)) under = last;
  const lies = (under ?? lowest)?.fill ?? theme.ground, ground = side(lies), plain = (fill) => fill === ground || fill === lies;
  for (let c = a; c < b;) {
    const { fill: own, kind } = line[c].look;
    if (own === theme.shadow && line[c].kind === BLANK) { base[c] = ground; c++; continue; }   // a box has its own edge here and needs no shade beside it
    if (done[c] || plain(own) || !kind) { base[c] = done[c] || kind ? ground : own; c++; continue; }   // an unknown colour stays a plain square
    let e = c + 1, body = null, most = 0;
    for (let i = e; i < b && (done[i] || (line[i].look.kind && !plain(line[i].look.fill))); i++) if (!done[i]) e = i + 1;   // a highlight runs on under a bar
    base.fill(ground, c, e);
    for (let i = c, j; i < e; i = j) {   // the widest surface or highlight carries the labels beside it
      const { look } = line[i];
      for (j = i + 1; j < e && line[j].look.fill === look.fill;) j++;
      if (done[i]) continue;
      if (j - i > most && (look.kind === LABEL ? i === a && post(line[a - 1]) : j - i > 8 || look.kind === SELECT)) { body = look; most = j - i; }
    }
    // Between two lines it reaches them: the message box. The strip under a dialog's title is the dialog's own colour.
    if (body && surface(body) && c - a < 2 && b - e < 2 && a > 0 && b < cols) {
      const all = body.kind === TOP ? ground : body.fill;
      base.fill(all, a, b);
      return labels(line, done, c, e, a, b, body.fill, boxes);
    }
    if (body) boxes.push({ a: c, b: e, fill: body.fill === theme.field[0] ? theme.field[1] : body.fill, label: false, low: surface(body) && body.fill !== theme.field[0] && c > a && e < b, start: c === a, end: e === b, accent: c === a && post(line[a - 1]) });
    labels(line, done, c, e, a, b, body?.fill ?? ground, boxes);
    c = e;
  }
}
function labels(line, done, from, to, a, b, body, boxes) {
  const blank = (c) => line[c].kind === BLANK, room = (own, next) => (blank(own) ? -1 : blank(next) ? 1 : 0);   // to the blank beside it; between two letters only a little
  for (let c = from, before = null, e; c < to; c = e) {
    const { fill, kind } = line[c].look;
    for (e = c + 1; e < to && line[e].look.fill === fill && !done[e];) e++;
    if (fill === body || !kind || done[c]) { before = null; continue; }
    if (line[c].look.back === theme.chip[0] && !blank(e - 1) && line[e]?.kind === LETTER && line[e].look.fill === body) { before = null; continue; }   // the first letters of a word are no chip
    // One without a space of its own at an end gets a little of the blank beside it; one with a space leaves a little to the text beside it.
    const box = { a: c, b: e, fill, label: true, start: before || c === a || (blank(c) && blank(c - 1)) ? 0 : room(c, c - 1), end: e === b || (blank(e - 1) && blank(e)) ? 0 : room(e - 1, e), left: before, right: null, close: before && !blank(c) && blank(c - 1) };   // close: its first letter stands at its edge
    if (before) { before.right = box; before.end = 0; }
    boxes.push(before = box);
  }
}
const boxed = (r, box) => plans[r]?.boxes.some((other) => !other.label && other.a === box.a && other.b === box.b && other.fill === box.fill);
// Whether the rows beside it would look different: they use a row's surfaces, lines and blocks, never its letters.
function alike(one, two) {
  if (one.raw !== two.raw || one.boxes.length !== two.boxes.length) return false;
  for (let c = 0; c < cols; c++) if (one.base[c] !== two.base[c] || one.line[c].arms !== two.line[c].arms || (one.line[c].arms && one.line[c].look !== two.line[c].look)) return false;
  return one.boxes.every((box, i) => box.a === two.boxes[i].a && box.b === two.boxes[i].b && box.fill === two.boxes[i].fill && box.label === two.boxes[i].label);
}

// -- painting a row --------------------------------------------------------------------------------------------------

const under = (r, c) => plans[r]?.base[c] ?? NONE;   // below zero: no colour of its own
// The colour of a cell; for one with a line, the colour that the TUI gave it.
const near = (r, c, other) => { const n = under(r, c); return n >= 0 ? n : n === NONE ? (r >= rows && veil >= 0 ? veil : other) : n === SPLIT ? plans[r].fill[c] : plans[r].line[c].look.fill; };
// The same for the cell beside a line. A line behind a dialog ends at the dialog's edge: nothing of that shows on its side.
const beyond = (r, c, own) => (own === veil && under(r, c) === SIDES ? own : near(r, c, own));
// Two lines side by side, the edge of a box and the one between two panes: the gap has one colour, that of the lower surface.
const gap = (r, c, other) => { const own = plans[r].line[c].look, beside = plans[r].line[other]?.look; return under(r, other) === SIDES && beside.rank < own.rank ? beside.fill : own.fill; };
// Outside a box the colour of its line goes on. A dialog has its inner colour on the border: there it is what lies behind it.
const outside = (own, inner, behind) => (own === inner ? behind : own);
/** The upper (dy -1) or lower half of a cell with a line across. dx: the side of a line that comes from there. */
function part(r, c, dy, dx) {
  const { fill, outer } = plans[r], own = fill[c], next = r + dy, n = under(next, c);
  if (outer[c] === dy && own !== near(r - dy, c, own)) return own;
  if (n >= 0 || n === NONE) return n >= 0 ? n : outer[c] === dy ? near(next, c, own) : own;
  const other = plans[next], { arms, look } = other.line[c];
  if (n === SPLIT) return other.outer[c] === -dy ? outside(other.fill[c], near(next + dy, c, own), own) : other.fill[c];
  if (arms & (dy < 0 ? DOWN : UP)) return under(next, c + dx) >= 0 ? under(next, c + dx) : gap(next, c, c + dx);
  const beside = under(next, c + (arms & RIGHT ? -1 : 1));   // the corner of a line on a surface, not of a box: the surface goes on around it
  return beside === look.fill ? beside : outside(look.fill, near(next + dy, c + (arms & RIGHT ? 1 : -1), own), own);
}
/** The colours beside a line that turns or runs down: above left, above right, below left, below right of its middle. */
function quarters(r, c) {
  const { arms, look: { fill } } = plans[r].line[c], q = [];
  let inner = NONE;
  for (let i = 0; i < 4; i++) {
    const dy = i < 2 ? -1 : 1, dx = i % 2 ? 1 : -1;
    if (arms & (i < 2 ? UP : DOWN) && arms & (i % 2 ? RIGHT : LEFT)) q[i] = inner = beyond(r + dy, c + dx, fill);
  }
  for (let i = 0; i < 4; i++) {
    if (q[i] !== undefined) continue;
    const dy = i < 2 ? -1 : 1, dx = i % 2 ? 1 : -1, beside = under(r, c + dx) === SPLIT ? part(r, c + dx, dy, -dx) : under(r, c + dx) === SIDES && fill !== veil ? gap(r, c, c + dx) : beyond(r, c + dx, fill);
    q[i] = !(arms & ACROSS) ? beside : fill !== inner ? fill : arms & (i < 2 ? UP : DOWN) || under(r + dy, c) < 0 && under(r, c + dx) >= 0 ? beside : near(r + dy, c, fill);
  }
  return q;
}
function paintGround(r, y0, y1) {
  const { line, base } = plans[r], mid = y0 + MID + (THIN >> 1), corners = [];
  let x = 0, high = NONE, low = NONE;
  const go = (to, up, down) => {
    if (up === high && down === low) return;
    if (to > x) { if (high === low) rect(x, y0, to, y1, high); else { rect(x, y0, to, mid, high); rect(x, mid, to, y1, low); } }
    x = to; high = up; low = down;
  };
  for (let c = 0; c < cols; c++) {
    const n = base[c];
    if (n >= 0) go(left(c), n, n);
    else if (n === SPLIT) {
      go(left(c), part(r, c, -1, -1), part(r, c, 1, -1));
      if (under(r - 1, c) === SIDES || under(r + 1, c) === SIDES) go(lineX(c) + (THIN >> 1), part(r, c, -1, 1), part(r, c, 1, 1));   // a line meets this one here
    } else {
      const q = quarters(r, c);
      go(left(c), q[0], q[2]);
      go(lineX(c) + (THIN >> 1), q[1], q[3]);
      if (line[c].arms & CORNER) corners.push(c, q);
    }
  }
  go(left(cols), NONE - 1, NONE - 1);
  for (let i = 0; i < corners.length; i += 2) {   // what lies outside a round corner
    const c = corners[i], q = corners[i + 1], { arms } = line[c], up = arms & UP, right = arms & RIGHT, inside = q[(up ? 0 : 2) + (right ? 1 : 0)], outside = q[(up ? 2 : 0) + (right ? 0 : 1)];
    if (inside === outside) continue;
    const { x: cx, y: cy, size, sx, sy } = bend(line, c, y0);
    g.fillStyle = css(outside);
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + sx * size, cy); g.arcTo(cx, cy, cx, cy + sy * size, size); g.closePath(); g.fill();
  }
}
// Where a round corner turns. It may reach into the next cell as long as that holds its own line.
function bend(line, c, y0) {
  const { arms } = line[c], sx = arms & RIGHT ? 1 : -1, sy = arms & UP ? -1 : 1, x = lineX(c) + THIN / 2, y = y0 + MID + THIN / 2, next = line[c + sx];
  const room = Math.min(sx > 0 ? left(c + 1) - x : x - left(c), H / 2 - THIN);
  return { x, y, sx, sy, size: next && across(next) ? Math.min(dots(9), H / 2 - THIN) : room };
}

/** From where to where a label is drawn: it reaches a little into the blanks beside it. */
function reaches(box, places) {
  const gap = dots(1), pad = Math.round(wide * 0.55), room = (n) => Math.round(n * (n > 0 ? pad : gap));
  return [Math.round(places[box.a]) - room(box.start) + (box.left ? box.close ? -3 * gap : gap : 0), Math.round(places[box.b]) + room(box.end) - (box.right?.close ? 4 * gap : 0)];
}
function paintBoxes(r, y0, y1) {
  const { boxes } = plans[r], gap = dots(1);
  for (const box of boxes) {
    let [x0, x1] = box.label ? reaches(box, places) : [left(box.a), left(box.b)];
    if (box.label) {
      const size = dots(6), y = y0 + dots(1), end = y1 - dots(1);
      const l = box.left ? gap : size, e = box.right ? gap : size;
      round(x0, y, x1, end, box.fill, [l, e, e, l]);
      continue;
    }
    const up = boxed(r - 1, box), down = boxed(r + 1, box), size = dots(7);
    if (box.low && !up && !down) {   // one row by itself, code in a sentence: around its words, wherever they stand, and as high as the labels beside it
      const pad = Math.round(wide * 0.3), next = plans[r].line[box.b], inner = plans[r].line[box.a].kind === BLANK;
      round(Math.round(places[box.a]) - (inner ? 0 : pad), y0 + dots(1.5), Math.round(places[box.b]) + (next?.kind === BLANK || plans[r].line[box.b - 1].kind !== BLANK ? pad : 0), y1 - dots(1.5), box.fill, dots(4));
      continue;
    }
    if (box.accent) x0 = lineX(box.a - 1) + (THIN >> 1); else if (box.start) x0 += dots(2);
    if (box.end) x1 -= dots(2);
    const l = box.accent ? 0 : size;
    if (up && down) rect(x0, y0, x1, y1, box.fill); else round(x0, y0, x1, y1, box.fill, [up ? 0 : l, up ? 0 : size, down ? 0 : size, down ? 0 : l]);
  }
}

/** What is selected: one plain band behind the words, exactly as wide as they are. */
function paintMarks(r, y0, y1) {
  const { line } = plans[r];
  for (let c = 0, e; c < cols; c = e) {
    e = c + 1;
    if (!line[c].look.marked) continue;
    while (e < cols && line[e].look.marked) e++;
    rect(at(c), y0, at(e), y1, theme.marked);
  }
}

function paintMeters(r, y0) {
  const { meters, base } = plans[r], middle = y0 + TEXT;
  for (const bar of meters) {
    if (bar.gauge) {
      const w = dots(3.5), h = dots(10), x = at(bar.a) + ((Math.round(wide) - w) >> 1), y = middle - (h >> 1), full = Math.max(dots(1), Math.round(h * bar.gauge / 8));
      round(x, y, x + w, y + h, theme.groove, dots(1));
      round(x, y + h - full, x + w, y + h, bar.ink, dots(1));
      continue;
    }
    const h = dots(4.5), y = middle - (h >> 1), x0 = left(bar.a), x1 = left(bar.b), full = Math.round(bar.full * wide);
    round(x0, y, x1, y + h, theme.groove, h / 2);
    if (full) round(x0, y, x0 + full, y + h, bar.ink, Math.min(h, full) / 2);
    if (bar.turn >= 0) round(x0, y, left(bar.turn), y + h, bar.before, [h / 2, 0, 0, h / 2]);
    if (bar.from >= 0) { g.globalAlpha = 0.45; rect(left(bar.from), y, left(bar.to), y + h, bar.full * wide > left(bar.from) - x0 ? theme.groove : theme.thumb); g.globalAlpha = 1; }
    if (bar.mark < 0) continue;
    const w = dots(1.5), x = ((left(bar.mark) + left(bar.mark + 1)) >> 1) - (w >> 1), over = dots(2.5);
    rect(x - dots(1), y, x + w + dots(1), y + h, base[bar.a]);
    round(x, y - over, x + w, y + h + over, plans[r].line[bar.mark].look.ink, w / 2);
  }
}

function paintLines(r, y0, y1) {
  const { line, base, done, raw } = plans[r], above = plans[r - 1]?.line, below = plans[r + 1]?.line, y = y0 + MID;
  for (let c = 0; c < cols; c++) {
    const cell = line[c], { arms } = cell, { look } = cell;
    if (!arms || done[c]) continue;
    g.globalAlpha = cell.dim ? 0.62 : 1;
    if (c >= raw || (cell.inverse && !look.marked) || (arms & (arms >> 1) & 0x55) || (arms & THICK && arms & UPRIGHT && arms & ACROSS)) {   // nothing is known about it, or a double or heavy box
      if (cell.ch === '║' && c < raw && !(above?.[c].arms & DOWN) && !(below?.[c].arms & UP)) { sign(cell, c, y0, false); continue; }   // two bars by themselves are a sign
      g.strokeStyle = css(c >= raw ? look.front : cell.inverse ? look.ink : look.line);
      const shade = c < raw && !cell.inverse && (arms & (arms >> 1) & 0x55);   // large letters have double lines as their shadow
      if (shade) g.globalAlpha = 0.32;
      lines(shade ? arms & 0x55 : arms, left(c), y0, left(c + 1), y1);
      continue;
    }
    if (post(cell) || slider(cell)) { paintPost(cell, c, y0, y1, above?.[c], below?.[c]); continue; }
    if (across(cell)) {
      let e = c + 1;
      while (e < raw && line[e].arms === arms && line[e].look.line === look.line && line[e].dim === cell.dim && !done[e]) e++;
      let x0 = arms & LEFT ? left(c) : lineX(c), x1 = arms & RIGHT ? left(e) : lineX(e - 1) + THIN;
      const before = c > 0 && c <= raw ? line[c - 1] : null, after = e < raw ? line[e] : null, turn = (other) => other && other.arms && !across(other);
      if (arms & THICK && !turn(before) && !turn(after)) {   // the mark under the open tab
        const h = dots(2);
        rect(x0, y, x1, y + THIN, look.line);
        round(x0, y + (THIN >> 1) - (h >> 1), x1, y + (THIN >> 1) - (h >> 1) + h, look.ink, h / 2);
        c = e - 1;
        continue;
      }
      if (before?.arms & CORNER && before.arms & RIGHT) x0 = Math.ceil(lineX(c - 1) + THIN / 2 + bend(line, c - 1, y0).size);
      else if (before && before.arms & UPRIGHT && !(before.arms & ACROSS)) x0 = lineX(c - 1);   // up to the line that it meets
      if (after?.arms & CORNER && after.arms & LEFT) x1 = Math.floor(lineX(e) + THIN / 2 - bend(line, e, y0).size);
      else if (after && after.arms & UPRIGHT && !(after.arms & ACROSS)) x1 = lineX(e) + THIN;
      if (before?.kind === BLANK && c > 1 && places && places[c - 1] < (c - 1) * wide) x0 = Math.min(x0, at(c - 1) + Math.round(wide));   // up to the words before it
      if (after?.kind === SIGN) x1 -= dots(1);
      if (before?.kind === SIGN) x0 += dots(1);
      rect(x0, y, x1, y + THIN, arms & THICK ? calm(line, turn(before) ? c - 1 : e, turn(before) ? 1 : -1) : look.line);
      for (let i = c; i < e; i++) {   // a longer line that ends above or below runs on to this one
        const up = above?.[i], down = below?.[i], x = lineX(i);
        if (joins(up, DOWN) && joins(plans[r - 2]?.line[i], DOWN)) rect(x, y0, x + THIN, y, up.look.line);
        if (joins(down, UP) && joins(plans[r + 2]?.line[i], UP)) rect(x, y + THIN, x + THIN, y1, down.look.line);
      }
      c = e - 1;
      continue;
    }
    const x = lineX(c), ink = arms & CORNER ? calm(line, c, arms & RIGHT ? 1 : -1) : look.line;
    if (arms & CORNER) {
      const { x: cx, y: cy, sx, sy, size } = bend(line, c, y0), next = line[c + sx], open = next && next.kind === BLANK && base[c + sx] === SPLIT;
      const far = Math.max(size, sx > 0 ? left(c + 1) - cx : cx - left(c)) + (open ? wide / 2 : 0);
      g.strokeStyle = css(ink);
      g.lineWidth = THIN;
      g.beginPath(); g.moveTo(cx, sy < 0 ? y0 : y1); g.lineTo(cx, cy + sy * size); g.arcTo(cx, cy, cx + sx * size, cy, size); g.lineTo(cx + sx * far, cy); g.stroke();
      continue;
    }
    if (!(arms & ACROSS)) {
      const turn = look.front === theme.rail ? null : above?.[c].arms & CORNER ? above : below?.[c].arms & CORNER ? below : null;
      rect(x, arms & UP ? y0 : y, x + THIN, arms & DOWN ? y1 : y + THIN, turn ? calm(turn, c, turn[c].arms & RIGHT ? 1 : -1) : ink);
      continue;
    }
    if (arms & UP) rect(x, y0, x + THIN, y + THIN, ink);
    if (arms & DOWN) rect(x, y, x + THIN, y1, ink);
    if (arms & LEFT) rect(left(c), y, x, y + THIN, ink);
    if (arms & RIGHT) rect(x + THIN, y, left(c + 1), y + THIN, ink);
  }
  g.globalAlpha = 1;
}
// A box with ━ at its corners is one line all around: in the colour of the rest of it.
function calm(line, c, step) {
  let i = c + step;
  if (!(line[i]?.arms & THICK)) return line[c].look.line;
  while (line[i] && across(line[i]) && line[i].arms & THICK) i += step;
  return line[i] && across(line[i]) ? line[i].look.line : line[c].look.line;
}
const slider = (cell) => cell && cell.ch === '│' && cell.look.back === theme.slide;   // the thumb on a dialog's border
const joins = (cell, arm) => cell && (cell.arms & arm) && !(cell.arms & THICK) && (!cell.inverse || cell.look.marked) && cell.look.front !== theme.rail && !slider(cell);
// An accent beside a text, or the thumb of a scrollbar: a slim bar with round ends, on the line that it belongs to.
function paintPost(cell, c, y0, y1, up, down) {
  const { arms, look } = cell, w = dots(2.5), middle = lineX(c) + THIN / 2, x = Math.round(middle - w / 2), mid = y0 + (H >> 1), same = (other, arm) => post(other) && (other.arms & arm) && other.look.line === look.line;
  const behind = [up, down].find((other, i) => other && (other.arms & (i ? UP : DOWN)) && !post(other) && !slider(other));
  if (behind) rect(lineX(c), y0, lineX(c) + THIN, y1, behind.look.line);
  const slide = slider(cell), thumb = slide || look.front === theme.thumb, inset = thumb ? dots(1) : dots(3), on = slide ? slider(up) : same(up, DOWN) && arms & UP, off = slide ? slider(down) : same(down, UP) && arms & DOWN;
  round(x, arms & UP ? (on ? y0 : y0 + inset) : mid, x + w, arms & DOWN ? (off ? y1 : y1 - inset) : mid, thumb ? look.line : look.ink, [on ? 0 : w / 2, on ? 0 : w / 2, off ? 0 : w / 2, off ? 0 : w / 2]);
}

// [w]: a key, drawn as one.
function paintCaps(r, y0, y1) {
  for (const { a, b } of plans[r].caps) {
    g.strokeStyle = css(plans[r].line[a].look.line);
    g.globalAlpha = 0.45;
    g.lineWidth = THIN;
    g.beginPath(); g.roundRect(at(a) + THIN / 2, y0 + dots(3) + THIN / 2, at(b) - at(a) - THIN, y1 - y0 - 2 * dots(3) - THIN, dots(4)); g.stroke();
    g.globalAlpha = 1;
  }
}

function paintText(r, y0, y1) {
  const { line, done, raw, caps, tight, code } = plans[r], y = y0 + baseline, hidden = (c) => caps.some((cap) => cap.a === c || cap.b === c + 1);
  for (let c = 0, e; c < cols; c = e) {
    const cell = line[c], { kind, look } = cell;
    e = c + 1;
    if (kind !== BLANK && !cell.arms && !done[c]) {
      if (cell.dim) g.globalAlpha = 0.62;
      if (kind === LETTER && (code[c] || c >= raw)) {   // code: letters of one style are drawn together; the font's own spacing is the grid
        let run = cell.ch, blanks = '';
        for (; e < cols; e++) {
          const next = line[e];
          if (next.kind === BLANK && next.w === 1 && blanks.length < 2) blanks += ' ';
          else if (next.kind === LETTER && (c >= raw ? next.look.front === look.front : code[e] && next.look.ink === look.ink) && next.look.face === look.face && next.dim === cell.dim) { run += blanks + next.ch; blanks = ''; } else break;
        }
        e -= blanks.length;
        g.font = look.face;
        g.fillStyle = css(c >= raw ? look.front : look.ink);
        g.fillText(run, c * wide, c >= raw ? y0 + writing : y);
      } else if (kind === LETTER) {   // words: up to the next figure, which stands in the middle of its own width
        const figure = (ch) => ch >= '0' && ch <= '9', alone = figure(cell.ch);
        let run = cell.ch;
        if (!hidden(c)) {
          while (!alone && e < cols && line[e].kind === LETTER && line[e].look === look && line[e].dim === cell.dim && !figure(line[e].ch) && !done[e] && !hidden(e)) run += line[e++].ch;
          const size = tight?.find((one) => one.a <= c && one.b > c)?.size ?? 1, x = alone ? places[c] + (places[c + 1] - places[c]) / 2 : places[c];
          g.font = look.sans;
          g.fillStyle = css(look.ink);
          g.textAlign = alone ? 'center' : 'left';
          if (size < 1) g.fillText(run, x, y, (places[e] - places[c])); else g.fillText(run, x, y);
          g.textAlign = 'left';
        }
      } else {
        while (e < cols && line[e].w === 0) e++;
        const x0 = at(c), x1 = cell.ch === '▏' ? x0 + dots(1.5) : at(e);
        g.fillStyle = css(c >= raw ? look.front : look.ink);
        if (kind === BLOCK) { if (cell.ch === '░' && c < raw && line[c - 1]?.kind !== BLOCK && line[c + 1]?.kind !== BLOCK) { const h = dots(4.5); g.globalAlpha = 0.45; rect(x0, y0 + TEXT - (h >> 1), x1, y0 + TEXT - (h >> 1) + h, theme.thumb); } else if (cell.ch === '▏' && c < raw) rect(x0, y0 + dots(1.5), x0 + dots(1.25), y1 - dots(1.5), look.ink); else block(cell.code, x0, y0, x1, y1); }
        else if (kind === DOTS) braille(cell.code, x0, y0, x1, y1);
        else if (kind === SIGN) sign(cell, c, y0, line[e]?.kind === BLANK);
        else glyph(cell, x0, y0, line[e]?.kind === BLANK);
      }
      g.globalAlpha = 1;
    }
  }
  for (let c = 0; c < cols; c++) {
    const { underline, strike, look } = line[c], thin = Math.max(1, Math.round(ratio));
    if (!underline && !strike) continue;
    const high = Math.round(strike ? baseline - font * ratio * 0.28 : baseline + 2.5 * ratio);
    rect(at(c), y0 + high, at(c + 1), y0 + high + thin, look.ink);
  }
}
// Any other character: from whichever font has it. One that is too large for its cells reaches into a blank after them, as in
// a terminal, and is made smaller if that is not enough.
function glyph(cell, x0, y0, open) {
  g.font = cell.look.face;
  const key = open ? 'roomy' : 'fit';
  if (!cell[key]) {
    const m = g.measureText(cell.ch), own = cell.w * wide, room = own + (open ? wide * 0.6 : 0), w = Math.max(m.width, m.actualBoundingBoxLeft + m.actualBoundingBoxRight), up = m.actualBoundingBoxAscent, down = m.actualBoundingBoxDescent;
    const size = Math.min(1, room / (w || room), H / (up + down || H));
    cell[key] = { size, x: Math.max(0, own - m.width * size) / 2, y: Math.min(Math.max(baseline, up * size), H - down * size) };
  }
  const { size, x, y } = cell[key];
  if (size === 1) return g.fillText(cell.ch, x0 + x, y0 + y);
  g.save(); g.translate(x0 + x, y0 + y); g.scale(size, size); g.fillText(cell.ch, 0, 0); g.restore();
}

// -- the message box ---------------------------------------------------------------------------------------------------

// The TUI counts in cells, and most letters here are narrower: a text that fills its box there would end at four fifths of
// this one. So the TUI sends more text than fits, and this window scrolls it, as any text field does.
let field = null;   // what is drawn: { r, x0, x1, xs: where each letter begins in the text, letters, turn: how far it is scrolled }
function readField(lines) {
  const row = lines[box.row - 1], a = box.from - 1, b = a + box.width;
  const letters = Array.isArray(box.text) ? box.text : box.text.split(''), cells = row.slice(a, b).map((cell) => (cell.look?.age === age ? cell : cellOf(lookOf(cell), cell.ch, cell.w))), mark = cells.find((cell) => cell.ch === '▏');
  const look = (cells.find((cell) => cell.kind !== BLANK && cell !== mark) ?? mark ?? cells[0]).look, xs = new Float64Array(letters.length + 1);
  const figure = (ch) => ch >= '0' && ch <= '9';
  for (let i = 0; i < letters.length; i++) {
    const ch = letters[i], next = letters[i + 1], blank = !ch.trim();
    let n = blank ? Math.max(advance(look, ' '), wide * 0.5) : advance(look, ch);
    if (!blank && next?.trim() && !figure(ch) && !figure(next)) n += advance(look, ch + next) - advance(look, ch) - advance(look, next);
    xs[i + 1] = xs[i] + n;
  }
  const x0 = a * wide, x1 = b * wide, room = x1 - x0 - dots(2), whole = xs[letters.length], raw = (i) => { let n = box.start; for (let c = 0; c < i; c++) n += letters[c].length; return n; };
  // It stays where it was; it moves only as far as it must to show the end that moves.
  let turn = 0;
  if (field && field.first >= box.start && field.whole > field.room) {
    let i = 0, n = box.start;
    while (i < letters.length && n < field.first) n += letters[i++].length;
    turn = xs[i] + field.rest;
  }
  const at = box.head ?? box.caret;
  if (at >= 0) turn = Math.min(Math.max(turn, xs[at] - room), xs[at]);
  turn = Math.max(0, Math.min(turn, whole - room));
  let i = 0;
  while (i < letters.length && xs[i + 1] <= turn) i++;
  return { box, age, wide, r: box.row - 1, x0, x1, room, whole, xs, letters, look, caret: mark?.look.ink ?? look.ink, turn, first: raw(i), rest: turn - xs[i] };
}
/** The place of the letter under x, counted from 1; one more behind the last. */
function letterOf({ x0, x1, xs, letters, turn }, x) {
  const px = Math.min(Math.max(x, x0), x1 - 1) - x0 + turn;
  let i = 0;
  while (i < letters.length && xs[i + 1] <= px) i++;
  return i + 1;
}
function paintField(y0, y1) {
  const { x0, x1, xs, letters, look, turn, box: { caret, mark } } = field, x = (i) => x0 + xs[i] - turn, figure = (ch) => ch >= '0' && ch <= '9';
  g.save();
  g.beginPath(); g.rect(x0, y0, x1 - x0, y1 - y0); g.clip();
  if (mark) rect(Math.round(x(mark[0])), y0, Math.round(x(mark[1])), y1, theme?.marked ?? look.ink);
  g.font = look.sans;
  for (let i = 0, e; i < letters.length; i = e) {
    e = i + 1;
    if (!letters[i].trim() || x(e) < x0) continue;
    if (x(i) > x1) break;
    const on = mark && i >= mark[0] && i < mark[1], alone = figure(letters[i]);
    let run = letters[i];
    while (!alone && e < letters.length && letters[e].trim() && !figure(letters[e]) && (!mark || on === (e >= mark[0] && e < mark[1]))) run += letters[e++];
    g.fillStyle = css(on && !theme ? look.fill : look.ink);
    g.textAlign = alone ? 'center' : 'left';
    g.fillText(run, alone ? (x(i) + x(e)) / 2 : x(i), y0 + baseline);
  }
  g.textAlign = 'left';
  if (caret >= 0) { const c = Math.round(x(caret)); rect(c, y0 + dots(1.5), c + dots(1.25), y1 - dots(1.5), field.caret); }
  g.restore();
}

function paintRow(r) {
  const y0 = top(r), y1 = y0 + H;
  places = plans[r].places;
  paintGround(r, y0, y1);
  if (plans[r].raw) { paintBoxes(r, y0, y1); paintMarks(r, y0, y1); paintMeters(r, y0); }
  paintLines(r, y0, y1);
  paintCaps(r, y0, y1);
  paintText(r, y0, y1);
  if (field?.r === r) paintField(y0, y1);
  if (cursor?.[0] === r) rect(at(cursor[1]), y0, at(cursor[1]) + Math.ceil(2 * ratio), y1, INK);
}

// -- painting the screen ---------------------------------------------------------------------------------------------

// What the window itself has to say, over the last line; before there is any screen, in the middle.
function saying() {
  const said = [], out = [];
  for (const word of note ? note.split(' ') : []) if (said.length && said.at(-1).length + word.length < cols - 2) said[said.length - 1] += ` ${word}`; else said.push(word);
  const look = lookOf({ inverse: screen.hasOutput });
  said.forEach((text, i) => {
    const middle = screen.hasOutput ? 1 : (cols - text.length) >> 1;
    out[(screen.hasOutput ? rows - said.length : (rows - said.length) >> 1) + i] = Array.from({ length: cols }, (_, c) => cellOf(look, text[c - middle] ?? ' ', 1));
  });
  return out;
}

function paint() {
  painting = 0;
  // On a phone the first cell may belong to the chosen tab: then the last one of that row says it.
  const lines = grid(), ends = [lines[0]?.[0], lines[0]?.at(-1)].map((cell) => (cell?.bg ? colour(cell.bg) : DARK)), front = ends.find((n) => THEMES.some((one) => one.first.includes(n))) ?? ends[0], now = THEMES.find((one) => one.first.includes(front)) ?? null;
  if (now !== theme || front !== paper) {
    looks.clear(); age++;   // a cell without a colour of its own has the paper's
    theme = now; paper = front;
    veil = now && front === now.first[1] ? now.backs.get(front).to : -1;
    document.documentElement.dataset.teTheme = (front >> 16) + ((front >> 8) & 255) + (front & 255) > 382 ? 'light' : 'dark';   // for the desktop window's title bar
    document.body.style.background = document.querySelector('meta[name=theme-color]').content = css(now?.backs.get(front)?.to ?? front);
  }
  const said = saying(), dirty = new Set(), next = [], changed = [], quick = drawnAge === age && !selection;
  drawnAge = age;
  const had = field, boxRow = box && lines[box.row - 1];
  if (!boxRow || selection || said[box.row - 1] || boxRow[0].ch !== '┃' || !'›✎'.includes(boxRow[2].ch) || box.from + box.width > cols) field = null;   // or another program has the screen
  else {
    if (had?.box !== box || had.age !== age || had.wide !== wide) field = readField(lines);
    said[field.r] = Array.from(boxRow, (cell, c) => (c >= box.from - 1 && c < box.from - 1 + box.width ? cellOf(cell.look?.age === age ? cell.look : lookOf(cell), ' ', 1) : cell.look?.age === age ? cell : cellOf(lookOf(cell), cell.ch, cell.w)));
  }
  if (field !== had) for (const one of [had, field]) if (one && one.r < rows) dirty.add(one.r);
  for (let r = 0; r < rows; r++) {
    const line = lines[r], old = plans[r]?.line, own = said[r];
    if (quick && old && !own && r !== had?.r) {   // most rows: the same cells as in the picture before
      let c = 0;
      while (c < cols && line[c] === old[c]) c++;
      if (c === cols) continue;
    }
    let same = Boolean(old);
    next[r] = old;
    for (let c = 0; c < cols; c++) {
      let cell = line[c];
      if (cell.look?.age !== age) cell = line[c] = cellOf(lookOf(cell), cell.ch, cell.w);
      if (own) cell = own[c]; else if (selection && selected(r, c)) cell = swapped(cell);
      if (same && cell !== old[c]) { same = false; next[r] = old.slice(0, c); }
      if (!same) (next[r] === old ? next[r] = [] : next[r])[c] = cell;
    }
    if (!same) changed.push(r);
  }
  // A row takes its places also from the rows beside it, so those are looked at again when it changes.
  const again = new Set(changed.flatMap((r) => [r - 1, r, r + 1]).filter((r) => r >= 0 && r < rows));
  for (let r = 0; r < rows; r++) {
    if (!again.has(r)) continue;
    const old = plans[r], line = next[r] ?? old.line, plan = plans[r] = study(line, theme ? cols : 0, r === 0, plans[r - 1], next[r + 1] ?? plans[r + 1]?.line), moved = !old || plan.places.some((x, c) => x !== old.places[c]);
    if (old?.line !== line || moved) dirty.add(r);
    if (moved && r + 1 < rows) again.add(r + 1);
    if (!old || !alike(old, plan)) for (let i = Math.max(0, r - 2); i <= Math.min(rows - 1, r + 2); i++) dirty.add(i);
  }
  const place = screen.cursorVisible && screen.hasOutput ? [screen.buf.r, screen.buf.c] : null;   // only an editor shows one
  if (String(place) !== String(cursor)) { if (cursor) dirty.add(cursor[0]); if (place) dirty.add(place[0]); cursor = place; }
  for (const r of dirty) if (r < rows) paintRow(r);
  if (seen !== told) tell({ seen: told = seen });   // sets the pace: the other end waits for it before it sends much more
}
function refresh() { painting ||= requestAnimationFrame(paint); }
function say(text) { if (text !== note) { note = text; refresh(); } }

function measure() {
  const view = globalThis.visualViewport, width = view ? view.width * view.scale : innerWidth, height = view ? view.height * view.scale : innerHeight;
  ratio = devicePixelRatio || 1;
  g.font = `${NORMAL} ${font * ratio}px ${FAMILY}`;
  const { width: advance, fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = g.measureText('M');
  wide = advance; cellW = wide / ratio;
  H = Math.round(font * LINE * ratio); cellH = H / ratio;
  writing = (H - up - down) / 2 + up; baseline = Math.round(writing);
  THIN = dots(HAIR); MID = (H >> 1) - (THIN >> 1); CAP = Math.round(g.measureText('H').actualBoundingBoxAscent) || Math.round(0.7 * font * ratio); TEXT = baseline - Math.round(0.45 * CAP);
  const was = `${cols}x${rows}`;
  const rootStyle = getComputedStyle(document.documentElement);
  const topInset = Math.max(0, parseFloat(rootStyle.getPropertyValue('--te-pty-top')) || 0);
  const bottomInset = Math.max(0, parseFloat(rootStyle.getPropertyValue('--te-pty-bottom')) || 0);
  const availH = Math.max(120, height - topInset - bottomInset);
  cols = Math.max(40, Math.floor((width - 2 * EDGE) / cellW));
  rows = Math.max(12, Math.floor((availH - 2 * EDGE) / cellH));
  canvas.width = left(cols); canvas.height = top(rows);
  const [w, h] = [canvas.width / ratio, canvas.height / ratio], whole = (n) => Math.max(0, Math.floor(n * ratio)) / ratio;   // on whole dots, or every line would blur
  Object.assign(canvas.style, { width: `${w}px`, height: `${h}px`, left: `${whole((width - w) / 2)}px`, top: `${whole(topInset + (availH - h) / 2)}px` });
  if (view) document.body.style.top = `${view.offsetTop}px`;   // a phone moves the page up when its keyboard opens
  screen.resize(cols, rows);
  looks.clear(); age++;
  plans = [];
  paint();
  return was !== `${cols}x${rows}`;
}
let resizing = 0;
function resize() { clearTimeout(resizing); resizing = setTimeout(() => { if (measure()) tell({ size: [cols, rows] }); }, 60); }

// -- the connection --------------------------------------------------------------------------------------------------

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
let id = sessionStorage['teharness-window'] ||= newId();   // kept over a reload, so the page gets its TUI back
let socket = null, build = null, seen = 0, told = 0, heard = 0, tries = 0, again = 0, ended = false, unsent = '', held = 0, notice = 0;
let mouse = true, extended = true;            // what the TUI asked its terminal for

const tell = (message) => { if (socket?.readyState === 1) socket.send(JSON.stringify(message)); };
function send(text) { if (socket?.readyState === 1) tell({ keys: text }); else if (unsent.length < 10_000) unsent += text; }

function connect() {
  clearTimeout(again);
  const params = new URLSearchParams({ id, cols, rows, view: options.get('view') ?? '' });
  if (REQUESTED_LEAD) params.set('lead', REQUESTED_LEAD);
  const address = new URL('api/window', HUB), mine = socket = new (globalThis.TeharnessSocket ?? WebSocket)(address.href.replace(/^http/, 'ws') + `?${params}`);
  mine.binaryType = 'arraybuffer';
  seen = told = 0; heard = Date.now();
  screen.write('\x1b\\');   // ends whatever the last connection left half said
  mine.onopen = () => {
    if (unsent) tell({ keys: unsent });
    unsent = '';
    delete sessionStorage['teharness-former'];
    if (REQUESTED_LEAD && !globalThis.TeharnessSocket) {
      fetch(new URL(`api/leads/${encodeURIComponent(REQUESTED_LEAD)}/select`, HUB), { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    }
  };
  mine.onmessage = ({ data }) => {
    heard = Date.now();
    if (typeof data === 'string') return hear(JSON.parse(data));
    if (mine !== socket) return;
    tries = 0; seen += data.byteLength;
    if (!notice) say('');
    clearTimeout(held);
    if (screen.write(new Uint8Array(data))) refresh(); else held = setTimeout(refresh, 60);   // the rest of the frame is on its way
  };
  mine.onclose = () => { if (mine === socket) lost(); };
}

function hear(message) {
  if (message.build) { if (build && build !== message.build) location.reload(); build = message.build; }
  if ('mouse' in message) mouse = message.mouse;
  if ('extended' in message) extended = message.extended;
  if (message.title) {
    document.title = message.title;
    document.querySelector('link[rel=icon]').href = message.title.startsWith('(') ? 'icon-needs.svg' : 'icon.svg';
  }
  if (message.bell) bell();
  if (message.copy) copy(message.copy);
  if (message.open) open(message.open);
  if (message.notice) { say(message.notice); clearTimeout(notice); notice = setTimeout(() => { notice = 0; say(''); }, 6000); }
  if (message.taken) id = sessionStorage['teharness-window'] = newId();
  if (message.ping) tell({ seen });
  if (!message.ended) return;
  ended = true;
  say(message.ended);
  if (message.quit) { globalThis.webkit?.messageHandlers?.teharnessQuit?.postMessage(''); close(); }
}

async function lost() {
  socket = null;
  if (ended) return;
  clearTimeout(again);
  if (screen.hasOutput) say('Connection lost. Restoring it…');
  const answer = await fetch(new URL('api/window', HUB), { cache: 'no-store', signal: AbortSignal.timeout(8000) }).then((reply) => reply.json()).catch(() => null);
  if (!answer) say('No answer from the computer. Trying again…');
  else if (/^operator_/.test(answer.error)) say('This browser is not signed in. On the computer that runs TEHarness, type: teharness app. Or open the address that this prints: teharness auth login-url');
  else if (answer.error === 'not_found' && !sessionStorage['teharness-former']) {   // the hub went back to a release without windows
    sessionStorage['teharness-former'] = 1;
    location.reload();
  } else if (answer.message) say(answer.message);
  if (!socket) again = setTimeout(connect, [200, 1000, 2000][tries++] ?? 4000);
}
// A connection can die without a word: the computer slept, the network changed.
function check() {
  const silent = Date.now() - heard;
  if (!socket) { if (!ended) connect(); } else if (silent > (socket.readyState ? 40_000 : 15_000)) { socket.onclose = null; socket.close(); lost(); }
}
function restart() { ended = false; tries = 0; say('Starting TEHarness…'); connect(); }

// -- what the TUI asks for --------------------------------------------------------------------------------------------

// Browsers allow some things only during a key press or a click. Those are tried now, and else at the next one.
let later = null;
const byHand = (action) => { later = action() ? null : action; };
if (!_mobileBooted) for (const name of ['keydown', 'pointerup']) addEventListener(name, () => { if (later) byHand(later); }, true);

async function copy(text) {
  try { await navigator.clipboard.writeText(text); } catch {   // not offered over plain http
    byHand(() => {
      keys.value = text;
      keys.focus({ preventScroll: true });
      keys.select();
      const done = document.execCommand('copy');
      rest();
      return done;
    });
  }
}
function open(address) {
  const { href, protocol } = new URL(address, HUB);
  if (!/^https?:$/.test(protocol)) return;
  const desktop = globalThis.webkit?.messageHandlers?.teharnessOpen;
  if (desktop) return void desktop.postMessage(href);
  byHand(() => { const page = window.open(href); if (page) page.opener = null; return Boolean(page); });
}
function bell() {
  const sound = new AudioContext(), tone = sound.createOscillator(), volume = new GainNode(sound, { gain: 0.08 });
  tone.connect(volume).connect(sound.destination);
  tone.frequency.value = 880;
  tone.start();
  tone.stop(sound.currentTime + 0.12);
  tone.onended = () => sound.close();
}

// -- keyboard --------------------------------------------------------------------------------------------------------

const NAMED = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D', End: 'F', Home: 'H' };
const NUMBERED = { Insert: 2, Delete: 3, PageUp: 5, PageDown: 6, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21 };
const FIRST = { F1: 'P', F2: 'Q', F3: 'R', F4: 'S' }, SPECIAL = { Enter: 13, Tab: 9, Backspace: 127, Escape: 27 };
const PLAIN = { Slash: '/', Comma: ',', Period: '.', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Semicolon: ';', Quote: "'" };
// Option on a Mac writes other letters. Those that are no plain characters are a shortcut of the TUI: Alt and the key itself.
function keyOf(e) {
  if (!MAC || !e.altKey || /^[\x20-\x7e]$/.test(e.key) || !/^(Key|Digit)|^(Slash|Comma|Period|Bracket|Backslash|Minus|Equal|Semicolon|Quote)/.test(e.code)) return [e.key, e.altKey && !(MAC && /^[\x20-\x7e]$/.test(e.key))];
  const key = PLAIN[e.code] ?? e.code.at(-1).toLowerCase();
  return [e.shiftKey ? key === '/' ? '?' : key.toUpperCase() : key, true];
}
/** What a terminal would send for this key; null for keys it does not send. */
function bytes(e) {
  const [key, alt] = keyOf(e), mods = 1 + (e.shiftKey ? 1 : 0) + (alt ? 2 : 0) + (e.ctrlKey ? 4 : 0), point = key.codePointAt(0);
  if (NAMED[key]) return mods > 1 ? `\x1b[1;${mods}${NAMED[key]}` : `\x1b${screen.cursorKeys ? 'O' : '['}${NAMED[key]}`;
  if (FIRST[key]) return mods > 1 ? `\x1b[1;${mods}${FIRST[key]}` : `\x1bO${FIRST[key]}`;
  if (NUMBERED[key]) return `\x1b[${NUMBERED[key]}${mods > 1 ? `;${mods}` : ''}~`;
  if (key === 'Tab' && mods === 2) return '\x1b[Z';
  if (SPECIAL[key]) return extended && (mods > 1 || key === 'Escape') ? `\x1b[${SPECIAL[key]};${mods}u` : String.fromCharCode(SPECIAL[key]);
  if ([...key].length !== 1) return null;
  if (e.ctrlKey === alt) return key;   // plain, or AltGr, which some systems report as Ctrl and Alt
  if (alt) return extended ? `\x1b[${point};${mods}u` : `\x1b${key}`;
  if (key === ' ') return '\0';
  if (extended ? !e.shiftKey && /^[a-z]$/i.test(key) : /^[@-_a-z]$/.test(key)) return String.fromCharCode(point & 31);
  return extended ? `\x1b[${key.toLowerCase().codePointAt(0)};${mods}u` : key === '/' ? '\x1f' : null;
}
const browsers = (e) => ['F5', 'F11', 'F12'].includes(e.key) || (e.ctrlKey && /^v$/i.test(e.key)) || (e.shiftKey && e.key === 'Insert') || (e.metaKey && !/^[-+=0]$/.test(e.key));
if (!_mobileBooted) addEventListener('keydown', (e) => {
  if (e.target === switchGui && (e.key === 'Enter' || e.key === ' ')) return;
  if (e.isComposing || e.keyCode === 229 || browsers(e)) return;
  if (ended) { e.preventDefault(); return restart(); }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[-+=0]$/.test(e.key)) {   // the size of the letters, as in a terminal
    e.preventDefault();
    font = e.key === '0' ? FONT : Math.min(40, Math.max(7, font + (e.key === '-' ? -1 : 1)));
    localStorage['teharness-font'] = font;
    return resize();
  }
  const text = bytes(e);
  if (text === null) return;
  e.preventDefault();
  rest();
  send(text);
});

// Ctrl+W deletes a word in the TUI. In a browser tab it never gets that far: it closes the tab. So the browser asks first,
// but only then; closing with the mouse and reloading just happen. (In a window of its own the page gets the key.)
let ctrl = false;
if (!_mobileBooted) { for (const name of ['keydown', 'keyup', 'blur']) addEventListener(name, (e) => { ctrl = Boolean(e.ctrlKey); }, true);
addEventListener('beforeunload', (e) => { if (ctrl && !ended) { e.preventDefault(); e.returnValue = true; } }); }

// Everything that is not a single key: input methods, dictation, touch keyboards. Those also change words afterwards, so
// what differs is sent. The field is a key sink, not a mirror of the TUI draft: `typed` only tracks what sync() itself
// last sent, so a backspace here deletes exactly that text and never a real character of the draft. The old one-space
// sentinel made every IME session delete one real character, and counting code points instead of grapheme clusters
// deleted extra characters for emoji, flags and accented letters. Both made typing messy.
const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
function clusters(text) { return segmenter ? [...segmenter.segment(text)].map((s) => s.segment) : [...text]; }
let typed = '';
function rest() { if (keys.value !== '') keys.value = ''; typed = ''; keys.setSelectionRange(0, 0); }
function sync() {
  const next = keys.value;
  const old = clusters(typed), fresh = clusters(next);
  let same = 0;
  while (same < old.length && same < fresh.length && old[same] === fresh[same]) same++;
  if (same < old.length || same < fresh.length) send('\x7f'.repeat(old.length - same) + fresh.slice(same).join('').replaceAll('\n', '\r'));
  typed = next;
  if (!TOUCH || !next || next.includes('\n')) rest();
}
keys.addEventListener('input', (e) => { if (!e.isComposing) sync(); });
keys.addEventListener('compositionstart', () => {
  const lines = grid(), r = lines.findLastIndex((line) => line.some((cell) => cell.ch === '▏')), c = r < 0 ? 0 : lines[r].findIndex((cell) => cell.ch === '▏');
  Object.assign(keys.style, { left: `${canvas.offsetLeft + (r < 0 ? 0 : field?.r === r ? field.x0 + field.xs[Math.max(0, box.caret)] - field.turn : plans[r]?.places[c] ?? 0) / ratio}px`, top: `${canvas.offsetTop + Math.max(0, r) * cellH}px`, height: `${cellH}px`, font: `${font}px/${cellH}px ${FAMILY}`, background: css(theme ? theme.ground : paper), color: css(INK) });
  if (!TOUCH) keys.classList.add('composing');
});
keys.addEventListener('compositionend', () => { keys.classList.remove('composing'); sync(); });
if (!_mobileBooted) addEventListener('paste', (e) => {
  e.preventDefault();
  const text = e.clipboardData.getData('text/plain').replaceAll('\x1b', '');
  if (text) send(extended ? `\x1b[200~${text}\x1b[201~` : text.replace(/\r?\n/g, '\r'));
  rest();   // the paste went straight to the TUI; clear the sink so sync() never re-sends it
});
if (!_mobileBooted) { addEventListener('copy', (e) => { if (selection) { e.preventDefault(); e.clipboardData.setData('text/plain', selectedText()); } });
for (const name of ['dragover', 'drop']) addEventListener(name, (e) => e.preventDefault()); }

// -- mouse and fingers -----------------------------------------------------------------------------------------------

function cellAt(e) {
  const { left: x, top: y } = canvas.getBoundingClientRect();
  const row = Math.min(rows, Math.max(1, Math.floor((e.clientY - y) / cellH) + 1)), px = (e.clientX - x) * ratio, { places: begins, boxes = [] } = plans[row - 1] ?? {};
  let col = Math.min(cols, Math.max(1, Math.floor((e.clientX - x) / cellW) + 1));
  if (inField && field) {   // in the message box: which letter, and past an edge the ones that come next
    const n = letterOf(field, px) + (px >= field.x1 ? 2 : px < field.x0 ? -2 : 0);
    return [box.from - 1 + Math.min(field.letters.length + 1, Math.max(1, n)), field.r + 1];
  }
  if (begins) { col = 1; while (col < cols && begins[col] <= px) col++; }   // the letter that is seen there
  for (const box of boxes) {   // a button is pressed wherever it is drawn
    if (!box.label || (col > box.a && col <= box.b)) continue;
    const [from, to] = reaches(box, begins);
    if (px >= from && px < to) return [col > box.b ? box.b : box.a + 1, row];
  }
  return [col, row];
}
const report = (e, button, final = 'M') => `\x1b[<${button + (e.altKey ? 8 : 0) + (e.ctrlKey ? 16 : 0)};${cellAt(e).join(';')}${final}`;

// The TUI has its own way to select text. This one is the terminal's: with Shift, or while the TUI leaves the mouse alone (F2).
function selected(r, c) {
  const at = r * cols + c, [a, b] = selection.map(([col, row]) => (row - 1) * cols + col - 1);
  return at >= Math.min(a, b) && at <= Math.max(a, b);
}
function selectedText() {
  const [first, last] = [selection[0][1] - 1, selection[1][1] - 1].sort((a, b) => a - b);
  return grid().slice(first, last + 1).map((line, i) => textOf(line.filter((_, c) => selected(first + i, c))).trimEnd()).join('\n');
}
function select(next) { selection = next; refresh(); }

function linkAt([col, row]) {
  for (const found of textOf(grid()[row - 1]).matchAll(/https?:\/\/[^\s"'<>│┃║]+/g)) if (col > found.index && col <= found.index + found[0].length) return found[0].replace(/[.,;:!?)\]]+$/, '');
  return null;
}

let inField = false, pull = 0;   // the button went down on the text of the message box; past its edge that text moves by itself
function overField(e) {
  const { left: x, top: y } = canvas.getBoundingClientRect(), px = (e.clientX - x) * ratio;
  return Boolean(field) && Math.floor((e.clientY - y) / cellH) === field.r && px >= field.x0 && px < field.x1;
}
function drag(e) {
  const text = report(e, 32 + (pressed ?? 0)), px = (e.clientX - canvas.getBoundingClientRect().left) * ratio;
  if (text !== last) send(last = text);
  clearTimeout(pull);
  if (inField && field && (px >= field.x1 || px < field.x0)) pull = setTimeout(drag, 45, e);
}
let pressed = null, from = null, last = '', finger = null, tapped = null, turned = 0;
// The TUI moves three lines for one step of the wheel, so three lines of movement are one step.
function scroll(pixels, e) {
  turned += pixels;
  const steps = Math.trunc(turned / (3 * cellH));
  turned -= steps * 3 * cellH;
  if (steps) send(report(e, steps > 0 ? 65 : 64).repeat(Math.abs(steps)));
}
if (!_mobileBooted) addEventListener('pointerdown', (e) => {
  if (switchGui && switchGui.contains(e.target)) return;
  if (e.target?.closest?.('#te-pty-topbar, #te-touch-bar')) return;
  if (ended) return restart();
  if (selection) select(null);
  if (e.pointerType === 'touch') {
    inField = overField(e);
    clearTimeout(finger?.timer);
    // Held still, a finger becomes the mouse button, so that text can be selected and copied.
    return void (finger = { y: e.clientY, timer: setTimeout(() => { finger.held = true; send(report(e, 0)); }, 500) });
  }
  e.preventDefault();
  keys.focus({ preventScroll: true });
  const link = e.button === 0 && (e.ctrlKey || e.metaKey) && linkAt(cellAt(e));
  if (link) return open(link);
  canvas.setPointerCapture(e.pointerId);
  if (e.button === 0 && (!mouse || e.shiftKey)) from = cellAt(e);
  else if (mouse) { inField = overField(e); send(report(e, pressed = e.button)); }
});
if (!_mobileBooted) addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch' && finger && !finger.held) {
    if (!finger.moved && Math.abs(finger.y - e.clientY) < 10) return;
    clearTimeout(finger.timer);
    scroll(finger.y - e.clientY, e);
    return void Object.assign(finger, { moved: true, y: e.clientY });
  }
  if (from) return select([from, cellAt(e)]);
  if (pressed === null && !finger?.held) return;
  drag(e);
});
if (!_mobileBooted) addEventListener('pointerup', (e) => {
  if (finger) {
    clearTimeout(finger.timer);
    if (!finger.moved) send((finger.held ? '' : report(e, 0)) + report(e, 0, 'm'));
    tapped = !finger.moved && !finger.held;
  } else if (from) { if (selection) copy(selectedText()); } else if (pressed !== null) send(report(e, pressed, 'm'));
  clearTimeout(pull);
  finger = from = pressed = null;
  inField = false;
});
if (!_mobileBooted) addEventListener('pointercancel', () => { clearTimeout(finger?.timer); clearTimeout(pull); finger = from = pressed = null; inField = false; });
// A tap on a line with a text cursor, or on the message box at the bottom, opens the keyboard; any other tap closes it.
if (!_mobileBooted) addEventListener('click', (e) => {
  if (!tapped) return;
  tapped = false;
  const row = cellAt(e)[1];
  if (!TOUCH || row > rows - 3 || grid().slice(Math.max(0, row - 2), row + 1).some((line) => line.some((cell) => cell.ch === '▏'))) { rest(); keys.focus({ preventScroll: true }); } else keys.blur();
});
if (!_mobileBooted) { addEventListener('contextmenu', (e) => e.preventDefault());
addEventListener('wheel', (e) => { if (e.ctrlKey) return; e.preventDefault(); scroll(e.deltaY * [1, cellH, rows * cellH][e.deltaMode], e); }, { passive: false }); }

// -- start ----------------------------------------------------------------------------------------------------------

globalThis.teharnessScreen = screen;   // for checks from outside
globalThis.teharnessField = () => {
  if (!field) return null;
  const { left: x, top: y } = canvas.getBoundingClientRect();
  return { start: box.start, caret: box.caret, text: field.letters.join(''), letters: field.letters.length, turn: field.turn / ratio, left: x + field.x0 / ratio, right: x + field.x1 / ratio, caretX: x + (field.x0 + field.xs[Math.max(0, box.caret)] - field.turn) / ratio, y: y + (field.r + 0.5) * cellH };
};
if (!_mobileBooted) {
  say('Starting TEHarness…');
  measure();
  connect();
  Promise.allSettled(['Mono', 'Sans'].map((name) => document.fonts.load(`${font}px "TE ${name}"`))).then(resize);
  if (!TOUCH) { keys.focus({ preventScroll: true }); addEventListener('focus', () => keys.focus({ preventScroll: true })); }
  addEventListener('resize', resize);
  globalThis.visualViewport?.addEventListener('resize', resize);
  addEventListener('pagehide', () => tell({ bye: true }));
  for (const name of ['online', 'pageshow', 'focus']) addEventListener(name, check);
  document.addEventListener('visibilitychange', check);
  setInterval(check, 5000);
}

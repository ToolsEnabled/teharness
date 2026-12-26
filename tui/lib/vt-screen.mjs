// Minimal, zero-dependency VT100/ANSI screen emulator. It reads the output of a full-screen terminal
// program: Instance Manager inside its tab, and the TUI itself in the browser window (web/window.js).

function charWidth(cp) {
  if (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  ) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x23f8 && cp <= 0x23fa) ||
    (cp >= 0x25fd && cp <= 0x25fe) ||
    (cp >= 0x2614 && cp <= 0x2615) ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f || cp === 0x2693 || cp === 0x26a1 ||
    (cp >= 0x26aa && cp <= 0x26ab) ||
    (cp >= 0x26bd && cp <= 0x26be) ||
    (cp >= 0x26c4 && cp <= 0x26c5) ||
    cp === 0x26ce || cp === 0x26d4 || cp === 0x26ea ||
    (cp >= 0x26f2 && cp <= 0x26f3) ||
    cp === 0x26f5 || cp === 0x26fa || cp === 0x26fd ||
    cp === 0x2705 || (cp >= 0x270a && cp <= 0x270b) ||
    cp === 0x2728 || cp === 0x274c || cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) || cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) || cp === 0x27b0 || cp === 0x27bf ||
    (cp >= 0x2b1b && cp <= 0x2b1c) || cp === 0x2b50 || cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0x1f000 && cp <= 0x1faff)
  ) return 2;
  return 1;
}

function defaultAttr() {
  return { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false };
}

function makeCell(ch = ' ', w = 1, attr = null) {
  if (!attr) {
    return { ch, w, fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false };
  }
  return {
    ch,
    w,
    fg: attr.fg,
    bg: attr.bg,
    bold: attr.bold,
    dim: attr.dim,
    italic: attr.italic,
    underline: attr.underline,
    inverse: attr.inverse,
    strike: attr.strike,
  };
}

function makeBlankRow(cols, bg = null) {
  const row = new Array(cols);
  for (let c = 0; c < cols; c++) {
    row[c] = { ch: ' ', w: 1, fg: null, bg, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false };
  }
  return row;
}

function makeBuffer(cols, rows) {
  const grid = new Array(rows);
  for (let r = 0; r < rows; r++) grid[r] = makeBlankRow(cols);
  return {
    grid,
    r: 0,
    c: 0,
    pendingWrap: false,
    saved: null,
    scrollTop: 0,
    scrollBottom: Math.max(0, rows - 1),
  };
}

function resizeBuffer(buf, oldCols, oldRows, newCols, newRows) {
  const next = new Array(newRows);
  for (let r = 0; r < newRows; r++) {
    const row = makeBlankRow(newCols);
    if (r < oldRows) {
      const src = buf.grid[r];
      const lim = Math.min(oldCols, newCols);
      for (let c = 0; c < lim; c++) row[c] = src[c];
      if (lim > 0 && row[lim - 1].w === 2) {
        row[lim - 1] = makeCell(' ', 1, null);
      }
    }
    next[r] = row;
  }
  buf.grid = next;
  buf.r = Math.max(0, Math.min(newRows - 1, buf.r));
  buf.c = Math.max(0, Math.min(newCols - 1, buf.c));
  buf.pendingWrap = false;
  buf.scrollTop = 0;
  buf.scrollBottom = Math.max(0, newRows - 1);
}

function sameStyle(a, b) {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse &&
    a.strike === b.strike
  );
}

export class VTScreen {
  constructor(cols = 80, rows = 24) {
    this.cols = Math.max(1, cols | 0);
    this.rows = Math.max(1, rows | 0);
    this.mainBuf = makeBuffer(this.cols, this.rows);
    this.altBuf = makeBuffer(this.cols, this.rows);
    this.usingAlt = false;
    this.attr = defaultAttr();
    this.autoWrap = true;
    this.cursorVisible = true;
    this.mouseMode = false;
    this.sgrMouse = false;
    this.cursorKeys = false; // arrow keys in "application" form, as editors ask for
    this.syncDepth = 0;
    this.dirty = false;
    this.hasOutput = false;
    this._decoder = new TextDecoder();
    this._state = 'text';
    this._csiBuf = '';
    this._oscBuf = '';
  }

  get buf() {
    return this.usingAlt ? this.altBuf : this.mainBuf;
  }

  resize(newCols, newRows) {
    const cols = Math.max(1, newCols | 0);
    const rows = Math.max(1, newRows | 0);
    if (cols === this.cols && rows === this.rows) return;
    resizeBuffer(this.mainBuf, this.cols, this.rows, cols, rows);
    resizeBuffer(this.altBuf, this.cols, this.rows, cols, rows);
    this.cols = cols;
    this.rows = rows;
  }

  // Feed raw UTF-8/Buffer terminal output. Returns true when the caller should repaint.
  write(chunk) {
    const text = chunk instanceof Uint8Array ? this._decoder.decode(chunk, { stream: true }) : String(chunk ?? '');
    if (!text) return false;
    let i = 0;
    const n = text.length;
    while (i < n) {
      const code = text.charCodeAt(i);
      if (this._state === 'text') {
        if (code === 0x1b) {
          this._state = 'esc';
          i += 1;
          continue;
        }
        if (code < 0x20 || code === 0x7f) {
          this._control(code);
          i += 1;
          continue;
        }
        const cp = text.codePointAt(i);
        const step = cp > 0xffff ? 2 : 1;
        this._putChar(text.slice(i, i + step), cp);
        i += step;
        continue;
      }
      if (this._state === 'esc') {
        if (code === 0x5b) { // '[' CSI
          this._state = 'csi';
          this._csiBuf = '';
        } else if (code === 0x5d) { // ']' OSC
          this._state = 'osc';
          this._oscBuf = '';
        } else if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) { // DCS/SOS/PM/APC
          this._state = 'dcs';
        } else if (code === 0x28 || code === 0x29 || code === 0x2a || code === 0x2b || code === 0x23) {
          this._state = 'esc_skip1';
        } else {
          this._escDispatch(code);
          this._state = 'text';
        }
        i += 1;
        continue;
      }
      if (this._state === 'esc_skip1') {
        this._state = 'text';
        i += 1;
        continue;
      }
      if (this._state === 'csi') {
        if (code >= 0x40 && code <= 0x7e) {
          this._csiDispatch(this._csiBuf, String.fromCharCode(code));
          this._csiBuf = '';
          this._state = 'text';
        } else if (code === 0x1b) {
          this._csiBuf = '';
          this._state = 'esc';
        } else if (code < 0x20) {
          this._control(code);
        } else if (this._csiBuf.length < 128) {
          this._csiBuf += String.fromCharCode(code);
        }
        i += 1;
        continue;
      }
      if (this._state === 'osc') {
        if (code === 0x07) {
          this._state = 'text';
          this._oscBuf = '';
        } else if (code === 0x1b) {
          this._state = 'osc_esc';
        }
        i += 1;
        continue;
      }
      if (this._state === 'osc_esc') {
        this._state = code === 0x5c ? 'text' : 'osc';
        i += 1;
        continue;
      }
      if (this._state === 'dcs') {
        if (code === 0x1b) this._state = 'dcs_esc';
        i += 1;
        continue;
      }
      if (this._state === 'dcs_esc') {
        this._state = code === 0x5c ? 'text' : 'dcs';
        i += 1;
        continue;
      }
    }
    if (this.syncDepth === 0 && this.dirty) {
      this.dirty = false;
      return true;
    }
    return false;
  }

  _control(code) {
    const b = this.buf;
    if (code === 0x0d) { // CR
      b.c = 0;
      b.pendingWrap = false;
    } else if (code === 0x0a || code === 0x0b || code === 0x0c) { // LF / VT / FF
      b.pendingWrap = false;
      this._lineFeed();
    } else if (code === 0x08) { // BS
      b.pendingWrap = false;
      if (b.c > 0) b.c -= 1;
    } else if (code === 0x09) { // TAB
      b.pendingWrap = false;
      const next = Math.min(this.cols - 1, ((b.c >> 3) + 1) << 3);
      b.c = next;
    }
  }

  _lineFeed() {
    const b = this.buf;
    if (b.r === b.scrollBottom) {
      this._scrollUp(1);
    } else if (b.r < this.rows - 1) {
      b.r += 1;
    }
  }

  _reverseIndex() {
    const b = this.buf;
    if (b.r === b.scrollTop) {
      this._scrollDown(1);
    } else if (b.r > 0) {
      b.r -= 1;
    }
  }

  _scrollUp(count = 1) {
    const b = this.buf;
    const top = b.scrollTop;
    const bot = b.scrollBottom;
    const n = Math.min(count, bot - top + 1);
    for (let i = 0; i < n; i++) {
      b.grid.splice(top, 1);
      b.grid.splice(bot, 0, makeBlankRow(this.cols, this.attr.bg));
    }
    this.dirty = true;
  }

  _scrollDown(count = 1) {
    const b = this.buf;
    const top = b.scrollTop;
    const bot = b.scrollBottom;
    const n = Math.min(count, bot - top + 1);
    for (let i = 0; i < n; i++) {
      b.grid.splice(bot, 1);
      b.grid.splice(top, 0, makeBlankRow(this.cols, this.attr.bg));
    }
    this.dirty = true;
  }

  _clearCellWideArtifacts(row, col) {
    if (col < 0 || col >= this.cols) return;
    if (row[col].w === 0 && col > 0 && row[col - 1].w === 2) {
      row[col - 1] = makeCell(' ', 1, null);
    } else if (row[col].w === 2 && col + 1 < this.cols) {
      row[col + 1] = makeCell(' ', 1, null);
    }
  }

  _putChar(ch, cp) {
    const b = this.buf;
    const w = charWidth(cp);
    if (w === 0) {
      // Attach combining mark to previous visible cell without moving cursor.
      const prevCol = b.pendingWrap ? this.cols - 1 : b.c - 1;
      if (prevCol >= 0 && prevCol < this.cols) {
        const row = b.grid[b.r];
        let target = prevCol;
        if (row[target].w === 0 && target > 0) target -= 1;
        if (row[target] && row[target].ch) {
          row[target] = { ...row[target], ch: row[target].ch + ch };
          this.dirty = true;
          this.hasOutput = true;
        }
      }
      return;
    }
    if (b.pendingWrap) {
      if (this.autoWrap) {
        b.c = 0;
        this._lineFeed();
      }
      b.pendingWrap = false;
    }
    if (w === 2 && b.c >= this.cols - 1) {
      if (this.autoWrap && this.cols >= 2) {
        const row = b.grid[b.r];
        this._clearCellWideArtifacts(row, b.c);
        row[b.c] = makeCell(' ', 1, this.attr);
        b.c = 0;
        this._lineFeed();
      } else {
        return;
      }
    }
    const row = b.grid[b.r];
    this._clearCellWideArtifacts(row, b.c);
    row[b.c] = makeCell(ch, w, this.attr);
    if (w === 2 && b.c + 1 < this.cols) {
      this._clearCellWideArtifacts(row, b.c + 1);
      row[b.c + 1] = makeCell('', 0, this.attr);
    }
    this.dirty = true;
    this.hasOutput = true;
    if (b.c + w >= this.cols) {
      b.c = this.cols - 1;
      b.pendingWrap = true;
    } else {
      b.c += w;
    }
  }

  _escDispatch(code) {
    const b = this.buf;
    if (code === 0x37) { // '7' DECSC
      b.saved = { r: b.r, c: b.c, attr: { ...this.attr } };
    } else if (code === 0x38) { // '8' DECRC
      if (b.saved) {
        b.r = Math.max(0, Math.min(this.rows - 1, b.saved.r));
        b.c = Math.max(0, Math.min(this.cols - 1, b.saved.c));
        b.pendingWrap = false;
        this.attr = { ...b.saved.attr };
      }
    } else if (code === 0x4d) { // 'M' RI
      b.pendingWrap = false;
      this._reverseIndex();
    } else if (code === 0x44) { // 'D' IND
      b.pendingWrap = false;
      this._lineFeed();
    } else if (code === 0x45) { // 'E' NEL
      b.c = 0;
      b.pendingWrap = false;
      this._lineFeed();
    } else if (code === 0x63) { // 'c' RIS
      this.mainBuf = makeBuffer(this.cols, this.rows);
      this.altBuf = makeBuffer(this.cols, this.rows);
      this.usingAlt = false;
      this.attr = defaultAttr();
      this.syncDepth = 0;
      this.dirty = true;
    }
  }

  _csiDispatch(rawParams, finalCh) {
    if (/^[<=>]/.test(rawParams)) return; // Keyboard modes: neither a colour nor a cursor restore, although they end in m and u.
    const isPrivate = rawParams.startsWith('?');
    const cleanParams = isPrivate ? rawParams.slice(1) : rawParams;
    const nums = cleanParams ? cleanParams.split(';').map((p) => {
      const head = p.split(':')[0];
      const v = Number.parseInt(head, 10);
      return Number.isFinite(v) ? v : 0;
    }) : [];
    const p1 = (def = 1) => (nums[0] ? nums[0] : def);
    const b = this.buf;

    if (isPrivate) {
      if (finalCh === 'h' || finalCh === 'l') {
        const on = finalCh === 'h';
        for (const mode of nums) {
          if (mode === 1049 || mode === 47 || mode === 1047) {
            if (on) {
              if (!this.usingAlt) {
                this.mainBuf.saved = { r: this.mainBuf.r, c: this.mainBuf.c, attr: { ...this.attr } };
                this.altBuf = makeBuffer(this.cols, this.rows);
                this.usingAlt = true;
                this.dirty = true;
              }
            } else if (this.usingAlt) {
              this.usingAlt = false;
              if (this.mainBuf.saved) {
                this.mainBuf.r = Math.max(0, Math.min(this.rows - 1, this.mainBuf.saved.r));
                this.mainBuf.c = Math.max(0, Math.min(this.cols - 1, this.mainBuf.saved.c));
                this.mainBuf.pendingWrap = false;
              }
              this.dirty = true;
            }
          } else if (mode === 2026) {
            this.syncDepth = on ? 1 : 0; // A mode, not a count: a frame cut off halfway must not hold back the next one.
          } else if (mode === 25) {
            this.cursorVisible = on;
          } else if (mode === 7) {
            this.autoWrap = on;
          } else if (mode === 1) {
            this.cursorKeys = on;
          } else if (mode === 1000 || mode === 1002 || mode === 1003) {
            this.mouseMode = on;
          } else if (mode === 1006) {
            this.sgrMouse = on;
          }
        }
      }
      return;
    }

    switch (finalCh) {
      case 'm':
        this._applySgr(cleanParams);
        break;
      case 'H':
      case 'f': {
        const row = Math.max(1, nums[0] || 1) - 1;
        const col = Math.max(1, nums[1] || 1) - 1;
        b.r = Math.max(0, Math.min(this.rows - 1, row));
        b.c = Math.max(0, Math.min(this.cols - 1, col));
        b.pendingWrap = false;
        break;
      }
      case 'A':
        b.r = Math.max(0, b.r - p1(1));
        b.pendingWrap = false;
        break;
      case 'B':
        b.r = Math.min(this.rows - 1, b.r + p1(1));
        b.pendingWrap = false;
        break;
      case 'C':
        b.c = Math.min(this.cols - 1, b.c + p1(1));
        b.pendingWrap = false;
        break;
      case 'D':
        b.c = Math.max(0, b.c - p1(1));
        b.pendingWrap = false;
        break;
      case 'E':
        b.r = Math.min(this.rows - 1, b.r + p1(1));
        b.c = 0;
        b.pendingWrap = false;
        break;
      case 'F':
        b.r = Math.max(0, b.r - p1(1));
        b.c = 0;
        b.pendingWrap = false;
        break;
      case 'G':
        b.c = Math.max(0, Math.min(this.cols - 1, p1(1) - 1));
        b.pendingWrap = false;
        break;
      case 'd':
        b.r = Math.max(0, Math.min(this.rows - 1, p1(1) - 1));
        b.pendingWrap = false;
        break;
      case 'J': {
        const mode = nums[0] || 0;
        const bg = this.attr.bg;
        if (mode === 2 || mode === 3) {
          for (let r = 0; r < this.rows; r++) b.grid[r] = makeBlankRow(this.cols, bg);
        } else if (mode === 0) {
          const row = b.grid[b.r];
          for (let c = b.c; c < this.cols; c++) row[c] = makeCell(' ', 1, { ...defaultAttr(), bg });
          for (let r = b.r + 1; r < this.rows; r++) b.grid[r] = makeBlankRow(this.cols, bg);
        } else if (mode === 1) {
          for (let r = 0; r < b.r; r++) b.grid[r] = makeBlankRow(this.cols, bg);
          const row = b.grid[b.r];
          for (let c = 0; c <= b.c && c < this.cols; c++) row[c] = makeCell(' ', 1, { ...defaultAttr(), bg });
        }
        this.dirty = true;
        break;
      }
      case 'K': {
        const mode = nums[0] || 0;
        const row = b.grid[b.r];
        const bg = this.attr.bg;
        if (mode === 2) {
          b.grid[b.r] = makeBlankRow(this.cols, bg);
        } else if (mode === 0) {
          if (b.pendingWrap) break; // Behind the last column there is nothing to erase, as in GNOME Terminal, kitty and Alacritty.
          this._clearCellWideArtifacts(row, b.c);
          for (let c = b.c; c < this.cols; c++) row[c] = makeCell(' ', 1, { ...defaultAttr(), bg });
        } else if (mode === 1) {
          this._clearCellWideArtifacts(row, b.c);
          for (let c = 0; c <= b.c && c < this.cols; c++) row[c] = makeCell(' ', 1, { ...defaultAttr(), bg });
        }
        this.dirty = true;
        break;
      }
      case 'X': {
        const count = p1(1);
        const row = b.grid[b.r];
        const bg = this.attr.bg;
        for (let c = b.c; c < Math.min(this.cols, b.c + count); c++) {
          this._clearCellWideArtifacts(row, c);
          row[c] = makeCell(' ', 1, { ...defaultAttr(), bg });
        }
        this.dirty = true;
        break;
      }
      case 'L': {
        if (b.r >= b.scrollTop && b.r <= b.scrollBottom) {
          const count = Math.min(p1(1), b.scrollBottom - b.r + 1);
          for (let i = 0; i < count; i++) {
            b.grid.splice(b.scrollBottom, 1);
            b.grid.splice(b.r, 0, makeBlankRow(this.cols, this.attr.bg));
          }
          this.dirty = true;
        }
        break;
      }
      case 'M': {
        if (b.r >= b.scrollTop && b.r <= b.scrollBottom) {
          const count = Math.min(p1(1), b.scrollBottom - b.r + 1);
          for (let i = 0; i < count; i++) {
            b.grid.splice(b.r, 1);
            b.grid.splice(b.scrollBottom, 0, makeBlankRow(this.cols, this.attr.bg));
          }
          this.dirty = true;
        }
        break;
      }
      case 'S':
        this._scrollUp(p1(1));
        break;
      case 'T':
        this._scrollDown(p1(1));
        break;
      case 'r': {
        const top = Math.max(1, nums[0] || 1) - 1;
        const bot = Math.min(this.rows, nums[1] || this.rows) - 1;
        if (top < bot) {
          b.scrollTop = top;
          b.scrollBottom = bot;
        } else {
          b.scrollTop = 0;
          b.scrollBottom = this.rows - 1;
        }
        b.r = 0;
        b.c = 0;
        b.pendingWrap = false;
        break;
      }
      case 's':
        b.saved = { r: b.r, c: b.c, attr: { ...this.attr } };
        break;
      case 'u':
        if (b.saved) {
          b.r = Math.max(0, Math.min(this.rows - 1, b.saved.r));
          b.c = Math.max(0, Math.min(this.cols - 1, b.saved.c));
          b.pendingWrap = false;
        }
        break;
      default:
        break;
    }
  }

  _applySgr(raw) {
    if (!raw) {
      this.attr = defaultAttr();
      return;
    }
    const tokens = raw.split(';');
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) {
        this.attr = defaultAttr();
        continue;
      }
      // Handle colon-separated extended color forms (38:2::r:g:b, 48:5:n).
      if (tok.includes(':')) {
        const sub = tok.split(':').map((s) => Number.parseInt(s, 10));
        if ((sub[0] === 38 || sub[0] === 48) && sub[1] === 5 && Number.isFinite(sub[2])) {
          const code = `${sub[0]};5;${sub[2] & 255}`;
          if (sub[0] === 38) this.attr.fg = code; else this.attr.bg = code;
        } else if ((sub[0] === 38 || sub[0] === 48) && sub[1] === 2) {
          const off = sub.length >= 6 ? 3 : 2;
          if (Number.isFinite(sub[off]) && Number.isFinite(sub[off + 1]) && Number.isFinite(sub[off + 2])) {
            const code = `${sub[0]};2;${sub[off] & 255};${sub[off + 1] & 255};${sub[off + 2] & 255}`;
            if (sub[0] === 38) this.attr.fg = code; else this.attr.bg = code;
          }
        }
        continue;
      }
      const p = Number.parseInt(tok, 10);
      if (!Number.isFinite(p)) continue;
      if (p === 0) this.attr = defaultAttr();
      else if (p === 1) this.attr.bold = true;
      else if (p === 2) this.attr.dim = true;
      else if (p === 3) this.attr.italic = true;
      else if (p === 4) this.attr.underline = true;
      else if (p === 7) this.attr.inverse = true;
      else if (p === 9) this.attr.strike = true;
      else if (p === 22) { this.attr.bold = false; this.attr.dim = false; }
      else if (p === 23) this.attr.italic = false;
      else if (p === 24) this.attr.underline = false;
      else if (p === 27) this.attr.inverse = false;
      else if (p === 29) this.attr.strike = false;
      else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) this.attr.fg = String(p);
      else if (p === 39) this.attr.fg = null;
      else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) this.attr.bg = String(p);
      else if (p === 49) this.attr.bg = null;
      else if (p === 38 || p === 48) {
        const mode = Number.parseInt(tokens[i + 1] || '', 10);
        if (mode === 5 && i + 2 < tokens.length) {
          const idx = Number.parseInt(tokens[i + 2], 10);
          if (Number.isFinite(idx)) {
            const code = `${p};5;${idx & 255}`;
            if (p === 38) this.attr.fg = code; else this.attr.bg = code;
          }
          i += 2;
        } else if (mode === 2 && i + 4 < tokens.length) {
          const r = Number.parseInt(tokens[i + 2], 10);
          const g = Number.parseInt(tokens[i + 3], 10);
          const bl = Number.parseInt(tokens[i + 4], 10);
          if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(bl)) {
            const code = `${p};2;${r & 255};${g & 255};${bl & 255}`;
            if (p === 38) this.attr.fg = code; else this.attr.bg = code;
          }
          i += 4;
        }
      }
    }
  }

  plainLines() {
    const b = this.buf;
    const out = [];
    for (let r = 0; r < this.rows; r++) {
      let s = '';
      const row = b.grid[r];
      for (let c = 0; c < this.cols; c++) {
        if (row[c].w === 0) continue;
        s += row[c].ch;
      }
      out.push(s);
    }
    return out;
  }

  // Render exactly `targetH` ANSI lines, each strictly `targetW` terminal cells wide.
  renderLines(targetW, targetH, defaultBgAnsi = '', defaultFgAnsi = '') {
    const W = Math.max(1, targetW | 0);
    const H = Math.max(1, targetH | 0);
    const b = this.buf;
    const lines = new Array(H);
    const blankLine = `${defaultBgAnsi}${' '.repeat(W)}\x1b[0m`;

    for (let r = 0; r < H; r++) {
      if (r >= this.rows) {
        lines[r] = blankLine;
        continue;
      }
      const row = b.grid[r];
      const maxCols = Math.min(this.cols, W);
      let out = `${defaultBgAnsi}${defaultFgAnsi}`;
      let curStyle = null;
      let used = 0;

      for (let c = 0; c < maxCols && used < W; c++) {
        const cell = row[c];
        if (cell.w === 0) continue;
        let ch = cell.ch;
        let w = cell.w;
        if (w === 2 && used + 2 > W) {
          ch = ' ';
          w = 1;
        }
        if (!curStyle || !sameStyle(curStyle, cell)) {
          const codes = [];
          if (cell.bold) codes.push('1');
          if (cell.dim) codes.push('2');
          if (cell.italic) codes.push('3');
          if (cell.underline) codes.push('4');
          if (cell.inverse) codes.push('7');
          if (cell.strike) codes.push('9');
          if (cell.fg) codes.push(cell.fg);
          if (cell.bg) codes.push(cell.bg);
          out += '\x1b[0m';
          if (!cell.bg && defaultBgAnsi) out += defaultBgAnsi;
          if (!cell.fg && defaultFgAnsi) out += defaultFgAnsi;
          if (codes.length) out += `\x1b[${codes.join(';')}m`;
          curStyle = cell;
        }
        out += ch;
        used += w;
      }
      if (used < W) {
        out += `\x1b[0m${defaultBgAnsi}${' '.repeat(W - used)}`;
      }
      lines[r] = `${out}\x1b[0m`;
    }
    return lines;
  }
}

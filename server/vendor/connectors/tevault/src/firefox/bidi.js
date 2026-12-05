// Minimal WebDriver BiDi client over Node's built-in WebSocket. Loopback only:
// it connects to the port Firefox itself wrote into the vault-owned profile.
export class Bidi {
  constructor(url) { this.url = url; this.nextId = 1; this.pending = new Map(); this.listeners = new Set(); }

  static async connect(url, timeoutMs = 15000) {
    if (!/^ws:\/\/(127\.0\.0\.1|\[::1\]|localhost):\d+\//.test(url)) throw new Error('BiDi endpoint must be loopback.');
    const client = new Bidi(url);
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('BiDi connect timed out.')); }, timeoutMs);
      ws.onopen = () => { clearTimeout(timer); client.ws = ws; resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('BiDi connection failed.')); };
      ws.onmessage = event => client.#dispatch(event.data);
      ws.onclose = () => { for (const { reject: r } of client.pending.values()) r(new Error('BiDi connection closed.')); client.pending.clear(); client.closed = true; };
    });
    return client;
  }

  #dispatch(raw) {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id); this.pending.delete(msg.id);
      // Error text from the browser can echo arguments; keep only the code.
      if (msg.type === 'error') reject(new Error(`BiDi ${msg.error}`)); else resolve(msg.result);
    } else if (msg.type === 'event') for (const fn of this.listeners) fn(msg);
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error('BiDi connection closed.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`BiDi ${method} timed out.`)); }, timeoutMs);
      this.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { try { this.ws.close(); } catch {} }
}

// A page of the GUI without a browser: the web socket of web/window.js and the same screen the page uses.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { operatorHeaders, waitFor } from '../../scripts/lib/feature-lock-preview.mjs';
import { VTScreen } from '../../tui/lib/vt-screen.mjs';

export const { WebSocket } = createRequire(import.meta.url)('../../tui/computer/ws/index.js');

export function openPage(url, { id = crypto.randomBytes(16).toString('hex'), cols = 140, rows = 40, headers = operatorHeaders(url), acknowledge = true } = {}) {
  const screen = new VTScreen(cols, rows), page = { id, bytes: 0, said: [], acknowledge };
  const socket = page.socket = new WebSocket(`${url.replace('http', 'ws')}/api/window?${new URLSearchParams({ id, cols, rows })}`, { headers });
  page.tell = (message) => socket.send(JSON.stringify(message));
  page.lines = () => screen.buf.grid.map((row) => row.map((cell) => cell.ch).join(''));
  page.shows = (text, ms = 20_000) => waitFor(() => page.lines().join('\n').includes(text), `"${text}" on the screen`, ms);
  socket.on('message', (data, binary) => {
    if (!binary) return void page.said.push(JSON.parse(data));
    page.bytes += data.length;
    screen.write(data);
    if (page.acknowledge) page.tell({ seen: page.bytes });
  });
  socket.on('error', () => {});
  page.closed = new Promise((done) => { socket.once('close', done); });
  return page;
}

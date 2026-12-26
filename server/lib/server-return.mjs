// A lead whose model server stopped or restarts goes on by itself when that server answers again. Until then the hub
// only asks the server for its state, which costs no model call. The leads of one server start again a few at a time:
// each one sends its whole conversation first, and all of them together would block the server for minutes.
import { serverAddress } from './model-server.mjs';

export const WAITING_FOR_SERVER = 'Waiting for the model server';
export const WAITING_FOR_OTHERS = 'Waiting for the model server: other leads load their conversations first';

/**
 * `read` asks a server and returns its reading (lib/model-server.mjs). A lead that starts counts as loading until
 * `loaded` is called with its first output or its end, and for `loadMs` at most.
 */
export function createServerReturns({ read, atOnce = 2, loadMs = 240_000, now = Date.now }) {
  const loading = new Map(); // lead id -> { address, until }
  const asking = new Set(); // lead ids
  const others = (leadId, address) => [...loading].filter(([id, row]) => id !== leadId && row.address === address && row.until > now());
  return {
    asks: (leadId) => asking.has(leadId),
    /** Null when the lead may start now, and from then on it counts as loading. Otherwise what it waits for. */
    async ask(leadId, url) {
      asking.add(leadId);
      try {
        const reading = await read(url);
        if (!reading.answers || reading.loading) return WAITING_FOR_SERVER;
        const address = serverAddress(url);
        if (others(leadId, address).length >= atOnce) return WAITING_FOR_OTHERS;
        loading.set(leadId, { address, until: now() + loadMs });
        return null;
      } finally {
        asking.delete(leadId);
      }
    },
    /** The lead has its first output, or its turn is over. True when that made room for another one. */
    loaded: (leadId) => loading.delete(leadId),
  };
}

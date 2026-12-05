// These clients share an event loop with their test hub. A long synchronous
// write can let both ends' idle timers expire before the next request runs.
export function localFetch(url, options = {}) {
  const headers = new Headers(options.headers);
  if (!headers.has('connection')) headers.set('connection', 'close');
  return fetch(url, { ...options, headers });
}

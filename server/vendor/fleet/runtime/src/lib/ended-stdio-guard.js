'use strict';
// A detached hub ends process.stdout after its one ready line (fleet-hub.js). Under systemd, stdout and stderr are
// ONE journal socket, so ending stdout shuts that socket down for writing and every later process.stderr.write fails
// with an asynchronous EPIPE 'error' event. With no listener that event is an uncaught exception: the process exits 1
// and cannot even print why, because stderr is the dead socket (compute-a owner hub, 2026-11-19 09:23-09:31Z, ~20
// silent restarts, each one restarting the TEHarness engine). After the ready line no log line may ever end the hub, so
// both streams get an error listener; a write to the dead socket is simply lost.
function guardEndedStdio(proc = process) {
  for (const stream of [proc.stdout, proc.stderr]) {
    if (!stream || typeof stream.on !== 'function' || stream.__fleetEndedStdioGuard) continue;
    stream.on('error', () => {});
    try { Object.defineProperty(stream, '__fleetEndedStdioGuard', { value: true }); } catch { /* marker only */ }
  }
}
module.exports = { guardEndedStdio };

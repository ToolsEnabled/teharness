import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// Protocol fixtures have streams and a lifecycle, but own no operating-system PID.
export function createFixtureChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    if (child.exitCode !== null) return false;
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => {
      child.emit('exit', 0);
      child.emit('close', 0);
    });
    return true;
  };
  return child;
}

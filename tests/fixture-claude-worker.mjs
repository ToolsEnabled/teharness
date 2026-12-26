/**
 * Workers for tests: a worker is a Claude Code process that the test plays itself. `jobs` holds what each one was asked,
 * and `finish(text)` ends it with that result. Every other program is really started.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';

export function claudeProcesses() {
  const jobs = [];
  const spawnImpl = (program, args, options) => {
    if (!path.basename(program).startsWith('claude')) return spawn(program, args, options);
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
    const emit = (event) => proc.stdout.write(`${JSON.stringify(event)}\n`);
    proc.kill = () => {
      if (proc.exitCode !== null) return;
      proc.exitCode = 0;
      queueMicrotask(() => proc.emit('exit', 0, null));
    };
    proc.stdin.on('data', (data) => {
      jobs.push({
        prompt: JSON.parse(String(data)).message.content[0].text,
        env: options.env,
        finish: (result) => emit({ type: 'result', is_error: false, result, usage: { input_tokens: 2, output_tokens: 3 } }),
      });
      emit({ type: 'system', subtype: 'init', session_id: `worker-thread-${jobs.length}` });
    });
    return proc;
  };
  return { jobs, spawnImpl };
}

export async function addClaude(hub, dir) {
  const account = path.join(dir, 'account');
  fs.mkdirSync(account);
  const added = await hub.api('/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: true, profileDir: account });
  assert.ok(added.status < 300, JSON.stringify(added.json));
}

import { availableParallelism } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { tap } from 'node:test/reporters';

// Each test file may start several real hubs and CLI processes. On busy
// workstations those processes can starve one another's HTTP and turn timers.
const files = process.argv.slice(2);
const tests = run({ files, concurrency: Math.min(availableParallelism(), 4) });
tests.on('test:fail', () => { process.exitCode = 1; });
await pipeline(tests, tap, process.stdout);

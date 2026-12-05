import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { processStartIdentity } = require('../server/vendor/fleet/runtime/src/lib/process-claim-lock.js');

test('processStartIdentity supports darwin ps lstart parsing and zombie/absence handling', () => {
  const calls = [];
  const execLive = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return 'Ss   Thu Dec  3 19:01:23 2026\n';
  };
  const id = processStartIdentity(4242, { platform: 'darwin', execute: execLive });
  assert.equal(id, 'darwin:Thu_Dec_3_19:01:23_2026');
  assert.equal(calls[0].cmd, '/bin/ps');
  assert.deepEqual(calls[0].args, ['-p', '4242', '-o', 'stat=', '-o', 'lstart=']);
  assert.equal(calls[0].opts.env.LC_ALL, 'C');
  assert.equal(calls[0].opts.env.TZ, 'UTC');

  const zombie = processStartIdentity(4242, {
    platform: 'darwin',
    execute: () => 'Z+   Thu Dec  3 19:01:23 2026\n',
  });
  assert.equal(zombie, null);
});

test('processStartIdentity passes -InputFormat None and safe system env to Windows PowerShell', () => {
  const calls = [];
  const execWin = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return 'LIVE=638999999999999999\n';
  };
  const id = processStartIdentity(4242, {
    platform: 'win32',
    execute: execWin,
    environment: {
      SystemRoot: 'C:\\Windows',
      SystemDrive: 'C:',
      ProgramData: 'C:\\ProgramData',
      TEMP: 'C:\\Temp',
      SECRET_TOKEN: 'must-not-leak',
    },
  });
  assert.equal(id, 'win32:638999999999999999');
  assert.ok(calls[0].args.includes('-InputFormat'));
  assert.equal(calls[0].args[calls[0].args.indexOf('-InputFormat') + 1], 'None');
  assert.ok(calls[0].args.includes('-EncodedCommand'));
  const encoded = calls[0].args[calls[0].args.indexOf('-EncodedCommand') + 1];
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
  assert.match(decoded, /\[System\.Diagnostics\.Process\]::GetProcessById\(4242\)/);
  assert.doesNotMatch(decoded, /\bGet-Process\b/);
  assert.equal(calls[0].opts.env.SystemDrive, 'C:');
  assert.equal(calls[0].opts.env.ProgramData, 'C:\\ProgramData');
  assert.equal(calls[0].opts.env.PSModulePath, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules');
  assert.equal(calls[0].opts.env.SECRET_TOKEN, undefined);
});

test('fleet-hub darwin process verification handles spaces, /var -> /private/var, owner actions, and ancestors', () => {
  const { orchestratorLead, isAncestor, workerProcesses } = require('../server/vendor/fleet/runtime/src/lib/fleet-hub.js');
  const realEntry = '/private/var/folders/ab/install prefix/lib/node_modules/@toolsenabled/teharness/server/vendor/fleet/runtime/bin/fleetV6.js';
  const symEntry = '/var/folders/ab/install prefix/lib/node_modules/@toolsenabled/teharness/server/vendor/fleet/runtime/bin/fleetV6.js';
  const fakeRealpath = (p) => {
    if (p === realEntry || p === symEntry) return realEntry;
    throw new Error('ENOENT');
  };

  // Verified one-shot call on darwin with spaces + symlink path
  const callRes = orchestratorLead(555, {
    platform: 'darwin',
    entry: symEntry,
    uid: 501,
    realpath: fakeRealpath,
    execute: () => `501 100 /usr/local/bin/node ${symEntry} call --hub /private/tmp/x\n`,
  });
  assert.equal(callRes.verified, true);
  assert.equal(callRes.nativeOneShotCall, true);

  // Verified owner create on darwin
  const ownerRes = orchestratorLead(556, {
    platform: 'darwin',
    entry: realEntry,
    uid: 501,
    ownerAction: 'issue',
    realpath: fakeRealpath,
    execute: () => `501 100 /usr/local/bin/node ${realEntry} owner create --state-root /private/tmp/s\n`,
  });
  assert.equal(ownerRes.verified, true);

  // Wrong UID fails closed on darwin
  const wrongUid = orchestratorLead(557, {
    platform: 'darwin',
    entry: realEntry,
    uid: 501,
    realpath: fakeRealpath,
    execute: () => `502 100 /usr/local/bin/node ${realEntry} serve\n`,
  });
  assert.equal(wrongUid.verified, false);

  // Ancestor walk & workerProcesses on darwin (including spaces in tree path)
  const psTable = [
    '100 1 /usr/local/bin/node hub',
    '200 100 /usr/local/bin/node worker --mcp /private/tmp/my tree/nodes/node-1/mcp.json',
    '300 200 /usr/bin/python3 helper.py',
  ].join('\n');
  assert.equal(isAncestor(100, { start: 300, platform: 'darwin', execute: () => psTable }), true);
  assert.equal(isAncestor(999, { start: 300, platform: 'darwin', execute: () => psTable }), false);
  const wp = workerProcesses({ rootPid: 100, nodeIds: ['node-1'], platform: 'darwin', execute: () => psTable });
  assert.equal(wp['node-1'].pid, 200);
  assert.equal(wp['node-1'].total, 1);

  // fleet-request-facts lineage on darwin walks parent chain via /bin/ps
  const { lineage } = require('../server/vendor/fleet/runtime/src/lib/fleet-request-facts.js');
  assert.deepEqual(
    lineage(300, { platform: 'darwin', execute: () => '100 1\n200 100\n300 200\n' }),
    [300, 200, 100],
  );
});

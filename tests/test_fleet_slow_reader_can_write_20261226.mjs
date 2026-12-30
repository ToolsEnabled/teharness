#!/usr/bin/env node
/**
 * Workers on a local graphics card can take minutes to read. When several of them read the same file, each read is
 * leased for only a minute. A read whose bytes are still the same must not block a later write; a changed one must.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { createByteAuthority, CONTENDED_LEASE_MS, SOLO_LEASE_MS } = createRequire(import.meta.url)(
  '../server/vendor/fleet/runtime/src/lib/region-holds/byte-authority.js');

// The disk side, kept to the bare minimum: this test is about when the authority lets a write through.
const disk = {
  materialize: (file) => {
    if (!fs.existsSync(file)) return { present: false };
    const { dev, ino } = fs.statSync(file, { bigint: true });
    return { present: true, bytes: fs.readFileSync(file), identity: `${dev}:${ino}` };
  },
  prepareCreate: ({ stagingPath, after, afterSha256 }) => {
    fs.writeFileSync(stagingPath, after, { flag: 'wx' });
    const { dev, ino } = fs.statSync(stagingPath, { bigint: true });
    return { stagingPath, device: String(dev), inode: String(ino), sha256: afterSha256, bytes: after.length };
  },
  publish: ({ publicationMode, publicationPath, createPreparation, after }) => {
    if (publicationMode === 'create-only') fs.renameSync(createPreparation.stagingPath, publicationPath);
    else fs.writeFileSync(publicationPath, after);
    return { published: true, publicationMode };
  },
  reconcileCreateStage: () => ({ reconciled: true }),
};

function setup(t) {
  const cacheRoot = path.join(os.homedir(), '.cache');
  fs.mkdirSync(cacheRoot, { recursive: true });
  const base = fs.realpathSync(fs.mkdtempSync(path.join(cacheRoot, 'fleet-slow-reader-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  let clock = 1_800_000_000_000;
  // The same options as the host tools of a Fleet worker, with a clock the test can move.
  const authority = createByteAuthority({ stateRoot: path.join(base, 'state'), storeName: 'byte-coordination-host', now: () => clock,
    readSetScope: 'task', writeRequiresObservation: true, observeOwnWrites: true, ...disk });
  const worker = (letter) => {
    const owner = letter.repeat(64);
    const binding = { principal: `worker:${owner}`, runtimeScopeId: `file-task-${owner}-1`, scopeKind: 'fleet-task', taskOwnerId: owner, taskRevision: 1 };
    return {
      read: (file, startByte, endByte) => authority.observeRead({ binding, resource: file, startByte, endByte }),
      write: (file, text) => authority.applyWrite({ binding, resource: file, bytes: Buffer.from(text) }),
      patch: (file, was, now) => authority.applyPatch({ binding, resource: file, derivePatch: ({ bytes }) => {
        const startByte = bytes.indexOf(was);
        return { startByte, endByte: startByte + was.length, replacement: Buffer.from(now) };
      } }),
    };
  };
  const file = (name, text) => { const p = path.join(base, name); if (text !== undefined) fs.writeFileSync(p, text); return p; };
  return { file, one: worker('a'), two: worker('b'), later: (ms) => { clock += ms; } };
}
const stale = (reason) => (error) => error.code === 'BYTE_READ_SET_STALE' && error.details.repairs.every((r) => r.reason === reason);

test('two workers that read the same unchanged file for minutes can both save their results', async (t) => {
  const { file, one, two, later } = setup(t);
  const book = file('handbook.txt', 'rule one\nrule two\n');
  await one.read(book, 0, 9); await two.read(book, 0, 9);
  later(CONTENDED_LEASE_MS * 5);
  await one.read(book, 9, 18); await two.read(book, 9, 18);
  later(CONTENDED_LEASE_MS * 5);
  await one.write(file('result_01.json'), '1'); await two.write(file('result_02.json'), '2');
  later(SOLO_LEASE_MS * 2);
  await one.write(file('result_01.json'), '1 checked');   // its own file, saved two hours ago
  assert.equal(fs.readFileSync(file('result_01.json'), 'utf8'), '1 checked');
  assert.equal(fs.readFileSync(file('result_02.json'), 'utf8'), '2');
});

test('an old read of an unchanged file still allows an edit of that file', async (t) => {
  const { file, one, two, later } = setup(t);
  const book = file('notes.txt', 'rule one\nrule two\n');
  await one.read(book); await two.read(book);
  later(CONTENDED_LEASE_MS * 5);
  await one.patch(book, 'two', '2');
  assert.equal(fs.readFileSync(book, 'utf8'), 'rule one\nrule 2\n');
});

test('a file that did change still blocks the write, however old the read is', async (t) => {
  const { file, one, two, later } = setup(t);
  const book = file('handbook.txt', 'rule one\nrule two\n');
  await one.read(book); await two.read(book);
  later(CONTENDED_LEASE_MS * 5);
  await two.patch(book, 'two', '2');
  await assert.rejects(one.write(file('result_01.json'), '1'), stale('MEDIATED_WRITE'));
  assert.equal(fs.existsSync(file('result_01.json')), false);
  fs.writeFileSync(book, 'other rules\n');   // changed behind the back of both
  await assert.rejects(two.write(file('result_02.json'), '2'), stale('UNMEDIATED_CHANGE'));
  await two.read(book);
  await two.write(file('result_02.json'), '2');
});

test('replacing a file that was never read is still refused', async (t) => {
  const { file, one } = setup(t);
  await assert.rejects(one.write(file('theirs.txt', 'text'), 'mine'), (error) => error.code === 'BYTE_READ_REQUIRED');
});

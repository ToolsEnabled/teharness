// Alt+A account list: removing a synced CLI account removes its mirrored copies and stays removed when the
// background account sync runs again; adding an account back by hand clears that, and a new isolated profile
// gets the right vendor sign-in command.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-alt-a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const computers = new Set(['local', 'workstation-01']);
  const store = createLocalTeloginsStore({
    stateDir: dir,
    computerExists: (id) => computers.has(id),
    remoteCliInstalled: () => true,
    deferCliDiscovery: true,
  });
  return { dir, store };
}

const LOCAL = {
  action: 'upsert', id: 'tl-codex-team', provider: 'codex', label: 'Codex — team seat',
  computerId: 'local', enabled: true, catalog: { status: 'ready' },
};
const MIRROR = {
  action: 'upsert', id: 'trs-cccccccccccccccccccccccccccccccc', provider: 'codex', label: 'Codex — team seat',
  computerId: 'workstation-01', profileDir: '/home/user/homes/team', enabled: true, catalog: { status: 'ready' },
};
const KEEP = {
  action: 'upsert', id: 'tl-codex-main', provider: 'codex', label: 'Codex — main',
  computerId: 'local', enabled: true, catalog: { status: 'ready' },
};

const ids = (store) => store.getPublicSnapshot().accounts.map((a) => a.id);
const allIds = (store) => store.listCliAccounts('codex', 'local').concat(store.listCliAccounts('codex', 'workstation-01')).map((a) => a.id);

test('removing a synced account removes its mirrored copies and keeps it removed across later syncs', (t) => {
  const { dir, store } = makeStore(t);
  for (const row of [LOCAL, MIRROR, KEEP]) assert.equal(store.applyMutation(row).ok, true);

  const removed = store.applyMutation({ action: 'remove', id: LOCAL.id });
  assert.equal(removed.ok, true);
  assert.deepEqual([...removed.result.removedIds].sort(), [LOCAL.id, MIRROR.id].sort());
  assert.ok(!allIds(store).includes(LOCAL.id));
  assert.ok(!allIds(store).includes(MIRROR.id), 'the mirrored copy on the other computer is removed too');
  assert.ok(allIds(store).includes(KEEP.id), 'other accounts are untouched');

  // The background sync re-sends the same rows: they are skipped with ok so the sync itself does not fail.
  for (const row of [LOCAL, MIRROR]) {
    const again = store.applyMutation(row);
    assert.equal(again.ok, true);
    assert.equal(again.skipped, 'removed_in_alt_a');
    assert.equal(again.result.skipped, 'removed_in_alt_a', 'the HTTP route passes only result to the account sync');
  }
  assert.ok(!allIds(store).includes(LOCAL.id) && !allIds(store).includes(MIRROR.id));

  // The removal is saved with the settings, so a restart keeps it.
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'telogins-local.json'), 'utf8'));
  assert.deepEqual(saved.removedSynced.map((r) => [r.provider, r.label]), [['codex', 'codex — team seat']]);
  const reopened = createLocalTeloginsStore({ stateDir: dir, deferCliDiscovery: true });
  assert.equal(reopened.applyMutation(LOCAL).skipped, 'removed_in_alt_a');
});

test('adding a removed account back by hand clears the removal; restore_removed lets the sync add it again', (t) => {
  const { store } = makeStore(t);
  for (const row of [LOCAL, KEEP]) store.applyMutation(row);
  store.applyMutation({ action: 'remove', id: LOCAL.id });

  const byHand = store.applyMutation({ ...LOCAL, userAction: true });
  assert.equal(byHand.ok, true);
  assert.equal(byHand.skipped, undefined);
  assert.ok(allIds(store).includes(LOCAL.id));

  store.applyMutation({ action: 'remove', id: LOCAL.id });
  assert.equal(store.applyMutation(LOCAL).skipped, 'removed_in_alt_a');
  const restored = store.applyMutation({ action: 'restore_removed', provider: 'codex', label: LOCAL.label });
  assert.equal(restored.ok, true);
  assert.equal(restored.result.cleared, 1);
  assert.equal(store.applyMutation(LOCAL).skipped, undefined);
  assert.ok(allIds(store).includes(LOCAL.id));
});

test('accounts added by hand (not synced) are not remembered as removed, and the last account cannot be removed', (t) => {
  const { store } = makeStore(t);
  const enrolled = store.applyMutation({ action: 'enroll_profile', provider: 'codex', slug: 'work', label: 'Codex — work', userAction: true });
  assert.equal(enrolled.ok, true);
  assert.equal(enrolled.result.id, 'acc-codex-work');
  const removed = store.applyMutation({ action: 'remove', id: 'acc-codex-work' });
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.result.removedIds, ['acc-codex-work']);
  const again = store.applyMutation({ action: 'enroll_profile', provider: 'codex', slug: 'work', label: 'Codex — work', userAction: true });
  assert.equal(again.ok, true);
  assert.ok(ids(store).includes('acc-codex-work'));

  for (const id of ids(store)) store.applyMutation({ action: 'remove', id });
  assert.ok(ids(store).length >= 1, 'at least one account always remains');
  const last = ids(store)[0];
  const refused = store.applyMutation({ action: 'remove', id: last });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'cannot_remove_last_account');
});

test('a new isolated profile gets the current vendor sign-in command, returned to clients in result', (t) => {
  const { store } = makeStore(t);
  const expected = { codex: ['login'], claude: ['auth', 'login'], grok: ['login'] };
  for (const [provider, args] of Object.entries(expected)) {
    const enrolled = store.applyMutation({ action: 'enroll_profile', provider, slug: 'one', label: `${provider} one`, userAction: true });
    assert.equal(enrolled.ok, true, JSON.stringify(enrolled));
    const shown = store.launchLogin(enrolled.result.id, { spawn: false });
    assert.equal(shown.ok, true);
    assert.deepEqual(shown.result.args, args);
    assert.equal(shown.result.spawned, false);
    assert.equal(shown.result.profileDir, enrolled.result.profileDir);

    const calls = [];
    const fakeSpawn = (cmd, argv, opts) => {
      calls.push({ cmd, argv, env: opts.env });
      const child = new EventEmitter();
      child.pid = 4242;
      child.unref = () => {};
      return child;
    };
    const opened = store.launchLogin(enrolled.result.id, { spawn: true, spawnImpl: fakeSpawn, env: { PATH: process.env.PATH || '' } });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.result.spawned, true);
    assert.equal(opened.result.pid, 4242);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].env.HOME, enrolled.result.profileDir);
  }
});

test('a second process reading the same settings file sees removals made elsewhere and never writes them back', (t) => {
  const { dir, store: hub } = makeStore(t);
  for (const row of [LOCAL, KEEP]) hub.applyMutation(row);
  // A long-lived reader (for example the account MCP connector) opens the same file.
  const reader = createLocalTeloginsStore({ stateDir: dir, deferCliDiscovery: true });
  assert.ok(reader.getPublicSnapshot().accounts.some((a) => a.id === LOCAL.id));

  assert.equal(hub.applyMutation({ action: 'remove', id: LOCAL.id }).ok, true);
  assert.ok(!reader.getPublicSnapshot().accounts.some((a) => a.id === LOCAL.id), 'the reader no longer serves the removed account');

  // A change made through the second store starts from the latest file, so the removed account does not come back.
  assert.equal(reader.applyMutation({ action: 'toggle', id: KEEP.id, enabled: false }).ok, true);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'telogins-local.json'), 'utf8'));
  assert.ok(!saved.accounts.some((a) => a.id === LOCAL.id));
  assert.equal(saved.accounts.find((a) => a.id === KEEP.id).enabled, false);
  assert.equal(hub.getPublicSnapshot().accounts.find((a) => a.id === KEEP.id).enabled, false, 'the hub sees the reader change');
});

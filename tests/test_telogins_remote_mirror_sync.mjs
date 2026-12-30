import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createLocalTeloginsStore } from "../server/lib/telogins-local.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("toggling or updating tl-* mirrors enabled and lastResort atomically to synced trs-* remote seats", (t) => {
  const dir = makeTempDir("teharness-mirror-sync-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remoteComputers = new Set(["local", "workstation-01"]);
  const store = createLocalTeloginsStore({
    stateDir: dir,
    computerExists: (cid) => remoteComputers.has(cid),
    remoteCliInstalled: () => true,
  });

  const addLocalA = store.applyMutation({
    action: "upsert",
    id: "tl-antigravity-alpha",
    provider: "antigravity",
    label: "Antigravity — alpha@example.com",
    computerId: "local",
    enabled: true,
    lastResort: true,
    fallbackOnly: true,
    catalog: { status: "ready", remainingPct: 75 },
  });
  assert.equal(addLocalA.ok, true);

  const addLocalB = store.applyMutation({
    action: "upsert",
    id: "tl-antigravity-beta",
    provider: "antigravity",
    label: "Antigravity — beta@example.com",
    computerId: "local",
    enabled: true,
    catalog: { status: "ready", remainingPct: 70 },
  });
  assert.equal(addLocalB.ok, true);

  const addRemoteA = store.applyMutation({
    action: "upsert",
    id: "trs-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    provider: "antigravity",
    label: "Antigravity — alpha@example.com",
    computerId: "workstation-01",
    profileDir: "/home/user/homes/alpha",
    enabled: false,
    lastResort: true,
    fallbackOnly: true,
    catalog: { status: "ready", remainingPct: 75 },
  });
  assert.equal(addRemoteA.ok, true);

  const addRemoteB = store.applyMutation({
    action: "upsert",
    id: "trs-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    provider: "antigravity",
    label: "Antigravity — beta@example.com",
    computerId: "workstation-01",
    profileDir: "/home/user/homes/beta",
    enabled: true,
    catalog: { status: "ready", remainingPct: 70 },
  });
  assert.equal(addRemoteB.ok, true);

  // Toggling tl-* off then on must mirror enabled onto trs-* (preventing hidden disabled trs-* deadlock)
  store.applyMutation({ action: "toggle", id: "tl-antigravity-alpha", enabled: false });
  assert.equal(
    store.listCliAccounts("antigravity", "workstation-01").find((a) => a.id === "trs-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").enabled,
    false
  );
  store.applyMutation({ action: "toggle", id: "tl-antigravity-alpha", enabled: true });
  assert.equal(
    store.listCliAccounts("antigravity", "workstation-01").find((a) => a.id === "trs-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").enabled,
    true
  );

  // Updating lastResort=false on tl-* mirrors to trs-* too
  store.applyMutation({ action: "update", id: "tl-antigravity-alpha", lastResort: false, fallbackOnly: false });
  const rawAfterUpdate = JSON.parse(fs.readFileSync(store.filePath, "utf8"));
  const remoteA = rawAfterUpdate.accounts.find((a) => a.id === "trs-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(remoteA.lastResort, false);
  assert.equal(remoteA.fallbackOnly, false);

  // Marking local account limited immediately marks its remote trs-* sibling limited,
  // so remote selection rotates straight to beta without hitting the exhausted alpha account.
  const nowMs = Date.now();
  const futureIso = new Date(nowMs + 3600_000).toISOString();
  store.markAccountLimited("tl-antigravity-alpha", { untilIso: futureIso, reason: "5h quota reached", nowMs });
  const pickedRemote = store.pickCliAccount("antigravity", null, "workstation-01", { nowMs });
  assert.equal(pickedRemote.account?.id, "trs-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");

  // Clearing limit on tl-* clears the remote trs-* mirror too
  store.clearAccountLimit("tl-antigravity-alpha");
  const listAfterClear = store.listCliAccounts("antigravity", "workstation-01", { nowMs });
  assert.equal(listAfterClear.find((a) => a.id === "trs-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").isLimited, false);
});

test("reordering tl-* accounts aligns trs-* mirror priority order and clears stale lastResort on both", (t) => {
  const dir = makeTempDir("teharness-mirror-order-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remoteComputers = new Set(["local", "workstation-01"]);
  const store = createLocalTeloginsStore({
    stateDir: dir,
    computerExists: (cid) => remoteComputers.has(cid),
    remoteCliInstalled: () => true,
  });

  store.applyMutation({
    action: "upsert",
    id: "tl-antigravity-first",
    provider: "antigravity",
    label: "Antigravity — first@example.com",
    computerId: "local",
    enabled: true,
    catalog: { status: "ready", remainingPct: 70 },
  });
  store.applyMutation({
    action: "upsert",
    id: "tl-antigravity-second",
    provider: "antigravity",
    label: "Antigravity — second@example.com",
    computerId: "local",
    enabled: true,
    lastResort: true,
    fallbackOnly: true,
    catalog: { status: "ready", remainingPct: 72 },
  });
  store.applyMutation({
    action: "upsert",
    id: "trs-11111111111111111111111111111111",
    provider: "antigravity",
    label: "Antigravity — first@example.com",
    computerId: "workstation-01",
    profileDir: "/home/user/homes/first",
    enabled: true,
    catalog: { status: "ready", remainingPct: 70 },
  });
  store.applyMutation({
    action: "upsert",
    id: "trs-22222222222222222222222222222222",
    provider: "antigravity",
    label: "Antigravity — second@example.com",
    computerId: "workstation-01",
    profileDir: "/home/user/homes/second",
    enabled: true,
    lastResort: true,
    fallbackOnly: true,
    catalog: { status: "ready", remainingPct: 72 },
  });

  // Promote second above first
  store.applyMutation({ action: "reorder", id: "tl-antigravity-second", direction: "up" });
  const raw = JSON.parse(fs.readFileSync(store.filePath, "utf8"));
  const remoteIds = raw.accounts.filter((a) => a.computerId === "workstation-01").map((a) => a.id);
  assert.deepEqual(remoteIds, [
    "trs-22222222222222222222222222222222",
    "trs-11111111111111111111111111111111",
  ]);
  const remSecond = raw.accounts.find((a) => a.id === "trs-22222222222222222222222222222222");
  assert.equal(remSecond.lastResort, false);
  assert.equal(remSecond.fallbackOnly, false);
});

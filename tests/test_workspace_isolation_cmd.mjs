#!/usr/bin/env node
/**
 * test_workspace_isolation_cmd.mjs — Unit, E2E Hub, TUI, and Web tests for:
 *   - Unified per-workspace isolation policy (Knowledge, TEVault, TELogins, Local Encryption, Passkey)
 *   - Backward compatibility with existing workspaces (host Knowledge/TEVault + all TELogins seats)
 *   - Fail-closed TELogins seat filtering across local & paired computers
 *   - GET/PATCH /api/workspaces/:id/isolation (validation, non-downgrade, atomic save, restart persistence)
 *   - TUI /isolation command & modal + Web /isolation parser & strict HTML escaping
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { healthyResources } from "./fixture-resources.mjs";
import { loadTui, loadFunctions, readSource } from "./ui-vm.mjs";
import { createHarnessServer } from "../server/teharness-server.mjs";
import { createLocalTeloginsStore } from "../server/lib/telogins-local.mjs";
import { resolveWorkspaceVault } from "../server/lib/workspace-vault.mjs";
import {
  resolveWorkspaceIsolation,
  isAccountAllowedInWorkspace,
  filterAccountsForWorkspace,
  validateWorkspaceIsolationPatch,
  parseIsolationCommandArgs,
  formatWorkspaceIsolationSummary,
  deduplicateTeloginsPublicAccounts,
} from "../server/lib/workspace-isolation.mjs";

function makeTempDir(prefix = "teharness-iso-") {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test("backward compatibility: existing workspaces default to all TELogins seats & preserve explicit host modes", () => {
  const legacyPersonal = {
    id: "ws-personal",
    name: "Personal",
    knowledgeMode: "host",
    isolationMode: "microvm-luks2",
    passkeySharing: "inherit",
  };
  const isoPersonal = resolveWorkspaceIsolation(legacyPersonal);
  assert.equal(isoPersonal.knowledgeMode, "host");
  assert.equal(isoPersonal.tevaultMode, "host"); // Non-fenced Tier 3 honors shared host TEVault unless isolatedVault/tevaultMode=isolated
  assert.equal(isoPersonal.teloginsMode, "all");
  assert.equal(resolveWorkspaceIsolation({ ...legacyPersonal, isolatedVault: true }).tevaultMode, "isolated");
  assert.equal(isoPersonal.encryptionMode, "microvm-luks2");
  assert.equal(isoPersonal.isolationMode, "microvm-luks2");
  assert.equal(isoPersonal.filesEncryptedAtRest, true);
  assert.equal(isoPersonal.passkeySharing, "inherit");

  const legacyDesktop = {
    id: "ws-desktop",
    name: "Desktop",
    knowledgeMode: "host",
    isolationMode: "standard",
    passkeySharing: "inherit",
  };
  const isoDesktop = resolveWorkspaceIsolation(legacyDesktop);
  assert.equal(isoDesktop.knowledgeMode, "host");
  assert.equal(isoDesktop.tevaultMode, "host");
  assert.equal(isoDesktop.teloginsMode, "all");
  assert.equal(isoDesktop.encryptionMode, "standard");
  assert.equal(isoDesktop.filesEncryptedAtRest, false);

  // Explicit tevaultMode:"host" overrides Tier 2/3 default while fencedFolder stays locked isolated
  const stateDir = "/tmp/teharness-vault-check";
  const explicitHost = { id: "ws-exp", isolationMode: "microvm-luks2", tevaultMode: "host" };
  assert.equal(resolveWorkspaceIsolation(explicitHost).tevaultMode, "host");
  const vaultHost = resolveWorkspaceVault({ stateDir, workspaces: [explicitHost], workspaceId: "ws-exp" });
  assert.equal(vaultHost.vaultScope, "user");
  assert.equal(vaultHost.vaultDir, null);

  const explicitIso = { id: "ws-iso", isolationMode: "standard", tevaultMode: "isolated" };
  const vaultIso = resolveWorkspaceVault({ stateDir, workspaces: [explicitIso], workspaceId: "ws-iso" });
  assert.equal(vaultIso.vaultScope, "workspace:ws-iso");
  assert.equal(vaultIso.vaultDir, path.join(stateDir, "vault", "workspaces", "ws-iso"));

  const fenced = { id: "ws-fence", fencedFolder: "/tmp/fenced", tevaultMode: "host", knowledgeMode: "host" };
  const isoFenced = resolveWorkspaceIsolation(fenced);
  assert.equal(isoFenced.knowledgeMode, "isolated");
  assert.equal(isoFenced.tevaultMode, "isolated");
  assert.equal(isoFenced.teloginsMode, "all"); // Unconfigured fenced workspace keeps seats open until teloginsMode/teloginsAccounts set
  assert.equal(isoFenced.locked.knowledge, true);
  assert.equal(isoFenced.locked.tevault, true);
  const fencedScoped = { ...fenced, teloginsAccounts: ["acc-local-1"] };
  assert.equal(resolveWorkspaceIsolation(fencedScoped).teloginsMode, "workspace");
});

test("TELogins seat filtering works across paired computers and fails closed when restricted", (t) => {
  const accounts = [
    { id: "acc-local-1", provider: "codex", computerId: "local", enabled: true },
    { id: "acc-local-2", provider: "claude", computerId: "local", enabled: true },
    { id: "acc-win-1", provider: "codex", computerId: "comp-win", enabled: true },
    { id: "acc-mac-1", provider: "claude", computerId: "comp-mac", enabled: true },
  ];

  // Mode "all": every account across all paired computers is authorized
  const wsAll = {
    id: "ws-all",
    teloginsMode: "all",
    computers: [{ computerId: "local" }, { computerId: "comp-win" }],
  };
  assert.equal(filterAccountsForWorkspace(accounts, wsAll).length, 4);
  for (const a of accounts) assert.equal(isAccountAllowedInWorkspace(a, wsAll), true);

  // Mode "workspace": only allowlisted accounts on attached computers are authorized
  const wsScoped = {
    id: "ws-scoped",
    teloginsMode: "workspace",
    teloginsAccounts: ["acc-local-1", "acc-win-1", "acc-mac-1"],
    computers: [{ computerId: "local" }, { computerId: "comp-win" }],
  };
  const filtered = filterAccountsForWorkspace(accounts, wsScoped);
  assert.deepEqual(filtered.map((a) => a.id), ["acc-local-1", "acc-win-1"]); // acc-mac-1 excluded because comp-mac not attached!
  assert.equal(isAccountAllowedInWorkspace(accounts[1], wsScoped), false);
  assert.equal(isAccountAllowedInWorkspace(accounts[3], wsScoped), false);

  // Fail-closed teloginsStore enforcement: empty allowedAccountIds NEVER falls back to host CLI login
  const dir = makeTempDir("teharness-tl-iso-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createLocalTeloginsStore({ stateDir: dir });
  const snap = store.getPublicSnapshot();
  const codexAcc = snap.accounts.find((a) => a.provider === "codex" && a.authKind === "local-cli");
  assert.ok(codexAcc, "fixture store has a local codex CLI account");

  const deniedVal = store.validateCliAccount("codex", codexAcc.id, "local", { allowedAccountIds: new Set(["other-id"]) });
  assert.equal(deniedVal.ok, false);
  assert.equal(deniedVal.error, "account_not_in_workspace");

  const allowedVal = store.validateCliAccount("codex", codexAcc.id, "local", { allowedAccountIds: new Set([codexAcc.id]) });
  assert.equal(allowedVal.ok, true);

  const emptyPick = store.pickCliAccount("codex", null, "local", { allowedAccountIds: new Set() });
  assert.equal(emptyPick.known, true, "must fail closed rather than falling back to default host login");
  assert.equal(emptyPick.account, null);
  assert.equal(emptyPick.workspaceRestricted, true);

  const emptyBalanced = store.pickBalancedCliAccount("local", { allowedAccountIds: new Set() });
  assert.equal(emptyBalanced.account, null);

  const emptyCont = store.subscriptionContinuation("local", { provider: "codex", allowedAccountIds: new Set() });
  assert.equal(emptyCont.account, null);
});

test("validateWorkspaceIsolationPatch & parseIsolationCommandArgs enforce enums, fencing, and non-downgrade", () => {
  const existing = {
    id: "ws-1",
    name: "Alpha",
    knowledgeMode: "host",
    tevaultMode: "host",
    teloginsMode: "all",
    isolationMode: "encrypted-folder",
  };

  // Non-object rejected
  assert.equal(validateWorkspaceIsolationPatch(null, existing).status, 400);
  // Invalid enums rejected
  assert.equal(validateWorkspaceIsolationPatch({ knowledgeMode: "bogus" }, existing).status, 400);
  assert.equal(validateWorkspaceIsolationPatch({ tevaultMode: "cloud" }, existing).status, 400);
  assert.equal(validateWorkspaceIsolationPatch({ teloginsMode: "public" }, existing).status, 400);
  assert.equal(validateWorkspaceIsolationPatch({ encryptionMode: "hsm" }, existing).status, 400);
  assert.equal(validateWorkspaceIsolationPatch({ passkeySharing: "always" }, existing).status, 400);
  assert.equal(validateWorkspaceIsolationPatch({ teloginsAccounts: "not-array" }, existing).status, 400);
  assert.equal(validateWorkspaceIsolationPatch({ encryptionMode: "standard", isolationMode: "microvm-luks2" }, existing).status, 400);

  // Downgrade from encrypted-folder -> standard refused (409)
  const down = validateWorkspaceIsolationPatch({ encryptionMode: "standard" }, existing);
  assert.equal(down.ok, false);
  assert.equal(down.status, 409);
  assert.equal(down.error, "ISOLATION_DOWNGRADE_REFUSED");

  // Upgrade to microvm-luks2 preserves explicit user host Knowledge/TEVault!
  const up = validateWorkspaceIsolationPatch({ encryptionMode: "microvm-luks2" }, existing);
  assert.equal(up.ok, true);
  assert.equal(up.isolation.encryptionMode, "microvm-luks2");
  assert.equal(up.isolation.knowledgeMode, "host");
  assert.equal(up.isolation.tevaultMode, "host");

  // Fenced workspace refuses host knowledge/tevault
  const fenced = { id: "ws-f", fencedFolder: "/tmp/f", isolationMode: "encrypted-folder" };
  assert.equal(validateWorkspaceIsolationPatch({ knowledgeMode: "host" }, fenced).status, 400);
  assert.equal(validateWorkspaceIsolationPatch({ tevaultMode: "host" }, fenced).status, 400);

  // Command parser coverage
  assert.deepEqual(parseIsolationCommandArgs(""), { ok: true, action: "open", workspaceId: null, patch: {} });
  assert.deepEqual(parseIsolationCommandArgs("status"), { ok: true, action: "status", workspaceId: null, patch: {} });
  const parsed = parseIsolationCommandArgs("ws=ws-1 knowledge=isolated vault=host logins=workspace enc=luks2 passkey=off accounts=a1,a2");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.action, "patch");
  assert.equal(parsed.workspaceId, "ws-1");
  assert.deepEqual(parsed.patch, {
    knowledgeMode: "isolated",
    tevaultMode: "host",
    teloginsMode: "workspace",
    encryptionMode: "microvm-luks2",
    passkeySharing: "off",
    teloginsAccounts: ["a1", "a2"],
  });
  assert.equal(parseIsolationCommandArgs("unknown=1").ok, false);
  assert.equal(parseIsolationCommandArgs("knowledge=nope").ok, false);
  const summary = formatWorkspaceIsolationSummary("Alpha", up.isolation);
  assert.match(summary, /Alpha/);
  assert.match(summary, /Knowledge:host/);
  assert.match(summary, /TELogins:all/);
  assert.match(summary, /MicroVM\+LUKS2/);
});

test("Hub E2E: GET/PATCH /api/workspaces/:id/isolation, restart persistence, and TELogins seat enforcement", async (t) => {
  const dir = makeTempDir("teharness-iso-e2e-");
  const wsDir = path.join(dir, "repo");
  fs.mkdirSync(wsDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const startHub = async () => {
    const srv = createHarnessServer({
      port: 0,
      host: "127.0.0.1",
      stateDir: dir,
      defaultWorkspace: wsDir,
      execMode: "preview",
      connectConfig: {},
      localLlmUrl: "http://127.0.0.1:0",
      readResources: healthyResources,
    });
    const { url: baseUrl } = await srv.listen();
    return { srv, baseUrl };
  };

  const reqJson = async (baseUrl, route, method = "GET", body = undefined) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  let hub = await startHub();
  t.after(() => hub.srv.close().catch(() => {}));

  // Create a clean workspace
  const created = await reqJson(hub.baseUrl, "/api/workspaces", "POST", {
    action: "upsert",
    id: "ws-iso-test",
    name: "Iso Test",
    path: wsDir,
    computerId: "local",
    knowledgeMode: "host",
  });
  assert.equal(created.status, 200);

  // Add a second codex local-cli seat so we have 2 distinct accounts (accA & accB)
  const addProfileDir = path.join(dir, "codex-seat-2");
  fs.mkdirSync(addProfileDir, { recursive: true });
  const addAcc = await reqJson(hub.baseUrl, "/api/telogins", "POST", {
    action: "add",
    provider: "codex",
    label: "Codex Seat B",
    profileDir: addProfileDir,
    enabled: true,
  });
  assert.equal(addAcc.status, 200);

  // GET /api/workspaces/ws-iso-test/isolation returns clean sanitized metadata
  const get1 = await reqJson(hub.baseUrl, "/api/workspaces/ws-iso-test/isolation");
  assert.equal(get1.status, 200);
  assert.equal(get1.json.ok, true);
  assert.equal(get1.json.workspaceId, "ws-iso-test");
  assert.equal(get1.json.isolation.knowledgeMode, "host");
  assert.equal(get1.json.isolation.tevaultMode, "host");
  assert.equal(get1.json.isolation.teloginsMode, "all");
  assert.equal(get1.json.isolation.encryptionMode, "standard");
  const codexSeats = get1.json.availableAccounts.filter((a) => a.provider === "codex" && a.enabled);
  assert.ok(codexSeats.length >= 2, "expected at least 2 enabled codex seats");
  for (const a of get1.json.availableAccounts) {
    assert.equal(Object.hasOwn(a, "profileDir"), false, "must not expose raw profileDir paths");
    assert.equal(Object.hasOwn(a, "apiKey"), false, "must not expose secrets");
    assert.equal(a.allowed, true, "all seats allowed when teloginsMode=all");
  }
  const [seatA, seatB] = codexSeats;

  // 404 on unknown workspace, 405 on DELETE, 400 on invalid enum
  assert.equal((await reqJson(hub.baseUrl, "/api/workspaces/nope-ws/isolation")).status, 404);
  assert.equal((await reqJson(hub.baseUrl, "/api/workspaces/ws-iso-test/isolation", "DELETE")).status, 405);
  assert.equal((await reqJson(hub.baseUrl, "/api/workspaces/ws-iso-test/isolation", "PATCH", { teloginsMode: "bad" })).status, 400);

  // PATCH isolation: restrict TELogins to [seatA], set tevault=isolated, encryption=encrypted-folder, passkey=off
  const patch1 = await reqJson(hub.baseUrl, "/api/workspaces/ws-iso-test/isolation", "PATCH", {
    knowledgeMode: "host",
    tevaultMode: "isolated",
    teloginsMode: "workspace",
    teloginsAccounts: [seatA.id],
    encryptionMode: "encrypted-folder",
    passkeySharing: "off",
  });
  assert.equal(patch1.status, 200);
  assert.equal(patch1.json.isolation.knowledgeMode, "host");
  assert.equal(patch1.json.isolation.tevaultMode, "isolated");
  assert.equal(patch1.json.isolation.teloginsMode, "workspace");
  assert.deepEqual(patch1.json.isolation.teloginsAccounts, [seatA.id]);
  assert.equal(patch1.json.isolation.encryptionMode, "encrypted-folder");
  assert.equal(patch1.json.isolation.passkeySharing, "off");

  // Downgrade encryption from encrypted-folder -> standard MUST fail with 409
  const downgrade = await reqJson(hub.baseUrl, "/api/workspaces/ws-iso-test/isolation", "PATCH", {
    encryptionMode: "standard",
  });
  assert.equal(downgrade.status, 409);
  assert.equal(downgrade.json.error, "ISOLATION_DOWNGRADE_REFUSED");

  // TELogins enforcement on POST /api/leads: seatB rejected (400 account_not_in_workspace), seatA accepted (200)
  const leadDenied = await reqJson(hub.baseUrl, "/api/leads", "POST", {
    name: "Lead Denied",
    workspaceId: "ws-iso-test",
    workspace: wsDir,
    computerId: "local",
    provider: "codex",
    accountId: seatB.id,
  });
  assert.equal(leadDenied.status, 400);
  assert.equal(leadDenied.json.error, "account_not_in_workspace");

  const leadOk = await reqJson(hub.baseUrl, "/api/leads", "POST", {
    name: "Lead Allowed",
    workspaceId: "ws-iso-test",
    workspace: wsDir,
    computerId: "local",
    provider: "codex",
    accountId: seatA.id,
  });
  assert.equal(leadOk.status, 201);

  // PATCH lead trying to switch to disallowed seatB also rejected
  const leadId = leadOk.json.lead.id;
  const patchLeadDenied = await reqJson(hub.baseUrl, `/api/leads/${leadId}`, "PATCH", {
    accountId: seatB.id,
  });
  assert.equal(patchLeadDenied.status, 400);
  assert.equal(patchLeadDenied.json.error, "account_not_in_workspace");

  // Worker dispatch on the same workspace also refuses disallowed seatB (400 account_not_in_workspace)
  const workerDenied = await reqJson(hub.baseUrl, `/api/leads/${leadId}/workers`, "POST", {
    title: "Blocked Worker",
    objective: "Check seat policy",
    computerId: "local",
    provider: "codex",
    accountId: seatB.id,
  });
  assert.equal(workerDenied.status, 400);
  assert.equal(workerDenied.json.error, "account_not_in_workspace");

  // Restart Hub and verify full persistence across restart
  await hub.srv.close();
  hub = await startHub();
  const afterRestart = await reqJson(hub.baseUrl, "/api/workspaces/ws-iso-test/isolation");
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.json.isolation.knowledgeMode, "host");
  assert.equal(afterRestart.json.isolation.tevaultMode, "isolated");
  assert.equal(afterRestart.json.isolation.teloginsMode, "workspace");
  assert.deepEqual(afterRestart.json.isolation.teloginsAccounts, [seatA.id]);
  assert.equal(afterRestart.json.isolation.encryptionMode, "encrypted-folder");
  assert.equal(afterRestart.json.isolation.passkeySharing, "off");
  assert.equal(afterRestart.json.availableAccounts.find((a) => a.id === seatA.id)?.allowed, true);
  assert.equal(afterRestart.json.availableAccounts.find((a) => a.id === seatB.id)?.allowed, false);

  // Switching back to teloginsMode="all" immediately restores seatB
  const restoreAll = await reqJson(hub.baseUrl, "/api/workspaces/ws-iso-test/isolation", "PATCH", {
    teloginsMode: "all",
  });
  assert.equal(restoreAll.status, 200);
  const leadSeatBNowOk = await reqJson(hub.baseUrl, `/api/leads/${leadId}`, "PATCH", {
    accountId: seatB.id,
  });
  assert.equal(leadSeatBNowOk.status, 200);
});

test("TUI /isolation slash command opens modal, prints status, and patches API cleanly", async () => {
  const calls = [];
  const fetchMock = async (url, opts = {}) => {
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), method, body });
    if (String(url).includes("/api/workspaces/ws-alpha/isolation")) {
      const iso = {
        knowledgeMode: body?.knowledgeMode || "host",
        tevaultMode: body?.tevaultMode || "isolated",
        teloginsMode: body?.teloginsMode || "workspace",
        teloginsAccounts: body?.teloginsAccounts || ["acc-1"],
        encryptionMode: body?.encryptionMode || "standard",
        passkeySharing: body?.passkeySharing || "inherit",
        locked: { knowledge: false, tevault: false, encryptionDownward: false },
      };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          workspaceId: "ws-alpha",
          workspaceName: "Alpha",
          isolation: iso,
          computers: [{ id: "local", name: "This computer" }],
          availableAccounts: [{ id: "acc-1", label: "Codex #1", provider: "codex", computerId: "local", enabled: true, allowed: true }],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const tui = loadTui({ fetch: fetchMock });
  tui.applyHubState({
    workspaces: [{ id: "ws-alpha", name: "Alpha", path: "/tmp/alpha", knowledgeMode: "host", isolationMode: "standard" }],
    defaultWorkspaceId: "ws-alpha",
    leads: [{ id: "lead-1", name: "Lead 1", workspaceId: "ws-alpha", workspace: "/tmp/alpha", provider: "codex", model: "gpt-5.4", messages: [] }],
    activeLeadId: "lead-1",
  });

  // 1. Bare /isolation opens interactive modal & renders cleanly
  await tui.handleSlashCommand("/isolation");
  assert.equal(tui.ui.modal, "workspace-isolation");
  assert.equal(tui.ui.isolationDraft.wsId, "ws-alpha");
  const frame = tui.stripAnsi(tui.buildFrame(120, 34));
  assert.match(frame, /WORKSPACE ISOLATION/);
  assert.match(frame, /Knowledge:/);
  assert.match(frame, /TEVault:/);
  assert.match(frame, /TELogins:/);
  assert.match(frame, /Encryption:/);

  // 2. /isolation status calls GET and formats summary toast
  await tui.handleSlashCommand("/isolation status");
  assert.ok(calls.some((c) => c.method === "GET" && c.url.endsWith("/api/workspaces/ws-alpha/isolation")));
  assert.match(tui.ui.toast?.msg || "", /Alpha.*Knowledge:host.*TEVault:isolated/);

  // 3. /isolation key=val sends PATCH with exact fields
  await tui.handleSlashCommand("/isolation knowledge=isolated tevault=isolated telogins=workspace accounts=acc-1 encryption=encrypted-folder");
  const patchCall = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/api/workspaces/ws-alpha/isolation"));
  assert.ok(patchCall, "expected PATCH /api/workspaces/ws-alpha/isolation");
  assert.deepEqual(patchCall.body, {
    knowledgeMode: "isolated",
    tevaultMode: "isolated",
    teloginsMode: "workspace",
    teloginsAccounts: ["acc-1"],
    encryptionMode: "encrypted-folder",
  });

  // 4. Interactive modal keyboard navigation: cycle Knowledge, TEVault, TELogins, toggle account & press Enter to save
  calls.length = 0;
  await tui.handleSlashCommand("/isolation");
  assert.equal(tui.ui.modal, "workspace-isolation");
  tui.handleKey("", { name: "down" }); // row 1: Knowledge (host -> isolated)
  tui.handleKey("", { name: "right" });
  assert.equal(tui.ui.isolationDraft.knowledgeMode, "isolated");
  tui.handleKey("", { name: "down" }); // row 2: TEVault (isolated -> host)
  tui.handleKey("", { name: "right" });
  assert.equal(tui.ui.isolationDraft.tevaultMode, "host");
  tui.handleKey("", { name: "down" }); // row 3: TELogins (workspace -> all -> workspace)
  tui.handleKey("", { name: "right" });
  assert.equal(tui.ui.isolationDraft.teloginsMode, "all");
  tui.handleKey("", { name: "right" });
  assert.equal(tui.ui.isolationDraft.teloginsMode, "workspace");
  tui.handleKey("", { name: "down" }); // row 4: Encryption (standard -> encrypted-folder)
  tui.handleKey("", { name: "right" });
  assert.equal(tui.ui.isolationDraft.encryptionMode, "encrypted-folder");
  tui.handleKey("", { name: "return" });
  await new Promise((r) => setTimeout(r, 20));
  const modalSave = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/api/workspaces/ws-alpha/isolation"));
  assert.ok(modalSave, "Enter in workspace-isolation modal sends PATCH");
  assert.equal(modalSave.body.knowledgeMode, "isolated");
  assert.equal(modalSave.body.tevaultMode, "host");
  assert.equal(modalSave.body.teloginsMode, "workspace");
  assert.equal(modalSave.body.encryptionMode, "encrypted-folder");
});

test("Web /isolation parser, XSS escaping, and local-only encryption HTML markup", () => {
  const webFns = loadFunctions("web/app.js", [
    "esc",
    "parseIsolationSlashArgs",
    "formatIsolationSummaryText",
    "renderIsolationAccountRows",
  ]);

  assert.deepEqual(structuredClone(webFns.parseIsolationSlashArgs("")), { ok: true, action: "open", workspaceId: null, patch: {} });
  assert.deepEqual(structuredClone(webFns.parseIsolationSlashArgs("status")), { ok: true, action: "status", workspaceId: null, patch: {} });
  const patched = structuredClone(webFns.parseIsolationSlashArgs("knowledge=host tevault=isolated telogins=all enc=microvm-luks2"));
  assert.equal(patched.ok, true);
  assert.deepEqual(patched.patch, {
    knowledgeMode: "host",
    tevaultMode: "isolated",
    teloginsMode: "all",
    encryptionMode: "microvm-luks2",
  });
  assert.equal(webFns.parseIsolationSlashArgs("badarg").ok, false);

  // Strict XSS escaping in account rows
  const html = webFns.renderIsolationAccountRows([
    { id: "acc\" onclick=\"alert(1)", label: "<script>alert(1)</script>", provider: "codex<b>", computerId: "win<img src=x>" },
  ], new Set(["acc\" onclick=\"alert(1)"]));
  assert.equal(html.includes("<script>"), false, "raw script tag must never appear");
  assert.equal(html.includes("<img"), false, "raw img tag must never appear");
  assert.equal(html.includes("&lt;script&gt;"), true);
  assert.equal(html.includes("&quot;"), true);

  // Verify web/index.html modal markup is strictly local (no cloud/HSM/KMS/enterprise mentions)
  const indexHtml = readSource("web/index.html");
  assert.match(indexHtml, /id="isolation-backdrop"/);
  assert.match(indexHtml, /id="iso-knowledge-mode"/);
  assert.match(indexHtml, /id="iso-tevault-mode"/);
  assert.match(indexHtml, /id="iso-telogins-mode"/);
  assert.match(indexHtml, /id="iso-encryption-mode"/);
  const modalSlice = indexHtml.slice(indexHtml.indexOf("id=\"isolation-backdrop\""), indexHtml.indexOf("id=\"cli-limits\""));
  assert.equal(/\b(?:hsm|kms|cloud\s*encryption|enterprise\s*encryption)\b/i.test(modalSlice), false, "strictly local encryption tiers only");
});

test("B8 TELogins deduplication collapses duplicate tl-* vs trs-* rows with contradictory enabled flags", (t) => {
  const raw = [
    { id: "tl-codex-team", provider: "codex", label: "Codex — team@example.com (Team)", computerId: "local", authKind: "local-cli", enabled: true, health: "healthy", profileDir: "/p1" },
    { id: "trs-9520cde3c425", provider: "codex", label: "Codex — team@example.com (Team)", computerId: "workstation-01", authKind: "local-cli", enabled: false, health: "disabled", profileDir: "/p1" },
    { id: "tl-claude-acct1", provider: "claude", label: "Claude Acct 1", computerId: "local", authKind: "local-cli", enabled: true, health: "rate-limited", profileDir: "/p2" },
    { id: "trs-854202eefd75", provider: "claude", label: "Claude Acct 1", computerId: "workstation-01", authKind: "local-cli", enabled: false, health: "disabled", profileDir: "/p2" },
    // Same-host collision where enabled authoritative tl-* beats disabled duplicate
    { id: "trs-aabbcc112233", provider: "grok", label: "Grok Seat", computerId: "local", authKind: "local-cli", enabled: false, health: "disabled", profileDir: "/p3" },
    { id: "tl-grok-seat", provider: "grok", label: "Grok Seat", computerId: "local", authKind: "local-cli", enabled: true, health: "healthy", profileDir: "/p3" },
    // Unique remote-only trs-* seat with no tl-* counterpart stays visible!
    { id: "trs-deadbeef0001", provider: "codex", label: "Remote Only Seat", computerId: "workstation-01", authKind: "local-cli", enabled: true, health: "healthy", profileDir: "/p4" },
  ];

  const deduped = deduplicateTeloginsPublicAccounts(raw);
  assert.equal(deduped.length, 4, "7 rows with 3 tl/trs duplicates collapse cleanly to 4 canonical rows");
  assert.deepEqual(deduped.map((a) => a.id), ["tl-codex-team", "tl-claude-acct1", "tl-grok-seat", "trs-deadbeef0001"]);
  assert.equal(deduped[0].enabled, true);
  assert.deepEqual(deduped[0].syncedComputers, ["workstation-01"]);
  assert.equal(deduped[1].enabled, true);
  assert.deepEqual(deduped[1].syncedComputers, ["workstation-01"]);
  assert.equal(deduped[2].enabled, true);
  assert.deepEqual(deduped.map((a) => a.priority), [1, 2, 3, 4]);

  // Verify live createLocalTeloginsStore.getPublicSnapshot() automatically deduplicates loaded state
  const dir = makeTempDir("teharness-b8-dedup-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seedStore = createLocalTeloginsStore({ stateDir: dir });
  const seedData = JSON.parse(fs.readFileSync(seedStore.filePath, "utf8"));
  seedData.accounts.push(
    { id: "tl-codex-alpha", provider: "codex", label: "Codex — Alpha", computerId: "local", authKind: "local-cli", enabled: true, health: "healthy" },
    { id: "trs-112233445566", provider: "codex", label: "Codex — Alpha", computerId: "remote-box", authKind: "local-cli", enabled: false, health: "disabled", profileDir: "/remote/p1" },
  );
  fs.writeFileSync(seedStore.filePath, JSON.stringify(seedData, null, 2));
  const store = createLocalTeloginsStore({ stateDir: dir });
  const snap = store.getPublicSnapshot();
  const alphas = snap.accounts.filter((a) => a.label === "Codex — Alpha");
  assert.equal(alphas.length, 1, "getPublicSnapshot must emit exactly 1 canonical row for Codex — Alpha");
  assert.equal(alphas[0].id, "tl-codex-alpha");
  assert.equal(alphas[0].enabled, true);
  assert.deepEqual(alphas[0].syncedComputers, ["remote-box"]);
});

#!/usr/bin/env node
/**
 * test_computers_display_b7.mjs — Regression tests for connected-computer System display
 * when allowWorkers=false (Viewer only) and legacy SSH lead alias accounting:
 *   1. Connected Connect/device-* peers with allowWorkers=false stay visible in allConnectedComputers
 *      as a single online Viewer-only row even when SSH is offline, without duplicating SSH profiles.
 *   2. launchCapacity exposes viewerOnlyComputers & viewerOnlyNotice even when other computers are
 *      launch-capable ("All computers" view), without altering launch.computers.
 *   3. TUI System view renders the viewer-only notice in Launch Capacity, shows the single connected
 *      host in Connected Computers with unified lead counts across pair-*, device-*, and SSH aliases,
 *      and /computers keeps device-* allowWorkers=false peers visible.
 *   4. Web renderLaunchCapacity renders viewerOnlyNotice safely escaped via esc(...).
 */
import test from "node:test";
import assert from "node:assert/strict";

import { allConnectedComputers } from "../web/workspaces.js";
import { launchCapacity } from "../web/launch-capacity.js";
import { loadTui, loadFunctions } from "./ui-vm.mjs";

test("allConnectedComputers keeps allowWorkers=false & device-* Connect peers visible as one row without duplicating SSH profiles", () => {
  // Case A: Connected Connect peer with allowWorkers=false + offline same-name SSH profile -> ONE online Viewer-only row
  const configured = [
    { id: "local", name: "HubBox", local: true, allowWorkers: true },
    { id: "workstation-linux-01", name: "Workstation-Linux-01", sshTarget: "workstation-ssh", reachable: false },
  ];
  const fleetComputers = [
    { computerId: "hubbox", label: "HubBox", transport: "local", allowWorkers: true },
    { computerId: "device-aaa111", connectedPairId: "pair-aaa111", label: "Workstation-Linux-01", platform: "linux", transport: "FRA / ToolsEnabled Connect", status: "connected", allowWorkers: false },
    // Connect device-* peer whose connectedPairId has not hydrated yet and allowWorkers=false
    { computerId: "device-bbb222", label: "Tablet-Viewer", platform: "linux", transport: "FRA / ToolsEnabled Connect", status: "connected", allowWorkers: false },
  ];
  const connectDevices = [
    { id: "pair-aaa111", name: "Workstation-Linux-01", platform: "linux", status: "connected", workAllowed: false, allowWorkers: false },
  ];

  const rows = allConnectedComputers({ configured, fleetComputers, connectDevices, localComputerId: "hubbox" });
  const wsRows = rows.filter((r) => r.name === "Workstation-Linux-01");
  assert.equal(wsRows.length, 1, "must render exactly ONE row for Workstation-Linux-01 (no duplicate SSH row)");
  assert.equal(wsRows[0].id, "pair-aaa111");
  assert.equal(wsRows[0].online, true);
  assert.equal(wsRows[0].viewerOnly, true);
  assert.equal(wsRows[0].allowWorkers, false);
  assert.equal(wsRows[0].roleLabel, "Viewer only");
  assert.deepEqual(wsRows[0].sshAliasIds, ["workstation-linux-01"], "legacy SSH alias is attached read-only for lead counts");
  assert.equal(wsRows[0].ids.includes("workstation-linux-01"), false, "SSH profile ID stays out of paired device ids");

  const devOnly = rows.find((r) => r.id === "device-bbb222");
  assert.ok(devOnly, "device-* Connect peer with allowWorkers=false must stay visible even without connectedPairId");
  assert.equal(devOnly.online, true);
  assert.equal(devOnly.viewerOnly, true);
  assert.equal(devOnly.allowWorkers, false);
});

test("launchCapacity surfaces viewerOnlyComputers and viewerOnlyNotice alongside launch-capable computers", () => {
  const connected = [
    { id: "local", ids: ["local"], name: "HubBox", local: true, status: "online", online: true, allowWorkers: true, viewerOnly: false },
    { id: "pair-desk", ids: ["pair-desk", "device-desk"], name: "Workstation-Linux-01", local: false, status: "online", online: true, allowWorkers: false, viewerOnly: true, platformLabel: "Linux", transportLabel: "Connect" },
  ];
  const state = {
    workspaces: [{ id: "ws-work", name: "Work", computerId: "local", computers: [{ computerId: "local", allowWorkers: true }, { computerId: "pair-desk", allowWorkers: false }], allowedWorkerComputers: ["local"] }],
    launchStatus: {
      used: 1,
      limit: 8,
      computers: [
        { id: "local", name: "HubBox", route: "Local", status: "online", cpuPercent: 12.5, loadPerCore: 0.4, admission: { "": { ok: true }, "ws-work": { ok: true } } },
        { id: "pair-desk", name: "Workstation-Linux-01", route: "Connect", status: "online", admission: { "": { ok: true } } },
      ],
      slots: [{ computerId: "local", workspaceId: "ws-work" }],
      waits: [],
    },
  };

  const cap = launchCapacity(state, {}, connected);
  assert.deepEqual(cap.computers.map((c) => c.id), ["local"], "launch.computers remains launch-capable computers only");
  assert.equal(cap.viewerOnlyComputers.length, 1);
  assert.equal(cap.viewerOnlyComputers[0].id, "pair-desk");
  assert.equal(cap.viewerOnlyComputers[0].name, "Workstation-Linux-01");
  assert.match(cap.viewerOnlyNotice, /Workstation-Linux-01 is connected via ToolsEnabled Connect \(Viewer only/);

  const scoped = launchCapacity(state, { workspaceId: "ws-work" }, connected);
  assert.equal(scoped.viewerOnlyComputers.length, 1);
  assert.match(scoped.viewerOnlyNotice, /in Work/);
});

test("TUI System view shows allowWorkers=false connected computer in Launch Capacity and Connected Computers with SSH lead count", async () => {
  const fetchMock = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      devices: [
        { id: "local", name: "HubBox", status: "connected", transport: "local", workAllowed: true },
        { id: "pair-desk", name: "Workstation-Linux-01", platform: "linux", status: "connected", workAllowed: false, allowWorkers: false },
      ],
      resourcesById: {},
    }),
  });
  const tui = loadTui({ fetch: fetchMock });
  tui.applyHubState({
    computers: [
      { id: "local", name: "HubBox", local: true, allowWorkers: true },
      { id: "workstation-linux-01", name: "Workstation-Linux-01", sshTarget: "workstation-ssh", reachable: false },
    ],
    workspaces: [{
      id: "ws-work",
      name: "Work",
      computerId: "local",
      computers: [{ computerId: "local", allowWorkers: true }, { computerId: "pair-desk", allowWorkers: false }, { computerId: "workstation-linux-01", allowWorkers: true }],
      allowedWorkerComputers: ["local"],
    }],
    fleet: {
      localComputerId: "hubbox",
      computers: [
        { computerId: "hubbox", label: "HubBox", transport: "local", allowWorkers: true },
        { computerId: "device-desk", connectedPairId: "pair-desk", label: "Workstation-Linux-01", platform: "linux", transport: "FRA / ToolsEnabled Connect", status: "connected", allowWorkers: false },
      ],
    },
    launchStatus: {
      used: 1,
      limit: 8,
      computers: [{ id: "local", name: "HubBox", route: "Local", status: "online", cpuPercent: 10, loadPerCore: 0.3, admission: { "": { ok: true } } }],
      slots: [],
      waits: [],
    },
    leads: [
      { id: "lead-ssh-1", name: "Legacy SSH Lead", workspaceId: "ws-work", computerId: "workstation-linux-01", status: "working", provider: "codex", model: "gpt-5.4", messages: [] },
      { id: "lead-conn-1", name: "Connect Lead", workspaceId: "ws-work", computerId: "pair-desk", status: "ready", provider: "codex", model: "gpt-5.4", messages: [] },
    ],
    activeLeadId: "lead-conn-1",
  });

  tui.ui.view = "system";
  const frame = tui.stripAnsi(tui.buildFrame(130, 44));
  // 1. Visible in Launch Capacity card via viewerOnlyNotice even though HubBox is also ready
  assert.match(frame, /Workstation-Linux-01 is connected via ToolsEnabled Connect \(Viewer only/);
  // 2. Visible in Connected Computers card with unified 2L (1 run) lead count spanning SSH + Connect aliases
  assert.match(frame, /Workstation-Linux-01\s+Online/);
  assert.match(frame, /2L \(1 run\)/);
  // 3. Exactly one Workstation-Linux-01 Online row in Connected Computers
  const matches = frame.match(/Workstation-Linux-01\s+Online/g) || [];
  assert.equal(matches.length, 1);
});

test("Web renderLaunchCapacity renders escaped viewerOnlyNotice alongside launch targets", () => {
  const web = loadFunctions("web/app.js", ["esc", "renderLaunchTarget", "renderLaunchCapacity"]);
  const html = web.renderLaunchCapacity({
    computers: [{ id: "local", name: "HubBox", baseName: "HubBox", state: "ready", cpuPercent: 15, cpuLimit: 100, loadPerCore: 0.5, loadLimit: 1.5, used: 1, waiting: 0, reason: "" }],
    computer: null,
    scoped: false,
    used: 1,
    caps: [{ scope: "Hub", name: "All", used: 1, limit: 8 }],
    cpu: { value: 100, source: "Hub default" },
    load: { value: 1.5, source: "Hub default" },
    waits: [],
    summary: { ready: 1, total: 1, known: true, text: "HubBox can take a launch now." },
    additionalUsage: [],
    viewerOnlyComputers: [{ id: "pair-x", name: "<script>alert(1)</script>" }],
    viewerOnlyNotice: "<script>alert(1)</script> is connected via ToolsEnabled Connect (Viewer only).",
  });
  assert.match(html, /class="panel-sub launch-viewer-notice"/);
  assert.match(html, /data-viewer-only-count="1"/);
  assert.equal(html.includes("<script>"), false, "viewerOnlyNotice must be escaped via esc(...)");
  assert.equal(html.includes("&lt;script&gt;"), true);
});

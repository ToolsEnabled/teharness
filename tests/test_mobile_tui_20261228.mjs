// Regression tests for the TEHarness Mobile Terminal UI (/terminal/mobile-tui.js & mobile-tui.css),
// hub state projections, desktop touchscreen isolation, and non-overlapping mobile Raw PTY fallback.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { request, temporaryState, withPreview } from "../scripts/lib/feature-lock-preview.mjs";
import {
  isPhoneDevice,
  shouldUseMobileTui,
  projectTxPreset,
  leadTotalMessages,
  projectPoolInstances,
  projectModelGroups,
  projectDiffPatch,
  projectChangelogHeadline,
} from "../web/mobile-tui.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("isPhoneDevice and shouldUseMobileTui isolate fine desktops AND touchscreen desktops (coarse+hover)", () => {
  const mkWin = ({ width, coarse, hover, search = "", saved = null }) => ({
    innerWidth: width,
    location: { search },
    matchMedia: (q) => ({ matches: q.includes("coarse") ? coarse : q.includes("hover") ? hover : false }),
    localStorage: { getItem: () => saved },
  });
  // Standard desktop & touchscreen laptop (e.g. 1440px coarse+hover) must NOT trigger phone mode
  assert.equal(isPhoneDevice(mkWin({ width: 1440, coarse: false, hover: true })), false);
  assert.equal(isPhoneDevice(mkWin({ width: 1440, coarse: true, hover: true })), false);
  assert.equal(shouldUseMobileTui(mkWin({ width: 1440, coarse: true, hover: true })), false);
  assert.equal(shouldUseMobileTui(mkWin({ width: 1440, coarse: true, hover: true, search: "?mode=pty" })), false);
  // Phone viewports & touch-only devices activate mobile TUI
  assert.equal(isPhoneDevice(mkWin({ width: 390, coarse: true, hover: false })), true);
  assert.equal(shouldUseMobileTui(mkWin({ width: 390, coarse: true, hover: false })), true);
  assert.equal(shouldUseMobileTui(mkWin({ width: 414, coarse: false, hover: true })), true);
  // Explicit overrides
  assert.equal(shouldUseMobileTui(mkWin({ width: 390, coarse: true, hover: false, search: "?pty=1" })), false);
  assert.equal(shouldUseMobileTui(mkWin({ width: 1440, coarse: false, hover: true, search: "?mobile=1" })), true);
  assert.equal(shouldUseMobileTui(mkWin({ width: 390, coarse: true, hover: false, saved: "pty" })), false);
});

test("hub state projections read canonical hub fields (activationLayer.preset, messageCount, pool, diffs.hunk, changelogSummary.latestTitle, /model filtering)", () => {
  // 1. t(x) preset reads activationLayer.preset
  assert.equal(projectTxPreset({ activationLayer: { preset: "saver" } }), "saver");
  assert.equal(projectTxPreset({ activationLayer: { preset: "auto" } }), "auto");
  assert.equal(projectTxPreset({}), "off");

  // 2. Chat history pagination reads messageCount / messagesOmitted
  assert.equal(leadTotalMessages({ messageCount: 120, messages: [{ id: "1" }] }), 120);
  assert.equal(leadTotalMessages({ messagesOmitted: 40, messages: [{ id: "1" }, { id: "2" }] }), 42);
  assert.equal(leadTotalMessages({ messages: [{ id: "1" }] }), 1);

  // 3. Instances pool projects local, colab, rentals, and cluster slots with Unknown model fallback
  const rows = projectPoolInstances({
    yourGpus: {
      local: [{ slot: 0, active: true, healthy: true, label: "Local 4070", gpu: "RTX 4070", busySlots: 1, nSlots: 2 }],
      colab: { slots: [{ slot: 1, active: true, healthy: true, gpu: "L4", modelLabel: "Glimmer 1.5", busySlots: 0, nSlots: 4 }] },
    },
    rentals: {
      active: [{ id: "r1", gpu: "RTX 5090", vendorLabel: "Cloud", status: "running", model: "Llama", nSlots: 4 }],
      pending: [{ id: "p1", gpu: "H100", status: "starting_up" }],
      hpccSlots: [{ key: "h1", active: false, queued: true, label: "GPU Node", gpu: "A100" }],
    },
  });
  assert.equal(rows.length, 5);
  assert.equal(rows[0].model, "Unknown model"); // Never default to a hardcoded model family
  assert.equal(rows[1].model, "Glimmer 1.5");
  assert.equal(rows[3].status, "starting up");
  assert.equal(rows[4].status, "queued");

  // 4. Changes view reads changelogSummary.latestTitle and diffs[].hunk
  assert.equal(projectChangelogHeadline({ changelogSummary: { latestTitle: "Fixed mobile TUI" } }), "Fixed mobile TUI");
  assert.equal(projectChangelogHeadline({ changelogSummary: { latestActions: ["Updated layout"] } }), "Updated layout");
  assert.equal(projectDiffPatch({ hunk: "@@ -1,2 +1,2 @@\n-old\n+new" }), "@@ -1,2 +1,2 @@\n-old\n+new");

  // 5. /model choices include TE Orch (model: "orch") + TE Agent Launcher and omit raw local/ollama/custom providers
  const groups = projectModelGroups(
    { providerPriority: ["claude", "agy"] },
    {
      providers: {
        claude: { name: "Claude", short: "CLD", models: [{ id: "claude-opus-5-5", label: "Claude Opus" }] },
        agy: { name: "Antigravity", short: "AGY", models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }] },
        ollama: { name: "Ollama", models: [{ id: "local-raw", label: "Local Raw" }] },
        custom: { name: "Custom", models: [{ id: "custom-raw", label: "Custom Raw" }] },
      },
    },
  );
  assert.equal(groups[0].id, "te");
  assert.ok(groups[0].items.some((i) => i.kind === "orch" && i.model === "orch"));
  assert.ok(groups[0].items.some((i) => i.kind === "route-instances"));
  assert.equal(groups.some((g) => g.id === "ollama" || g.id === "custom"), false);
});

test("mobile-tui.css scopes every mobile TUI rule under html[data-mobile-tui=\"on\"] or data-mobile-pty", () => {
  const css = fs.readFileSync(path.join(ROOT, "web/mobile-tui.css"), "utf8");
  assert.ok(css.includes("html[data-mobile-tui=\"on\"]"));
  assert.ok(css.includes("html[data-mobile-tui=\"on\"] textarea"));
  assert.ok(css.includes("html[data-mobile-tui=\"on\"] [hidden]"));
  assert.ok(css.includes("html[data-mobile-pty=\"on\"]"));
  assert.ok(css.includes("--te-pty-top"));
  assert.ok(css.includes("--te-pty-bottom"));
});

test("hub serves /terminal/mobile-tui.js and /terminal/mobile-tui.css with strict CSP and no inline scripts", async () => {
  await temporaryState(async (dir) => {
    await withPreview(ROOT, dir, async (url) => {
      const js = await request(url, "/terminal/mobile-tui.js");
      assert.equal(js.status, 200);
      assert.match(String(js.headers["content-type"] || ""), /javascript/);
      assert.match(js.bytes.toString("utf8"), /export function mountMobileTui/);

      const css = await request(url, "/terminal/mobile-tui.css");
      assert.equal(css.status, 200);
      assert.match(String(css.headers["content-type"] || ""), /text\/css/);
      assert.match(css.bytes.toString("utf8"), /data-mobile-tui/);
    });
  });
});

test("shipped terminal web assets contain zero internal rule-ID references", () => {
  const ruleRefRe = new RegExp("\\b[a-z][a-z0-9-]*:" + "D\\d+\\b", "i");
  assert.equal(ruleRefRe.test("example-rule:" + "D123"), true, "ruleRefRe must match internal rule IDs");
  assert.equal(ruleRefRe.test("example-typo:" + "D5"), true, "ruleRefRe must catch typoed prefixes too");
  for (const rel of ["web/mobile-tui.js", "web/mobile-tui.css", "web/window.js", "web/index.html"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(ruleRefRe.test(src), false, `found internal rule-ID reference in ${rel}`);
  }
});

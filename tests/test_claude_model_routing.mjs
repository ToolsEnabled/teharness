import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readClaudeModelCatalog, claudeModelSupport } from "../server/lib/claude-model-catalog.mjs";
import { creditNoticeMatchesModel, detectClaudeLimit } from "../server/lib/subscription-limits.mjs";
import { createLocalTeloginsStore } from "../server/lib/telogins-local.mjs";

test("readClaudeModelCatalog and claudeModelSupport separate included vs usage_credits and masked models", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cat-"));
  const cacheDir = path.join(dir, "cache", "model-catalog");
  fs.mkdirSync(cacheDir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(cacheDir, "a-cc.json"), JSON.stringify({
    fetchedAt: now - 1000,
    staleAt: now + 60_000,
    catalog: {
      surface: "cc",
      config: {
        models: [
          { id: "claude-opus-5-5", billing: "included" },
          { id: "claude-fable-5-2", billing: "usage_credits" },
          { id: "claude-sonnet-5-5", billing: "included" },
        ],
        provider_alias_targets: {
          fable: { default: "claude-fable-5-2" },
          opus: { default: "claude-opus-5-5" },
        },
      },
    },
  }));
  const cat = readClaudeModelCatalog(dir, now);
  assert.ok(cat);
  assert.equal(claudeModelSupport(cat, "claude-opus-5-5"), true);
  assert.equal(claudeModelSupport(cat, "opus"), true);
  assert.equal(claudeModelSupport(cat, "claude-fable-5-2"), false);
  assert.equal(claudeModelSupport(cat, "claude-fable-5-2[1m]"), false);
  assert.equal(claudeModelSupport(cat, "fable"), false);
});

test("detectClaudeLimit detects Claude usage credits error envelope and creditNoticeMatchesModel matches", () => {
  const ev = detectClaudeLimit({
    type: "result",
    is_error: true,
    result: "Fable 5.2 requires usage credits on this plan.",
  });
  assert.equal(ev?.rateLimitType, "model_usage_credits");
  assert.equal(creditNoticeMatchesModel(ev, "claude-fable-5-2"), true);
  assert.equal(creditNoticeMatchesModel(ev, "claude-opus-5-5"), false);
  // Benign assistant text discussing usage credits must NOT trigger model_usage_credits
  const benign = detectClaudeLimit({
    type: "assistant",
    message: { content: [{ type: "text", text: "Note: Fable 5.2 requires usage credits on some plans." }] },
  });
  assert.equal(benign, null);
});

test("TELogins pickCliAccount skips Claude profile with usage_credits or credit hold and picks included profile", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telogins-fable-"));
  const p1 = path.join(dir, "p1");
  const p2 = path.join(dir, "p2");
  fs.mkdirSync(path.join(p1, "cache", "model-catalog"), { recursive: true });
  fs.mkdirSync(path.join(p2, "cache", "model-catalog"), { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(p1, "cache", "model-catalog", "1-cc.json"), JSON.stringify({
    fetchedAt: now - 1000, staleAt: now + 60_000,
    catalog: { surface: "cc", config: { models: [{ id: "claude-fable-5-2", billing: "usage_credits" }, { id: "claude-opus-5-5" }] } },
  }));
  fs.writeFileSync(path.join(p2, "cache", "model-catalog", "1-cc.json"), JSON.stringify({
    fetchedAt: now - 1000, staleAt: now + 60_000,
    catalog: { surface: "cc", config: { models: [{ id: "claude-fable-5-2" }, { id: "claude-opus-5-5" }] } },
  }));
  const store = createLocalTeloginsStore({
    stateDir: dir,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/usr/bin/${bin}` }),
  });
  store.applyMutation({ action: "update", id: "acc-claude-local", label: "Claude #1", profileDir: p1 });
  store.applyMutation({ action: "add", id: "acc-claude-2", provider: "claude", label: "Claude #2", profileDir: p2 });

  const pickFable = store.pickCliAccount("claude", null, "local", { model: "claude-fable-5-2" });
  assert.equal(pickFable.account?.id, "acc-claude-2");

  const pinnedFable = store.pickCliAccount("claude", "acc-claude-local", "local", { model: "claude-fable-5-2" });
  assert.equal(pinnedFable.modelUnavailable, true);
  assert.equal(pinnedFable.account, null);

  assert.equal(store.markModelCreditRequired(pickFable.account, "claude-fable-5-2", "local"), true);
  const afterHold = store.pickCliAccount("claude", null, "local", { model: "claude-fable-5-2" });
  assert.equal(afterHold.modelUnavailable, true);
  // Opus 5.5 remains available on both accounts
  const pickOpus = store.pickCliAccount("claude", null, "local", { model: "claude-opus-5-5" });
  assert.ok(pickOpus.account);
});

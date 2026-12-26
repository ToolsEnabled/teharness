// Regression: the TUI showed "40 tool calls" for long turns because the hub keeps only the newest 40
// trace events. The counts must come from toolCallCount, the number of calls the turn really made.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toolSummary } from "../web/turn-timeline.js";

const tui = fs.readFileSync(new URL("../tui/teharness-tui.mjs", import.meta.url), "utf8");

test("trace summary counts calls beyond the kept list", () => {
  assert.match(tui, /const total = Math\.max\(events\.length, Number\(msg\?\.toolCallCount\)/);
  assert.match(tui, /\$\{trace\.doneCount\}\/\$\{trace\.total\} tools/);
  assert.doesNotMatch(tui, /\$\{trace\.events\.length\} tool \$\{trace\.events\.length/);
});

test("group summary uses the turn total when one group holds every kept call", () => {
  const events = Array.from({ length: 40 }, (_, i) => ({ kind: "tool", name: "run_command", status: "done", id: String(i) }));
  assert.equal(toolSummary(events, { toolCallCount: 101 }).total, 101);
  assert.equal(toolSummary(events, null).total, 40);
});

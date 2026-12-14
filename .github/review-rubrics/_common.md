# TEHarness Independent Multi-Rubric Review Contract

Every pull request targeting `ToolsEnabled/teharness` is reviewed independently across 10 rubrics. A PR is ready for the final Owner gate (`.github/CODEOWNERS`) only when **every** rubric is green (`approve`).

## Assume an adversarial author

This code may have been authored by an AI agent — possibly the same model family as you. Do not defer to fluent prose, confident PR summaries, or green CI alone. Verify the substance directly by reading files, grepping callers, inspecting edge cases, and verifying tests actually ran.

## Zero compatibility-shim policy

When an internal helper, module path, or interface is replaced or moved, update all in-repository callers and delete the old surface in the same PR. Do not leave compatibility aliases, wrapper shims, or dead fallback branches behind.

## What to report

Every finding must identify a concrete user-visible or maintainer-visible risk: wrong behavior, edge-case bug, Windows/macOS/Linux portability break, skipped/vacuous test, duplicated helper, misleading API/docs, boundary violation, or incomplete Quality pass. Do not file pure style taste.

- Verify before asserting: cite exact `file:line`, grep hits, or test output.
- Once you spot a defect, list every occurrence in the diff.
- Return structured JSON matching `node scripts/pr-doctor.mjs --rubric-packet` and validate it via `node scripts/pr-doctor.mjs --check-review <review.json>`.

Verdict values are strictly `approve`, `request_changes`, or `block` (no aliases). `evidence` may be a concrete string (>=20 chars) or a non-empty array of concrete strings, and `findings` must be an array (`[]` when `approve`).

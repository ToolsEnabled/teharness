# Correctness & Faithfulness

Judge semantic correctness adversarially; green tests can still miss edge cases or test the wrong thing. May `block`.

- Check null/empty/malformed inputs, path traversal, race conditions, async cleanup, error rollback, and non-zero exit codes.
- Verify every assertion in new/changed tests actually fails when the fix is reverted (no vacuous or tautological assertions).
- Verify state persistence and crash/restart recovery preserve atomicity where applicable.

## Verdict
- `block` on wrong behavior, data corruption, unhandled crash path, or vacuous/faked tests.
- `approve` only after trying to break every added/changed code path and failing.

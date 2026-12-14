# Quality Pass Audit

Verify the author's `Quality pass:` (`Q1`–`Q5`) block in the PR description. Uses `request_changes`, never `block`.

- All five lines (`Q1`–`Q5`) must be present, begin with `changed`, `checked`, `declined`, or `n/a`, and include a concrete 1–2 sentence note (zero placeholders).
- No line may be contradicted by the current diff (e.g., claiming `n/a` when code changed, or claiming cross-platform tests pass while unguarded POSIX mode checks or skipped tests exist).
- After commits addressing review findings, `Q1`–`Q5` must be updated to reflect the latest diff.

## Summary & Scope

<!-- Keep each PR focused on one bug fix, feature, or documentation improvement. -->
- **What changed:**
- **Why:**
- **Linked issue (if any):**

## Quality pass

<!--
Before requesting review, run these five checks over every file and helper this PR adds or changes,
then replace each `…` with `changed`, `checked`, `declined`, or `n/a`, a dash, and 1–2 concise
sentences on what you checked or changed. Agents: `gh pr create --body` does not apply this template,
so copy this block in yourself. See `.github/review-rubrics/` for the 10 review rubrics.
-->
Quality pass:
- Q1 Reuse & duplication (checked `server/lib/`, `tui/`, `scripts/`, and open PRs; zero compat shims): …
- Q2 API, placement & boundary (reusable helpers in canonical modules; zero closed-core or Hero edits): …
- Q3 Inputs, preconditions & edge cases (every added/changed exported & internal function audited): …
- Q4 Cross-platform & deterministic tests (0 silently skipped tests; Windows/macOS/Linux path, CRLF & POSIX-mode safe): …
- Q5 Code complexity, docs & hygiene (functions concise/factored; accurate JSDoc; zero bare `catch {}` or `TODO`s): …

## Automated Gate Verification (`npm run pr:doctor`)

Run `npm run pr:doctor` locally before opening or updating this PR and paste the scorecard summary below:

```text
# Output of: npm run pr:doctor -- --markdown
```

- [ ] `npm run pr:doctor` passed (`READY_FOR_OWNER_GATE: true`)
- [ ] New or updated automated offline tests cover the change (zero paid API calls, zero external network dependencies)
- [ ] `node scripts/hero-lock.mjs --check` unchanged
- [ ] `node scripts/feature-lock.mjs` passed
- [ ] `bash scripts/release-preflight.sh` passed (when running on macOS/Linux)

## High-Sensitivity Areas Touched

Check every sensitive area modified by this PR (if none, check the last box):

- [ ] `tui/` (Terminal UI / locked Hero or themes)
- [ ] `server/lib/te-orch/` or `server/lib/api-client.mjs` or `server/lib/self-update.mjs`
- [ ] `packaging/` or `scripts/`
- [ ] `.github/` (CI workflows, CODEOWNERS, or templates)
- [ ] `package.json` (scripts or metadata — runtime dependencies must remain zero)
- [ ] None of the above

## Boundary, Security & Licensing Attestation

- [ ] Zero new external runtime dependencies added to `package.json`
- [ ] Zero `shell: true` subprocess spawns introduced in shipped code
- [ ] Zero secrets, personal emails/paths, private hostnames/IPs, binary blobs, or `.pyc` files included
- [ ] Strictly respects the public repository boundary (no model weights, training code, or server-side orchestration internals)
- [ ] Commits include a Developer Certificate of Origin sign-off (`git commit -s` -> `Signed-off-by: Name <email>`)
- [ ] I agree that this contribution is licensed under [FSL-1.1-MIT](LICENSE) (outside contributor PRs wait on thorough Owner security review and Owner approval before merge).

# Fleet V6 amendment transitions

An appended native work item receives the checks for its amendment revision.
Check IDs identify immutable check definitions within a contract. Reusing an
ID with different check content is refused. The prior native item, its checks,
results, failed verification evidence, and any hold remain retained.

| Amendment input | New native item checks | Prior item and hold |
| --- | --- | --- |
| Work amendment with no checks and no `persistChecks` | Empty set; no previous checks are inherited | Retained unchanged |
| Work amendment with `checks` or `requirements.checks` | Exactly the newly supplied checks | Retained unchanged |
| Work amendment with `persistChecks: ["id", ...]` and new checks | The named currently active checks plus newly supplied checks | Retained unchanged |
| Rule-only amendment | No item is appended; current work item and checks are unchanged | Retained unchanged |
| Any amendment with `resolvesWorkItems` | As above; check selection is independent of hold resolution | A held item stops deciding only when native evidence confirms that exact held item number and the amendment appends follow-up work |

`persistChecks` is optional, limited to 32 unique IDs, and names checks active
on the current contract revision. Unknown IDs, duplicate IDs, or a reused ID
with different content are rejected before a native mutation. Inputs and
outputs continue to accumulate across the contract. Existing contracts need
no migration: records without `persistChecks` keep their original stored
meaning and history; the field appears only in new amendment patches that
explicitly use it.

New submissions also retain a digest-checked `checkIdentityHistory` containing
all submitted and compiled check definitions. Each amendment adds its declared
definitions and retains retired ones across later revisions and store reopen.
Re-declaring an identical historical definition is an explicit reactivation;
changing content under that ID is refused. Legacy records with amendments but
without a complete identity index cannot prove which retired IDs were used, so
amendments that introduce or reactivate checks are refused for those records.
Rule-only edits remain available. Corrupt or internally conflicting history
is reported as unknown/refused rather than guessed.

For composed contracts, an appended objective amendment includes the full
currently composed objective and the new instruction in the actual native
work-item text. A rule-only amendment keeps its existing in-place native rule
update and does not append work.

Completion is projected from retained native work items using each item's own
requirements and matching task revision. A worker report alone is not
verification or acceptance. Failed, timed-out, and unknown check evidence
stays visible; an unresolved held item keeps the projection held/unknown.
Inspection reconciles a pending or unknown amendment from its retained native
marker and does not retry an uncertain append automatically.

Native `job-add` returns a compact job summary, which does not contain item
bodies. Amendment confirmation reads the full native job and scoped task at
one control revision. Earlier full mutation receipts can supply that complete
bound job snapshot directly for amendments without held resolutions, with the
same validation. Held resolutions always require the full job read. The
appended item must have one unique retained marker,
the exact work text and requirements, and the same job and node. Active or
finished native work also requires its exact current or historical task.
Partial pages, duplicate markers, changed checks or scope, and mismatched
identity or revisions leave the append unknown without repeating it.

Inspection can fill a missing `workItemN` on an already confirmed older
amendment when its retained work intent and full native evidence establish the
same link. It performs no worker lifecycle action or new append. Without that
proof, the original hold still decides the contract. Older amendments that no
longer retain the exact work intent, or whose full native history is unavailable,
cannot be guessed from counts or ordering. A valid later link excludes only the
named held predecessor from the current outcome; its failed checks, report,
task revision and status remain unchanged in history. Command verification and
lead acceptance of the later task remain distinct.

# Fleet V5 contract tools

The native Fleet host installs the V5 contract capability when its computer
resolver is available. MCP exposes `fleet.contract.options`,
`fleet.contract.submit`, `fleet.contract.inspect`, `fleet.contract.amend`, and
`fleet.contract.cancel` only on that capability-backed host.

Write the job as task snippets, each with its completion contract and an
intention for every decision left to the worker:
[CONTRACT-SNIPPETS.md](CONTRACT-SNIPPETS.md) explains how, with a worked example.

## Submit

`fleet.contract.submit` accepts an `idempotencyKey` and a `contract` containing
`objective`, authorized `scope`, optional `rules`, `inputs`, `outputs`,
`checks`, `definitionOfDone`, `requirements`, exact `provider`, `model`,
`computerId`, canonical `productEffort` (or matching `userEffort` alias),
separate `vendorEffort`, `resourceLimits`, `constraints`, injected `policy`,
and optional `workforce`, `role`, `roles`, and `coordination`. A caller does not
supply a candidate ID, root node ID, or current Fleet control revision.
`expectedControlRevision` remains an optional compatibility precondition.

`resourceLimits.maxAgents` is enforced against the selected configuration's
agent ceiling. Adaptive workforce requests bind the ceiling and allowed roles
to the durable Fleet contract membership; `minimumAgents` and `roles` report
guaranteed initial members only. Unsupported resource limit dimensions refuse
before preparation.
Only complete currently eligible configurations are selectable. Unknown
outcome and cost estimates remain unknown; cost dimensions require explicit
policy weights and compatible observations. No vendor rates are inferred.

The operation prepares a stopped native worker, writes the ordinary Fleet job
with rules and checks, then resumes through Fleet's control path. Native
provider/account admission still runs at resume. Unconfirmed external outcomes
remain unknown and are inspected instead of replayed automatically.

## Options and baseline

`fleet.contract.options` returns schema, `baselineConfiguration`, and
`baselineConfigured`, plus a provider summary. Each provider names the account
Fleet will use, or null when that identity is unknown, then its models and
the allowed efforts for each model, whether a team (adaptive) contract is
possible, and the max agents. The full configuration list and its operational
supply metadata are included only when the request sets `detail` to true.
Candidate IDs are receipt join keys and are not returned. A sole current
candidate can serve as baseline. For a multi-candidate cold start, inject
`policy.baselineConfiguration` from an options result. Fleet resolves it to an
internal ID only after an exact, unique configuration match.

Options accepts the same configuration-affecting setup selectors as submit:
exact provider/model/computer and effort filters plus `role`, one guaranteed
root `roles` entry, `workforce`, `resourceLimits.maxAgents`, and
`coordination`. `detail` is a boolean and is not forwarded as a setup selector.
Workforce and resource ceilings must agree. These selectors
are resolved against whole configurations; discovery does not prepare a worker.
Unsupported resource dimensions refuse before catalog resolution.

The native adapter prepares solo and adaptive workforces on its own computer.
TEAA Extended's FRA Hub routing facade forwards a complete contract to the
computer named by computerId before native preparation. Omission or the Hub's
own computerId keeps the local path. Unknown and unpaired destinations refuse;
there is no automatic placement or fallback. The target owns its entire job,
workers, workspace, account admission, checks and stored contract record.

With routing enabled, options retains the local baseline and adds computers,
each with its computerId, reachability and its own configurations/provider
summary. Explicit computerId reads that target's options and baseline. Leads
continue using the same nine tools on the central Hub. Review remains a pure
local draft review; library adds per-computer libraries and completeness, with
an optional computerId selector. Determinacy runs beside the target workspace.

The central StateStore keeps an immutable contract-to-computer index in
fleet.v5.contract-routes. It survives Hub/gateway restart. Inspect, amend,
cancel and answer resolve this index and forward unchanged target revision
preconditions. expectedControlRevision refers to target Fleet control state.
A target outage reports status unreachable, lastSeenAt (nullable before first
contact) and an explicitly lastKnown native summary, never a fabricated failed
job. An offline cancellation is unconfirmed and is not queued. Reconnect
revalidates the existing paired identity and reads real state; it does not
resubmit, resume or replay an interrupted mutation. A repeated identical
idempotencyKey returns the same contract; conflicting content or computerId
refuses before forwarding. Lost outcomes stay unknown until inspection.

## Inspect, amend, cancel

`inspect` joins native job items to the current or archived task record by node
and task revision. Worker-reported completion, Fleet command verification, and
lead assessment are separate. Fleet-run commands can mark the contract
`verified`; only native lead assessment marks it `accepted`. A declared folder
workspace also runs an absence gate on each completion command: the command
must fail on an empty copy of that workspace and on an omitted workspace.
The empty mutant is created directly in a private temporary directory; source
bytes are never copied merely to delete them. This avoids charging the
content-copy budget for absence checks. Content-mutant tests still enforce
the unchanged copy budget. Temporary-workspace failures remain unknown.
Until that result passes for the current check, task and input digest, or the
lead records a waiver with a reason, inspect keeps `checkedOutcome` off
`verified` and `accepted`. A string scope has no workspace to empty, so its
command verification is unchanged. The gate is cached; resubmit, amend and
rework do not re-run it while the digest is unchanged. Missing evidence
remains unknown. Verification rework, held work, job completion, and
cancellation retain the native Fleet states.

For a configured workforce, `workforceMembers` separately reports the currently
retained Fleet members' node ID, parent, state, turn, role, and provider. The
content-free `operationalObservation.workforce` projection returns aggregate
member, role, and state counts without member identifiers. Incomplete worker
snapshots leave membership unknown.

`amend` requires the contract revision. Rule changes use native `job-rule`;
objective or requirement changes append a marked follow-up with the original
scope. Its checks are local to that amendment revision. Prior native work and
its check results remain in history. To carry a prior check onto the appended
item, name its stable ID in `patch.persistChecks`; see
[Fleet V6 amendment transitions](FLEET-V6-AMENDMENTS.md). A composed objective
amendment includes both the composed objective and the new instruction in the
native work item. Ambiguous amendment effects reconcile by marker and are not
duplicated. `cancel` closes through native `job-close`; this records Fleet's
hold/close semantics without claiming process rollback.

### Failed native startup

An unfinished native worker in `failed` state is projected as contract
`recovery_required` with `execution.status: failed`, an unknown outcome and
`automaticReplay: false`. A logical job that still says `running` does not
override the failed worker. Inspection may update the retained observation but
never resumes, restarts, stops or launches a worker. Terminal verification/hold
and paused-job semantics remain unchanged.

When the native host commits a startup failure, its error identifies that exact
failed launch. Native control binds it to the current actor, tree, job, node,
session and task revision. The contract retains this versioned `startupFailure`
evidence and its exact original `submitOperation` (`unknown` and failure code
included). `startupFailure.binding.launchId` names the native public worker
`sessionId`; it is a generated execution identifier, never a link credential.
Later job counters cannot turn that original failed-start intent into a confirmed
submission. A foreign or reused native identity makes inspection unknown with
`FLEET_V5_NATIVE_EXECUTION_MISMATCH`, without borrowing that execution's Asks.

An explicit `cancel` can clean up this otherwise unknown submit only when fresh
native job/task/full-worker and complete inventory reads match that retained
failure exactly. It must still be the original unstarted current task and launch,
with no model thread or turn and no changed descendant membership. Missing or
older unbound failure evidence can explain `recovery_required` but cannot enable
this exception. Ordinary unknown preparation/amendment/answer operations remain
uncancellable; this is not a general permission to cancel unknown jobs.

The exceptional cleanup persists its intent before native effects and sends an
internal `expectedExecution` fence to native `job-close` and `stop-subtree`.
Inside native control's serialized mutation, the actor/tree/job/node/launch/task,
failure details and membership are checked again, in addition to the existing
contract and control revision checks. A changed identity or failure refuses
before the affected mutation. Only a complete positive native stop-subtree receipt
for every bound member, plus matching stopped native readback, establishes
quiescence and `cancelled`. `failed`/`none`, an empty thread, a positive root with
an incomplete/negative member list, or stopped labels alone prove no cleanup.

The original failure and unknown submit evidence survive successful cleanup.
Failed stops, lost responses and interrupted result writes retain the bound
cleanup intent as unknown across reopen. Neither inspection nor another cancel
automatically repeats that lifecycle mutation. Existing confirmed-work
cancellation and its legacy reconciliation retain their previous behavior.

`resolves` on `answer` and `amend` names the open points an event settles. It
accepts an open point ID (`op-N`), the unit ID the point is on (such as
`objective:2` or `done:1`) or, for a composition, a requirement ID.

`ownerDecisionClasses` declares the owner-only classes for this contract. Omitted,
the list is exactly payment/purchase, physical security key or MFA,
publishing/public release, and irreversible deletion of unverified unique data.
An explicit list replaces that default. An Ask answer whose first line is
`hold: <class>` or `owner decision: <class>` is recorded on `ownerDecisions`
only when the class is in that list; the Ask stays open and the worker is not
resumed. Fleet does not open an owner question. Any other deferral is refused
with `FLEET_V6_OWNER_DECISION_REFUSED`, and the lead allows the Ask or amends
the list. A classes-only amendment does not append work.

## Stored records

Fleet stores one contract record per idempotency key in memory namespace
`fleet.v5.contracts`. One stored value holds at most 32 KB, and a record grows
with worker reports, asks, events and the after view, so the record is split:

- The head keeps the record's identity and state.
- The review (`review.before`) is always stored apart.
- The largest other fields are stored apart while the head would still not fit.

Each part is stored as content-addressed pieces in `fleet.v5.contract-parts`
under `<record key>/<field>/<head revision>/<sha256>/<n>`:

- The pieces are written before the head and checked against their digest when
  read.
- An unchanged part keeps its pieces.
- Once a new head is saved, the pieces only the previous head named are
  overwritten with a small released marker, because the store has no
  single-key delete.

`inspect` returns the joined record, so open point IDs stay the ones the
submitted review gave. A record stored whole by an earlier build reads as
before. A missing or altered piece is refused with
`FLEET_V5_RECORD_PART_MISSING`.

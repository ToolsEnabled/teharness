# Fleet V6 6.0.0-alpha.1 — private standalone candidate

This is a private development candidate. Packaging and a scripted native Linux
smoke do not authorize installation, publication, production cutover or actual
model work. Node.js 22.19 or newer is required. Provider CLIs, accounts,
credentials, histories and model services are not bundled or configured.

From the extracted package, verify every file before setup:

```sh
node verify.cjs
node runtime/bin/fleetV6.js --version
node runtime/bin/fleetV6.js setup --workspace /absolute/path/to/workspace --actor codex
node runtime/bin/fleetV6.js status
```

The V6 default state root is `~/.fleetV6`, generation 6, with transactional SQLite
tree storage. Choose fresh state. An explicit `--state-root /absolute/path/to/new-state`
is available on setup and subsequent commands. Keep private state outside the
authorized workspace. Setup does not select a paid route or create a login.
It inherits the launching environment; use deliberate workspace and folder scope.
The product's native state/actor/tree/generation checks remain authoritative.
Older entries refuse V6 state, and the V6 entry refuses earlier-generation state.
Same-generation `rebind` does not migrate earlier state.

For native MCP clients, use the verified runtime entry:

```sh
node runtime/bin/fleetV6.js serve --state-root /absolute/path/to/state --actor codex
```

Ordinary V6 leads expose the V5 contract tools, V6 owned resume, and V6 graph tools, without
duplicating names. V5 retains its contract-only ordinary surface. V6 graphs
admit as many model-worker nodes as the lead declares. `maxConcurrent` is a
positive integer checked against live tree slots (`fleet.tree_width` and
`fleet.tree_depth`). When those slots are busy the graph is still admitted and
ready nodes wait until a slot frees. A request that can never fit is refused
with the live setting to raise. Complete native contracts, guards and checked
dependency artifacts are required. Large graphs and growing observations use
validated native record parts while each generic memory value remains capped
at 32,768 bytes and keeps its credential protection. See [graphs](FLEET-V6-GRAPHS.md) and
[contract/amendment semantics](FLEET-V6-AMENDMENTS.md).

Native administration is an explicit choice. For an operator-managed fixture or
authorized runtime, the same native APIs support retained attachment and calls:

```sh
node runtime/bin/fleetV6.js hub start --state-root /absolute/path/to/state --actor codex --tree-key chosen-tree
node runtime/bin/fleetV6.js serve --attach --state-root /absolute/path/to/state --actor codex --tree-key chosen-tree
node runtime/bin/fleetV6.js call --admin --state-root /absolute/path/to/state --actor codex --tree-key chosen-tree fleet.control '{"action":"read"}'
node runtime/bin/fleetV6.js hub stop --state-root /absolute/path/to/state --actor codex --tree-key chosen-tree
```

Workers-off setup is limited to explicit administrative maintenance. Ordinary
V6 serve refuses it with `FLEET_V6_WORKERS_REQUIRED`. Worker links retain their
assigned native authority. Failed native startup is reported as recovery required,
with the original unknown submit intent and provider error retained. Inspection
does not restart or stop workers. Exceptional cleanup requires exact current
native execution identity and a complete positive native quiescence receipt;
unbound, stale or foreign evidence stays refused or unknown. See
[native contract recovery](FLEET-V5-CONTRACTS.md).

Provider models and effort options come from the current native catalog. This
package does not demonstrate actual provider rollout, model quality, benchmark
cost, or account availability. Unknown outcomes must be inspected before retry;
an unknown response is not an absent launch. No account, authentication or
conversation history is copied by packaging. Offline separate-root V5 transfer
has its own [supported procedure and limits](FLEET-V6-TRANSFER.md).

The measured package qualification targets native Linux x64 with isolated fake
vendor metadata and scripted in-memory provider sessions, without actual model
or authentication calls. Linux graph content guards require Bubblewrap and the
relevant kernel namespace support; unavailable isolation refuses graph work.
Artifact descriptor checks currently require Linux `/proc/self/fd`. This is not
Windows, other-host, general deployment, or actual-model qualification. The
builder's Windows target remains metadata packaging support, not a native
Windows readiness claim.

The intended builder is `installer/fleetV2/build.py --generation 6`. It requires
a clean committed source and a fresh output directory. Its sorted explicit
common allowlist closes the shared runtime dependencies for generations 2–6;
older archives may contain newer runtime modules, while their selected entry,
manifest, README, default root, generation checks and native surface remain
generation-specific. Candidate archives record exact source commit and member
digests. A later report-only commit is not the source commit of an earlier build.


V6 contract recovery uses `fleet.contract.resume` on its creating native MCP
connection or an authenticated original durable owner context. Inspect first,
then provide `contractId`, current `expectedRevision` and native
`expectedTaskRevision`. Optional `expectedControlRevision` also fences the
native read. A positive result resumes the existing unfinished stopped or
paused task on the original provider thread. Native launch/session IDs rotate
normally; contract, job, node, task, checks, account route and conversation stay
bound. Each explicit request permits one attempt. Repeating the original request
only inspects/replays its retained handle; unknown outcomes never authorize a
second wake.

For recovery across separate `call` processes, reconnects and hub restarts,
prepare an explicit private context before submitting work. Start the native
hub, then use these V6-only commands with its same state/actor/tree:

```sh
node runtime/bin/fleetV6.js owner create --state-root /absolute/path/to/state --actor codex --tree-key chosen-tree --owner-context /home/user/.local/state/fleet-owners/project/owner.json
node runtime/bin/fleetV6.js call --state-root /absolute/path/to/state --actor codex --tree-key chosen-tree --owner-context /home/user/.local/state/fleet-owners/project/owner.json fleet.contract.options '{}'
node runtime/bin/fleetV6.js serve --attach --state-root /absolute/path/to/state --actor codex --tree-key chosen-tree --owner-context /home/user/.local/state/fleet-owners/project/owner.json
node runtime/bin/fleetV6.js owner revoke --state-root /absolute/path/to/state --actor codex --tree-key chosen-tree --owner-context /home/user/.local/state/fleet-owners/project/owner.json
```

The native issuer creates an opaque capability in an exclusive 0600 regular
file inside its own 0700 directory. Missing directories are created privately;
existing unsafe permissions, aliases, symbolic/hard links, malformed files and
wrong/revoked proofs refuse. Existing context files are never replaced. Pass
only the path to native CLI flags; never paste capability values into tool
arguments, logs, results, packages or shared storage. Keep custody outside worker
workspaces. Native call/serve read it privately and authenticate over the existing
private hub socket. The hub registry retains only a scoped nonsecret verifier,
issuance/revocation metadata, and public owner identity. Revocation retains both
file and history, fences existing owner recovery connections and prevents future
proof authentication. It does not change existing native administrative rights.
Plain `serve --owner-context` attaches to the existing hub; `--hub` may start its
same bound hub when needed. These custody operations are qualified on Linux;
other platforms refuse this opt-in feature without changing anonymous clients.

Ownership comes from the native issuer and secret proof, never the actor name,
client label, claimed conversation, file path alone or ordinary tool arguments.
The context is bound to generation/stateRoot/native actor/tree; it does not prove
an external human caller. It changes no sign-in, account/default route or global
permission. Clients without the option keep the creating-connection-only scope.
A missing option or newly issued context cannot adopt an earlier anonymous or
legacy contract. Unproven routed and graph-internal ownership remains refused.
Resume also refuses current open Asks, completed/held/rejected/cancelled work,
stale contract/task revisions, missing thread or positive quiescence, changed
route/configuration, unknown prior effects, live work, closing hosts and
multi-member subtrees. No automatic recovery loop or cross-lead confirmation
gate is added.

`fleet.contract.inspect` retains native stop history and its latest attribution
when available: bound principal, native runtime peer evidence where verified,
origin, redacted optional reason, exact node/task/launch/thread, control revision,
time and quiescence. Client labels are not authentication proof. An external
human or historical caller remains unknown when the native producer lacks that
evidence. Native stop, pause and subtree stop retain evidence; normal host exit
awaits owned process quiescence and records its own origin without forced exit.
V5 ordinary leads retain their existing contract surface without owned resume.

Native review storage retains the original submitted contract as a private,
versioned preimage, bound to the immutable submission identity. Only the exact
canonical review digest is encoded for memory storage; reads recompute it and
restore the same public bytes. Amendments keep that original provenance rather
than deriving it from the latest contract. Valid legacy string reviews remain
readable. Encoded reviews with missing, unsupported or corrupted source refuse;
user text and arbitrary digest fields retain the generic credential scanner.

## Configuration discovery and measured selection

`fleet.contract.options` applies exact top-level `computerId`, `provider`,
`model`, and `vendorEffort` filters to whole configurations. Omit a dimension
to enumerate its available choices. `workforce.providers` is an allowlist for
the complete workforce, not an additional list of configurations. Counts depend
on the current native catalog. `eligibleCandidateCount` is available even with
`request.detail: false`; it counts unique choices whose current eligibility is
positively known. `request.detail: true` includes individual configurations and
their eligibility; unknown eligibility does not count as eligible.

V6 selection reads retained native contract evidence through the normal typed
record and parts decoder. An original plain single-task contract or one-task snippet composition with exact native
checks, a terminal authoritative accepted or rejected assessment, and complete
contract-scoped measured token usage can supply a trial. Verification alone and
provider success do not establish acceptance. Missing usage, open Asks, changed
assessments, amendments, multiple work items, and uncertain reads stay unknown.
Fresh assessments reach the next ordinary submission through targeted native
job/task/usage reads; no manual post-assessment contract inspection is needed.
Preparation revalidates supply without recursively collecting observations.
Original evidence and assessment time remain retained; inspection does not add
a trial. Reassessment or amendment invalidates current use without relabelling
the original trial.

Comparability retains objective, scope, rules, checks, inputs, outputs, budgets,
constraints and reliability/cost policy. One-task compositions use positively
validated compiled work, including parameters and completion checks. Independent
author/review timestamps do not change work identity; original catalogs/reviews
remain retained, and effective review verdicts still distinguish evidence. Only exact discovery filters and the
declared fallback configuration are excluded from the work comparison. Each
trial must match its original selected candidate, full configuration and runtime.
Selection uses only explicitly weighted measured dimensions: input, output and
total tokens, and executed checks. No account quota, inferred dollars or missing
costs are supplied. Insufficient comparable evidence keeps the declared baseline
and the selector's existing uncertainty receipt. This is a local evidence path,
not a benchmark or automatic model promotion.

Private native record parts retain their original public digest and idempotency identities. New part metadata uses a versioned digest-word representation, owner-key and field bindings, and a reconstructed-record integrity digest. The reader validates every piece before accepting the head; valid legacy raw parts remain readable. Generic memory credential detection and the 32KB per-value limit still apply. Rollback requires a matching quiescent source/state preimage; an older binary is not qualified to read newly encoded state. Keep prior state and packages when preparing a transfer.

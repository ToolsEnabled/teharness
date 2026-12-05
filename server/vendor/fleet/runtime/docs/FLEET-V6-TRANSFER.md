# Fleet V5 to V6 separate-root transfer

Fleet V6 is a new native generation with its own default state root, `~/.fleetV6`. The V5 source root remains the frozen rollback copy. The importer does not stop a source hub, launch a model or worker, replay a task, or copy provider login/credential homes. Actor, tree, account, model, and conversation identifiers remain state references; they do not transfer sign-in or prove that the referenced account is available on the target host.

## Supported preparation

This alpha supports offline transfer of a standalone Linux Fleet V5 state whose host configuration uses the transactional SQLite tree format. Close the V5 lead and workers through Fleet, resolve pending external publications, then verify no source server, worker, state writer, process claim, or uncertain publication remains. The importer refuses live or unreadable ownership evidence and does not signal processes. Keep the source directory and its bytes unchanged throughout the transfer.

Choose a new, absent, physical destination directory with a private parent. The source, destination, and runtime directories must not overlap. From a shell using the candidate V6 checkout, run:

```sh
node bin/fleetV6.js import-v5 \
  --source-state-root /absolute/path/to/.fleetV5 \
  --state-root /absolute/path/to/new/.fleetV6
node bin/fleetV6.js status --state-root /absolute/path/to/new/.fleetV6
```

The importer inventories and hashes the private source files, validates V5 host and machine records, checks tree identities and control records, copies source records into the new root, retains original control and tree records under `v5-import-originals/`, detaches runtime process/session ownership, and converts each SQLite tree while preserving its cold history. It verifies copied bytes, reads each converted tree back, checks the final source census, validates the new runtime binding, and writes `host-mode.json` last as the activation marker. The JSON result reports the number of trees and files and confirms that no workers started. A failed or interrupted import may leave an unactivated destination; inspect it and use a fresh empty destination for another attempt.

The import preserves recorded tasks, task history, rules, Asks, checks, contracts, compositions, metrics, model/account/conversation references, and actor/tree identity when those records are supported by the current V5 formats. It never discards held, failed, unknown, or unresolved work to make validation pass. Unsupported files that cannot be safely interpreted, malformed ownership records, mixed tree generations, source races, symbolic links, files with shared links, non-private source files, and an existing destination cause refusal before activation. SQLite inspection uses disposable copies so source database and sidecar bytes stay unchanged.

After transfer, inspect retained work and explicitly resume workers through Fleet. The copied session IDs are cleared; provider conversations remain references and are restored only through normal Fleet lifecycle behavior. The importer does not establish real-owner cutover from fixture evidence. Verify the installation and account custody on the intended host before any operational cutover.

## Rollback

To return to V5, stop using the V6 destination and serve the still-preserved V5 source with the matching V5 runtime. V6 work created after transfer exists only in the V6 destination. Preserve the complete V6 root, including its tree databases, `v5-import-originals/`, runtime records, and traces, before rollback. Review and reconcile later V6 tasks and outcomes explicitly after returning; do not rewind files in place, replay tasks blindly, or assume the V5 snapshot contains new V6 history. Keep both roots until that reconciliation is complete.

## Limits and pending integration

This is an offline Linux preparation path for standalone V5 SQLite state. It does not import plugin installations, copy credentials, transfer provider sessions, migrate to another machine, merge later V6 work back into V5, or perform live cutover. Windows import remains unsupported. Final graph tool implementation/host wiring and package-wide acceptance are pending lead integration after the separate graph-source checked-byte acceptance. The V6 ordinary surface reserves the graph tool names, but this entry-source patch does not provide a graph mock or implementation.

For a local package inspection, `npm pack --dry-run` lists the package contents. A locally built archive can be produced with `npm pack --pack-destination /absolute/path/to/private-staging`; this does not publish or install it. Review the archive against the transfer and platform limits above before use.

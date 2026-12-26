'use strict';

// Pure decision for one part of a Fleet V6 graph that is being cancelled.
//
// Proved in Lean 4 (`verification/refinement/GraphCancelSettlement.lean`) and
// checked exhaustively by `verification/refinement/graph-cancel-settlement-conformance.mjs`.
//
// A part's cancellation is settled only on positive native evidence that its
// work cannot continue: its native contract has ended, or a native lookup by the
// part's own idempotency key proves that no contract was ever created. A lookup
// that could not run, a recorded contract that the lookup no longer finds, or a
// miss while this graph service is still inside the part's own submit call (the
// contract may be created when that call returns) stays unknown and is examined
// again on the next graph inspection. A live contract is never called settled;
// Fleet asks the native service to cancel it, or waits while a cancellation it
// already asked for is still in progress.
//
// Before this policy (2026-12-02, owner TEHarness conversation), a cancelled graph
// whose parts had already completed natively without passing their guards
// mapped those parts to `unknown` on every inspection, and a part whose submit
// outcome was unknown stayed `unknown` forever, so the graph never left
// `cancellation-unknown` and TEHarness kept telling the owner it was checking work
// that no agent was doing.

// Native contract states in which no further work happens without a new native
// action. A native `held` contract waits on its own hold; its guard projection
// counts it as failed, exactly as graph reconciliation does, so its part settles
// as `failed` and the hold itself is left to the native service.
const NATIVE_TERMINAL = Object.freeze(['completed', 'cancelled', 'closed', 'failed', 'held']);

// Graph part statuses that need no further cancellation work.
const SETTLED_PART = Object.freeze(['verified', 'failed', 'cancelled']);

function cancelledPartResolution({
  readable = false,
  found = false,
  recordedContract = false,
  submitInFlight = false,
  nativeTerminal = false,
  nativeCancelling = false,
  passed = false,
  failed = false,
} = {}) {
  if (!readable) return 'unknown';
  if (!found) return recordedContract || submitInFlight ? 'unknown' : 'cancelled';
  if (!nativeTerminal) return nativeCancelling ? 'await-native-cancel' : 'request-native-cancel';
  if (passed) return 'verified';
  if (failed) return 'failed';
  return 'cancelled';
}

module.exports = Object.freeze({ NATIVE_TERMINAL, SETTLED_PART, cancelledPartResolution });

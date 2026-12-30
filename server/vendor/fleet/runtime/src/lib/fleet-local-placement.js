'use strict';

// D3. The placement record of a computer with no computer registry installed.
//
// With a registry, the contract router runs the placement step and every submit result
// carries the decision it made (fleet-v5-contract-routing.js withPlacement). With no
// registry the router is not built at all, so the submit result carried no `placement`
// key anywhere and nothing recorded that the work had been placed on this computer, or
// why. The work did run locally — that is the intended outcome — but a lead could not
// tell "placed here because this is the only computer" from "placement never ran".
//
// This wraps the LOCAL contract service only. It adds no transport, no registry read, no
// measurement, no probe and no wait: the decision is made from this computer's own
// identity and the contract's own declared effort/resource class, both of which are
// already in hand. A remote router is still built only when a routing config or a
// computer registry is configured.

const { demandOf, localOnlyPlacement } = require('./fleet-placement');

/**
 * contracts: the local Fleet V5 contract service.
 * localComputerId: this computer's id, or a function returning it (it may throw; the
 *   decision then records that the identity could not be read instead of inventing one).
 */
function withLocalPlacement(contracts, { localComputerId = null, nowMs = Date.now } = {}) {
  if (!contracts || typeof contracts.submit !== 'function') return contracts;
  const readId = typeof localComputerId === 'function'
    ? localComputerId
    : () => (typeof localComputerId === 'string' && localComputerId ? localComputerId : null);
  const decide = (args) => {
    let id = null, failure = null;
    try { id = readId(); }
    catch (error) { failure = error && typeof error.code === 'string' && error.code ? error.code : 'UNKNOWN'; }
    if (typeof id !== 'string' || !id) { id = null; if (failure === null) failure = 'LOCAL_IDENTITY_UNKNOWN'; }
    return localOnlyPlacement({ localComputerId: id, reason: failure,
      demand: demandOf(args && args.contract), nowMs: nowMs() });
  };
  const submit = async (...args) => {
    const value = await contracts.submit(...args);
    // A record that already carries a placement keeps it; this never overwrites a decision.
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.placement) return value;
    return { ...value, placement: decide(args[0] || {}) };
  };
  // Readable, so a lead or a check can tell "placed here because this is the only
  // computer" from "placement never ran". The contract router has no such property.
  return Object.freeze({ ...contracts, submit, placementMode: 'local-only' });
}

module.exports = Object.freeze({ withLocalPlacement });

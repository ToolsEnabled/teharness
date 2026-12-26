'use strict';

// Pure lifecycle decisions for completed workers whose idle sessions were
// released to free memory (`node.idleReleased === true`).
//
// Proved in Lean 4 (`verification/refinement/FleetIdleReleaseAmend.lean`) and
// checked exhaustively by `fleet-idle-release-amend-conformance.mjs`.

function amendmentQuiesceDisposition({
  taskCompleted = false,
  idleReleased = false,
  pauseRequested = false,
  hasLiveSession = false,
  retiringSession = false,
} = {}) {
  return taskCompleted && idleReleased && !pauseRequested && !hasLiveSession && !retiringSession
    ? 'preserve-idle-release'
    : 'require-manager-pause';
}

function laneWakeIdleReleaseAction({
  reopenedLane = false,
  idleReleased = false,
  nodePaused = false,
  turnQuiescent = false,
  hasLiveSession = false,
  pauseRequested = false,
  retiringSession = false,
  hasSubmission = false,
  hasActiveTurn = false,
  waitingAccount = false,
} = {}) {
  return reopenedLane && idleReleased && nodePaused && turnQuiescent
    && !hasLiveSession && !pauseRequested && !retiringSession
    && !hasSubmission && !hasActiveTurn && !waitingAccount
    ? 'resume-with-transition'
    : 'none';
}

module.exports = { amendmentQuiesceDisposition, laneWakeIdleReleaseAction };

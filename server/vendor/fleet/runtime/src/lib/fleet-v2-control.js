'use strict';

// One retained control record per tree. Root lifecycle authority is independent
// of the worker messaging graph. All edits are revision checked and serialized.
const clone = value => JSON.parse(JSON.stringify(value));
const results = require('./fleet-task-results');
const { isDeepStrictEqual } = require('node:util');
function refuse(code, message) { throw Object.assign(new Error(require('./fleet-recovery').message(code, message, { tool: 'fleet.control' })), { code }); }
function text(value, label, maximum) {
  if (typeof value !== 'string' || !value.trim() || (maximum !== undefined && value.length > maximum))
    refuse('FLEET_CONTROL_TEXT_INVALID', `${label} must be nonempty text${maximum === undefined ? '' : ` of at most ${maximum} characters`}.`);
  return value;
}
function identifier(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value))
    refuse('FLEET_CONTROL_ID_INVALID', 'Use a bounded tree record id.');
  return value;
}
function createFleetControl({ document, persist, history, rootSessionId, command, stopSubtree, settings, slotStatus, resources, observability, accounts, diagnosticRoot, recoveryVersion = 0, isClosing = () => false, maintenanceContract = null, requireTaskRevision = false, scopedRevisions = false, onAsk = () => {}, onLane = () => {}, wake = () => {}, onCommitted = () => {}, assignmentContinuation = true, assignmentBackoffMs = 30000, attribution = () => null, inspect = () => document.nodes.map(({ nodeId, state, sessionId }) => ({ nodeId, state, sessionId })), now = () => new Date().toISOString() }) {  if (!document.fleetControl) document.fleetControl = { v: 1, revision: 0, tasks: {}, rules: {}, asks: {} };
  const valid = value => value && typeof value === 'object' && !Array.isArray(value);
  const state = () => {
    const value = document.fleetControl;
    if (value.v !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
        !['tasks', 'rules', 'asks'].every(key => valid(value[key])))
      refuse('FLEET_CONTROL_STORE_INVALID', 'The retained control record is invalid; it was preserved.');
    return value;
  };
  state();
  const writeRevisions = require('./fleet-control-revisions');
  if (scopedRevisions) writeRevisions.validate(state().writeRevisions, state().revision);
  let queue = Promise.resolve();
  // A lead-alert hook must not call back into this queue from inside it.
  // The host schedules that work after the turn's commits have finished.
  let controlDepth = 0;
  let committedDuringTurn = false;
  function serial(operation, project = value => value) {
    const result = queue.then(async () => {
      controlDepth += 1;
      try {
        const value = project(await operation());
        return value === undefined ? undefined : clone(value);
      } finally {
        controlDepth -= 1;
        if (controlDepth === 0 && committedDuringTurn) {
          committedDuringTurn = false;
          try { onCommitted(); } catch { /* a lead alert must not change the control result */ }
        }
      }
    });
    queue = result.catch(() => {});
    return result;
  }
  function noteCommitted() {
    if (controlDepth > 0) { committedDuringTurn = true; return; }
    try { onCommitted(); } catch { /* a lead alert must not change the control result */ }
  }
  // verify(next) may refuse the edit before anything is saved.
  function commit(edit, verify, historyUpdates) {
    const before = document.fleetControl;
    let next = require('./fleet-state-draft').produce(state(), draft => {
      edit(draft);
      if (verify) verify(draft);
      draft.revision += 1;
      draft.updatedAt = now();
    });
    if (recoveryVersion === 1) {
      const rows = require('./fleet-v6-execution-lineage').taskTransitions(document, before, next,
        require('./fleet-v6-owned-recovery').rootPrincipal(document, rootSessionId), now());
      if (rows.length) next = {...next, executionTransitions:[...(next.executionTransitions || []), ...rows]};
    }
    if (scopedRevisions) next = writeRevisions.retain(before, next, document.nodes);
    document.fleetControl = next;
    try { persist(document, { historyUpdates }); } catch (error) { document.fleetControl = before; throw error; }
    noteCommitted();
    return document.fleetControl;
  }
  function retainTaskWork(value, nodeId, report) {
    // A task may be archived or its worker retired before this work is done.
    // Retain a discoverable pointer in the same control record, rather than
    // requiring a parent/oversight consumer to search all task history.
    const id = 'tw_' + require('node:crypto').createHash('sha256').update(nodeId + ':' + report.taskRevision).digest('hex').slice(0, 24);
    report.reportId = id;
    const node = document.nodes.find(node => node.nodeId === nodeId);
    value.workReports ||= {};
    const previous = value.workReports[id];
    value.workReports[id] = { ...report, id, taskRef: { nodeId, taskRevision: report.taskRevision,
      parentNodeId: node?.parentNodeId || null }, actor: document.root?.actor || null,
      history: [...(previous?.history || []), clone(report)] };
  }
  function assignment(nodeId) {
    const value = state();
    const task = value.tasks[nodeId];
    if (!task || task.status === 'removed') return null;
    return { revision: value.revision, completed: task.status === 'completed' || task.status === 'held', taskRevision: task.taskRevision || 1, ...(task.keepConversation ? { keepConversation: true } : {}), ...(task.lane ? { lane: task.lane } : {}), text: render(value, nodeId, task),
      status: task.status, ...(task.workStatus ? { workStatus: clone(task.workStatus) } : {}), ...(task.verification ? { verification: clone(task.verification) } : {}),
      ...(task.submission ? { submission: clone(task.submission) } : {}), ...(task.assessment ? { assessment: clone(task.assessment) } : {}) };
  }
  function rulesFor(nodeId) {
    const value = state();
    return { revision: value.revision, text: [
      ...Object.entries(value.rules).filter(([, rule]) => rule.active).map(([id, rule]) => `${id}: ${rule.text}`),
      ...lanes.rulesBlock(value, nodeId),
      ...(Object.keys(value.policies || {}).length ? ['Orchestration policy rules:', JSON.stringify(value.policies)] : [])
    ].join('\n') };
  }
  function render(value, nodeId, task, { includeRules = true } = {}) {
    const rules = Object.entries(value.rules).filter(([, rule]) => rule.active).map(([id, rule]) => `${id}: ${rule.text}`);
    const laneRules = lanes.rulesBlock(value, nodeId);
    const asks = Object.entries(value.asks).filter(([, ask]) => ask.nodeId === nodeId && ask.status === 'answered' && (ask.taskRevision || 1) === (task.taskRevision || 1))
      .map(([id, ask]) => `${id}: ${ask.question}\nAnswer: ${ask.answer}`);
    // Measured live 2026-10-26: a worker passed the control revision as its
    // expectedTaskRevision and was refused. Name both numbers for what they are.
    const rendered = [`Durable task ${nodeId}:${task.taskRevision || 1}; taskRevision ${task.taskRevision || 1} (expectedTaskRevision defaults to your turn); control revision ${value.revision}`,
      ...(task.lane ? ['Fleet assignment from a lead (agent-generated). Direct owner instructions govern in case of conflict.'] : []),
      task.text,
      ...(task.workStatus ? ['Explicit work status (separate from turn delivery): ' + JSON.stringify(task.workStatus)] : []),
      ...(!task.lane && (!assignmentContinuation || task.autoContinue === false)
        ? ['Automatic continuation is disabled for this assignment. Wait inside this turn for expected outside events. waitSeconds records a deadline but cannot schedule another turn while continuation is disabled.'] : []),
      ...(task.requirements ? [results.render(task.requirements)] : []),
      ...(task.verification ? [task.verification.status === 'failed'
        ? `Fleet command verification failed (attempt ${task.verification.attempt}, failed verifications ${task.verification.failures}). Rework required: fix every failed check, run the lead commands yourself, then complete again.\n`
          + task.verification.checks.filter(check => check.status === 'failed').map(check => `${check.id}: exit ${check.exitCode}, timedOut=${check.timedOut}\n${check.outputTail}`).join('\n\n')
        : `Fleet command verification: ${task.verification.status} (attempt ${task.verification.attempt}).`] : []),
      ...(task.lane && value.lanes?.[task.lane]?.lastFailure?.taskRevision === task.taskRevision
        ? ['Retained failed/uncertain turn (inspect existing artifacts before repeating work):', JSON.stringify(value.lanes[task.lane].lastFailure)] : []),      ...(includeRules && laneRules.length ? [laneRules.join('\n')] : []),
      ...(includeRules && rules.length ? ['Internal Fleet rules (agent-generated coordination):', ...rules] : []), ...(asks.length ? ['Answered asks:', ...asks] : [])].join('\n\n');
    return rendered;
  }
  const lanes = require('./fleet-v2-lanes').createLanes({ historyPage: input => history?.historyPage(document, input), state: () => state(), commit, nodes: () => document.nodes, now, stamp: (by, fields) => stamp(by, fields),
    actor: () => document.root?.actor || null, env: arguments[0]?.env, maxNoProgressTurns: arguments[0]?.maxNoProgressTurns,
    measure: (value, nodeId, text) => render(value, nodeId, { ...(value.tasks[nodeId] || { taskRevision: 1 }), text, status: 'assigned' }) });
  // Delivery cannot undo a task transition, but a lost notice must be visible.
  // Keep the latest failure in the authoritative record, including when the
  // notice itself could not be serialized. Queue retention behind this edit.
  function noticeFailed(event, stage, cause) {
    const failure = { code: 'FLEET_NOTICE_FAILED', stage, nodeId: event.nodeId,
      ...(event.laneId ? { laneId: event.laneId } : {}), status: event.status,
      message: String(cause?.message || cause).slice(0, 500), at: now() };
    serial(() => commit(value => { value.lastNoticeError = failure; })).catch(error => {
      process.emitWarning(`Fleet could not retain a notice failure: ${String(error.message || error).slice(0, 500)}`,
        { code: 'FLEET_NOTICE_RECORD_FAILED' });
    });
  }
  function announce(events, { verification = false } = {}) {
    for (const event of events || []) {
      let notice;
      try {
        // A draft proxy cannot enter another immutable state edit (the host
        // inbox). Materialize verification from committed state, never a draft.
        notice = clone({ ...event, ...(verification ? { verification: state().tasks[event.nodeId].verification } : {}) });
      } catch (error) { noticeFailed(event, 'build', error); continue; }
      try {
        Promise.resolve(onLane(notice)).then(() => {
          if (notice.maintenanceId) {
            try { commit(value => { const row = value.maintenanceContinuity?.[notice.maintenanceId]; if (row) { row.handoffStatus = 'delivered'; row.handoffAt ||= now(); } }); }
            catch (error) { noticeFailed(event, 'receipt', error); }
          }
        }, error => noticeFailed(event, 'delivery', error));
      } catch (error) { noticeFailed(event, 'delivery', error); }
    }
  }
  function nudge(nodeId) {
    if (nodeId) { try { Promise.resolve(wake(nodeId)).catch(() => {}); } catch { /* the next turn boundary or watch tick picks it up */ } }
  }
  function assertRoot(sessionId) {
    if (sessionId !== rootSessionId) refuse('FLEET_CONTROL_ROOT_REQUIRED', 'Only this tree orchestrator may edit assignments, rules, answers and settings or control lifecycle.');
  }
  // Who made an edit when several orchestrators share one tree (a Fleet hub).
  // Without a hub the getter answers null and no field is written.
  const stamp = (by, fields) => (typeof by === 'string' && by ? fields : {});
  // ASSIGNMENT CONTINUATION. Measured 2026-10-26 on the owner's hubs: every V3
  // and V4-builder worker session ran exactly one turn, because only lanes and
  // agent.continue ever sent a next turn. A plain assignment stopped at each
  // turn end until a lead noticed and resumed it, for hours when the lead
  // client was not running. So an open plain assignment now gets its next turn
  // at the idle turn boundary, the way a lane task does, unless the lead set
  // autoContinue false. A known idle boundary can recover after hub restart;
  // manager-stopped or paused workers stay stopped. Continuation never
  // answers or bypasses an open ask, and stops after a failed turn or after
  // AUTO_UNCHANGED_LIMIT automatic turns that record no new progress; the task
  // stays assigned and the lead is told. A lead-started turn resets the count.
  const AUTO_UNCHANGED_LIMIT = 3;
  // WAITING IS NOT A LOOP. Measured 2026-10-26 (bench long-haiku/on): a worker
  // that armed its own file watcher and ended its turn got three automatic
  // turns within ten seconds, each recording a fresh timestamped note (so the
  // unchanged guard never fired), then asked the lead to stop the loop. Short
  // automatic turns that end unfinished now space the next one out (30 s,
  // doubling to 15 min); a turn of 2 minutes or more is real work and resets
  // the spacing, as does a lead-started turn. A worker can also say how long
  // it is waiting: progress with waitSeconds replaces exponential spacing and
  // resets the short-turn streak. Tiny waits use the initial spacing (at most
  // 30 seconds) as a floor from progress time, so they cannot create a hot
  // polling loop. assignmentBackoffMs=0 disables pacing for fixture callers.
  const AUTO_SHORT_TURN_MS = 120000;
  const AUTO_BACKOFF_MAX_MS = 15 * 60000;
  const AUTO_WAIT_MAX_SECONDS = 30 * 24 * 60 * 60;
  const autoWaitFloorMs = Math.min(Math.max(0, assignmentBackoffMs), 30000);
  const autoDelayMs = auto => (auto?.shortStreak > 0 && assignmentBackoffMs > 0)
    ? Math.min(assignmentBackoffMs * 2 ** (auto.shortStreak - 1), AUTO_BACKOFF_MAX_MS) : 0;
  const autoMark = task => require('node:crypto').createHash('sha256')
    .update(JSON.stringify({ progress: task?.progress || null, status: task?.status || null })).digest('hex');
  function plainTask(value, nodeId) {
    const task = value.tasks[nodeId];
    return task && !task.lane && !lanes.laneAt(value, nodeId) ? task : null;
  }
  function openAskFor(value, nodeId, task) {
    return Object.values(value.asks).some(ask => ask.nodeId === nodeId && ask.status === 'open' && (ask.taskRevision || 1) === (task.taskRevision || 1));
  }
  function autoNotice(nodeId, status, reason) { return { laneId: null, nodeId, n: null, status, reason }; }
  // The control revision of the assignment a worker last read in full. With
  // node.assignmentRevision (the revision its current turn was sent with) it
  // tells whether a live correction has reached the worker.
  const seenAssignment = new Map();
  let compactRootCache = null;
  let workersBySigCache = null;
  let fullReadIndexCache = null;
  function inspectCached(wSig = workersSignature()) {
    if (document.nodes.length === 0) {
      const list = inspect();
      const byId = new Map();
      for (const w of list) if (w?.nodeId) byId.set(w.nodeId, w);
      return { wSig, list, byId };
    }
    if (!workersBySigCache || workersBySigCache.wSig !== wSig) {
      const list = inspect();
      const byId = new Map();
      for (const w of list) if (w?.nodeId) byId.set(w.nodeId, w);
      workersBySigCache = { wSig, list, byId };
    }
    return workersBySigCache;
  }
  function fullReadIndex(value, wSig) {
    const nodeCount = document.nodes.length;
    if (fullReadIndexCache && fullReadIndexCache.revision === value.revision
        && fullReadIndexCache.updatedAt === value.updatedAt
        && fullReadIndexCache.wSig === wSig
        && fullReadIndexCache.nodeCount === nodeCount) {
      return fullReadIndexCache;
    }
    const nodeById = new Map();
    const lineage = recoveryVersion === 1 ? require('./fleet-v6-execution-lineage') : null;
    const executionMembers = lineage ? {} : null;
    for (let i = 0; i < nodeCount; i += 1) {
      const node = document.nodes[i];
      nodeById.set(node.nodeId, node);
      if (lineage) executionMembers[node.nodeId] = lineage.member(node);
    }
    if (executionMembers) Object.freeze(executionMembers);
    const asksByNodeId = new Map();
    for (const entry of Object.entries(value.asks || {})) {
      const nid = entry[1]?.nodeId;
      if (!nid) continue;
      let arr = asksByNodeId.get(nid);
      if (!arr) { arr = []; asksByNodeId.set(nid, arr); }
      arr.push(entry);
    }
    const taskHistoryByNodeId = value.taskHistory ? new Map() : null;
    if (taskHistoryByNodeId) {
      for (let i = 0; i < value.taskHistory.length; i += 1) {
        const task = value.taskHistory[i];
        const nid = task?.nodeId;
        if (!nid) continue;
        let arr = taskHistoryByNodeId.get(nid);
        if (!arr) { arr = []; taskHistoryByNodeId.set(nid, arr); }
        arr.push(task);
      }
    }
    const lanesByNodeId = value.lanes ? new Map() : null;
    if (lanesByNodeId) {
      for (const entry of Object.entries(value.lanes)) {
        const nid = entry[1]?.nodeId;
        if (!nid) continue;
        let arr = lanesByNodeId.get(nid);
        if (!arr) { arr = []; lanesByNodeId.set(nid, arr); }
        arr.push(entry);
      }
    }
    const executionTransitionsByNodeId = new Map();
    for (const event of value.executionTransitions || []) {
      const nid = event?.after?.binding?.nodeId;
      if (!nid) continue;
      let arr = executionTransitionsByNodeId.get(nid);
      if (!arr) { arr = []; executionTransitionsByNodeId.set(nid, arr); }
      arr.push(event);
    }
    const administrativeResumesByNodeId = new Map();
    for (const event of value.administrativeResumes || []) {
      const nid = event?.after?.binding?.nodeId;
      if (!nid) continue;
      let arr = administrativeResumesByNodeId.get(nid);
      if (!arr) { arr = []; administrativeResumesByNodeId.set(nid, arr); }
      arr.push(event);
    }
    const stopHistoryByNodeId = new Map();
    for (const event of value.stopHistory || []) {
      const nid = event?.target?.nodeId;
      if (!nid) continue;
      let arr = stopHistoryByNodeId.get(nid);
      if (!arr) { arr = []; stopHistoryByNodeId.set(nid, arr); }
      arr.push(event);
    }
    const ownedRecoveryByNodeId = new Map();
    for (const entry of Object.entries(value.ownedRecovery || {})) {
      const nid = entry[1]?.before?.binding?.nodeId;
      if (!nid) continue;
      let arr = ownedRecoveryByNodeId.get(nid);
      if (!arr) { arr = []; ownedRecoveryByNodeId.set(nid, arr); }
      arr.push(entry);
    }
    fullReadIndexCache = {
      revision: value.revision,
      updatedAt: value.updatedAt,
      wSig,
      nodeCount,
      nodeById,
      executionMembers,
      asksByNodeId,
      taskHistoryByNodeId,
      lanesByNodeId,
      executionTransitionsByNodeId,
      administrativeResumesByNodeId,
      stopHistoryByNodeId,
      ownedRecoveryByNodeId,
    };
    return fullReadIndexCache;
  }
  function workersSignature() {
    let sig = '';
    for (const n of document.nodes) {
      sig += `${n.nodeId}:${n.state}:${n.turn}:${n.taskRevision || 0}:${n.assignmentRevision || 0}:${n.sessionId || ''}:${n.updatedAt || ''}:${n.error ? 1 : 0};`;
    }
    return sig;
  }
  function assignmentTurn({ nodeId, phase, status, ...details }) {
    const value = state();
    const task = plainTask(value, nodeId);
    if (!task) return null;
    if (task.status !== 'assigned') {
      // The worker finished during an automatic turn: that attempt is over.
      if (phase !== 'next' && task.auto?.pending) commit(edit => { edit.tasks[nodeId].auto = { ...edit.tasks[nodeId].auto, pending: false }; });
      return null;
    }
    if (details.taskRevision !== undefined && details.taskRevision !== (task.taskRevision || 1)) return null;
    if (phase === 'unsent') {
      // The automatic turn was prepared but never sent (rules became unreadable).
      if (task.auto?.pending) commit(edit => {
        const current = edit.tasks[nodeId], auto = current.auto;
        if (auto.followup) current.followupPending = true;
        current.auto = { ...auto, pending: false, turns: Math.max(0, (auto.turns || 0) - (auto.followup ? 0 : 1)) };
      });
      return null;
    }
    if (phase === 'ended' || phase === 'failed') {
      if (phase === 'ended' && status === 'interrupted') {
        if (task.auto?.pending) commit(edit => { edit.tasks[nodeId].auto = { ...edit.tasks[nodeId].auto, pending: false }; });
        return null;
      }
      if (phase === 'failed' || status !== 'completed') {
        const message = details.reason;
        const safetyRefusal = details.providerReason === 'safety-refusal' && details.code === 'MODEL_API_SAFETY_REFUSAL';
        const stoppedReason = safetyRefusal ? 'provider-safety-refusal' : 'turn-failed';
        const reason = safetyRefusal
          ? `Automatic continuation stopped because the model API explicitly refused this request for safety reasons. No provider fallback or retry was selected. The task stays assigned; inspect the retained work and resume only through an explicit owner-directed action.`
          : `Automatic continuation stopped: the provider turn ended with status ${phase === 'failed' ? (status || 'submission-uncertain') : status}${details.code ? ` (${details.code})` : ''}. Cause: ${message} The task stays assigned; inspect the retained work, then resume the worker.`;
        commit(edit => { edit.tasks[nodeId].auto = { ...(edit.tasks[nodeId].auto || { turns: 0 }), pending: false, unchanged: 0, mark: autoMark(edit.tasks[nodeId]), stopped: { reason: stoppedReason, status: status || 'submission-uncertain', message, ...(details.code ? { code: details.code } : {}), at: now() } }; });
        announce([autoNotice(nodeId, 'paused', reason)]);
        return null;
      }
      const events = [];
      commit(edit => {
        const current = edit.tasks[nodeId];
        const auto = { turns: 0, unchanged: 0, ...(current.auto || {}) };
        const mark = autoMark(current);
        const changed = mark !== auto.mark;
        // The host says which turn ended: one it sent automatically, a turn
        // the lead started (spawn, resume, answer), or a delivered message.
        // Older hosts without the field fall back to the pending hint.
        const source = details.source || (auto.pending ? 'automatic' : 'directed');
        if (source === 'automatic') {
          auto.unchanged = changed ? 0 : (auto.unchanged || 0) + 1;
          const ranMs = auto.sentAt ? Date.parse(now()) - Date.parse(auto.sentAt) : Infinity;
          auto.shortStreak = !current.waitUntil && ranMs < AUTO_SHORT_TURN_MS ? (auto.shortStreak || 0) + 1 : 0;
        } else if (source === 'directed' || changed) { auto.unchanged = 0; auto.stopped = null; if (source === 'directed') auto.shortStreak = 0; }
        if (source === 'directed') delete current.followupPending;
        auto.mark = mark; auto.pending = false; auto.endedAt = now(); delete auto.followup;
        if (!auto.stopped && auto.unchanged >= AUTO_UNCHANGED_LIMIT) {
          auto.stopped = { reason: 'no-progress', at: now() };
          events.push(autoNotice(nodeId, 'waiting', `Automatic continuation stopped after ${auto.unchanged} automatic turns without new recorded progress. The task stays assigned; give direction (task edit or answer) or resume the worker`));
        }
        current.auto = auto;
      });
      announce(events);
      return null;
    }
    // phase "next": an idle, sendable worker with no lane.
    // A lead's explicit follow-up is a directed turn, even when automatic
    // continuation is off. The host still admits it only for a running idle worker.
    const followup = task.followupPending === true;
    if ((!assignmentContinuation || task.autoContinue === false || task.auto?.stopped) && !followup || openAskFor(value, nodeId, task)) return null;
    // Not yet: the worker said it is waiting, or recent short turns asked for room.
    // The host's watch tick asks again; nothing is recorded meanwhile.
    const nowMs = Date.parse(now());
    if (phase === 'recoverable') return !task.auto?.pending ? { ready: true } : null;
    if (task.waitUntil && nowMs < Date.parse(task.waitUntil)) return null;
    // A retained explicit wait also wins over a pre-fix streak after restart.
    if (!task.waitUntil && task.auto?.endedAt && nowMs - Date.parse(task.auto.endedAt) < autoDelayMs(task.auto)) return null;
    if (phase === 'recover') {
      const node = document.nodes.find(node => node.nodeId === nodeId);
      return node?.assignmentRecovery?.taskRevision === (task.taskRevision || 1)
        && !task.auto?.pending ? { ready: true } : null;
    }
    const correction = task.amendedRevision > (document.nodes.find(node => node.nodeId === nodeId)?.assignmentRevision || 0);
    const next = commit(edit => {
      const current = edit.tasks[nodeId];
      const auto = { turns: 0, unchanged: 0, ...(current.auto || {}) };
      if (auto.mark === undefined) auto.mark = autoMark(current);
      if (followup) auto.followup = true; else { auto.turns += 1; delete auto.followup; }
      if (current.waitUntil) auto.shortStreak = 0;
      auto.pending = true; auto.sentAt = now();
      delete current.followupPending;
      current.auto = auto;
      delete current.waitUntil;
    });
    const current = next.tasks[nodeId];
    const brief = render(next, nodeId, current, { includeRules: false });
    const lead = `Fleet sent this automatically: your assignment is not finished (automatic turn ${current.auto.turns}). Continue it from your saved work. `
      + 'Record concrete progress with fleet.control action progress, finish with complete, or use hold with the reason if it cannot be finished. '
      + 'For an expected file, job, timer or other outside event, wait inside this turn (including waiting for any shell job or monitor), or call progress with a numeric waitSeconds from 1 to 2592000 (30 days), then end the turn. For example: {action: "progress", expectedTaskRevision: 1, text: "Waiting for the export", waitSeconds: 900}; use your actual taskRevision. Fleet sends the next eligible automatic turn at that deadline, with a 30-second minimum wait and no short-turn backoff. A watcher alone does not postpone continuation. If a wait call is refused, correct its numeric input or wait inside this turn; a scheduling refusal is not a reason to hold the task. '
      + 'Do not end a waiting turn without waitSeconds or spend automatic turns checking once each. The automatic-turn count is not a deadline for an outside event. Use an Ask only when a lead decision or intervention is needed; an expected event still within its promised time needs waiting. Measure elapsed time from this assignment or your recorded checks, not a copied file or directory modification time. '
      + `Fleet stops sending these turns after ${AUTO_UNCHANGED_LIMIT} automatic turns without new recorded progress and tells the lead.`;
    const context = `Fleet sent ${followup ? 'a lead follow-up' : correction ? 'a lead correction' : 'an automatic turn'} at ${current.auto.sentAt}`
      + `${task.waitUntil ? `; waitUntil ${task.waitUntil} has passed` : ''}.`;
    return { laneId: null, n: null, fresh: false, attempt: current.auto.turns, ...(followup ? { source: 'directed' } : {}),
      text: `${context}\n\n${followup ? 'The lead assigned this follow-up. Continue in this conversation from your retained work.' : lead}\n\n${brief}`, taskRevision: current.taskRevision || 1, revision: next.revision, brief };
  }
  function replaceTask(nodeId, taskText, newTask, by, taskRequirements, options = {}) {
    text(taskText, 'Task');
    if (options.autoContinue !== undefined && typeof options.autoContinue !== 'boolean') refuse('FLEET_CONTROL_INPUT_INVALID', 'autoContinue must be true or false.');
    if (options.keepConversation !== undefined && typeof options.keepConversation !== 'boolean') refuse('FLEET_CONTROL_INPUT_INVALID', 'keepConversation must be true or false on action task.');
    const conversation = options.keepConversation === true ? { keepConversation: true } : {};
    const optOut = options.autoContinue === false ? { autoContinue: false } : {};
    const required = results.requirements(taskRequirements);
    const node = document.nodes.find(node => node.nodeId === nodeId);
    if (!node) refuse('FLEET_CONTROL_NODE_UNKNOWN', 'This task needs an existing tree worker.');
    const lane = lanes.laneAt(state(), nodeId);
    const live = node.state === 'running' || node.state === 'starting';
    // A correction to the current open assignment no longer interrupts the
    // worker: its next turn (automatic or lead-started) renders the new text.
    // Reopening terminal plain work with keepConversation is an explicit
    // follow-up; other replacements and opted-out assignments need a pause.
    const priorTask = state().tasks[nodeId];
    if (priorTask?.status === 'verifying' && options.keepConversation === true && !newTask)
      refuse('FLEET_TASK_VERIFYING', 'Fleet is verifying the retained completion; wait for its checks before assigning a conversation follow-up.');
    const reopen = !lane && options.keepConversation === true && ['completed', 'held'].includes(priorTask?.status);
    const amendable = !lane && !newTask && priorTask && priorTask.status === 'assigned' && priorTask.autoContinue !== false && assignmentContinuation;
    if (live && !amendable && !reopen) refuse('FLEET_TASK_PAUSE_REQUIRED', 'Pause this worker before editing its assignment.');
    if (lane) refuse('FLEET_LANE_ACTIVE', `This worker runs lane ${lane[0]}; append tasks with lane-add, or close the lane with lane-close before replacing its task.`);
    if (live && !reopen) {
      const next = commit(value => {
        const previous = value.tasks[nodeId];
        value.taskHistory ||= []; value.taskHistory.push({ nodeId, ...previous, retiredAt: now() });
        const keptRequirements = required === undefined ? previous.requirements : required;
        const { auto, ...rest } = previous;
        value.tasks[nodeId] = { ...rest, text: taskText, editedAt: now(), amendedWhileRunning: true, amendedRevision: value.revision + 1, ...stamp(by, { editedBy: by }), ...conversation, ...optOut,
          ...(keptRequirements ? { requirements: keptRequirements } : {}), ...(auto?.pending ? { auto: { turns: auto.turns || 0, unchanged: 0, mark: auto.mark, pending: true } } : {}) };
        if (required === undefined && !keptRequirements) delete value.tasks[nodeId].requirements;
      });
      nudge(nodeId);
      return next;
    }
    const next = commit(value => {
      const previous = value.tasks[nodeId];
      const taskRevision = previous ? (previous.taskRevision || 1) + (newTask || ['completed', 'held', 'removed'].includes(previous.status) ? 1 : 0) : 1;
      if (previous) { value.taskHistory ||= []; value.taskHistory.push({ nodeId, ...previous, retiredAt: now() }); }
      if (taskRevision !== (previous?.taskRevision || 1)) for (const ask of Object.values(value.asks))
        if (ask.nodeId === nodeId && ask.status === 'open') { ask.status = 'superseded'; ask.supersededAt = now(); }
      const keptRequirements = required === undefined && taskRevision === previous?.taskRevision ? previous.requirements : required;
      // A correction of the same assignment keeps an earlier opt-out unless
      // the lead turns automatic turns back on explicitly.
      const keptOptOut = options.autoContinue === undefined && taskRevision === previous?.taskRevision && previous?.autoContinue === false ? { autoContinue: false } : optOut;
      value.tasks[nodeId] = { text: taskText, taskRevision, status: 'assigned', editedAt: now(), ...stamp(by, { editedBy: by }), ...conversation, ...(live && reopen ? { followupPending: true } : {}), ...keptOptOut, ...(taskRevision === previous?.taskRevision && previous?.workStatus ? { workStatus: previous.workStatus, workStatusHistory: previous.workStatusHistory || [] } : {}), ...(keptRequirements ? { requirements: keptRequirements } : {}) };
    });
    if (live && reopen) nudge(nodeId);
    return next;
  }
  function resumeError(cause, nodeId) {
    let error = cause;
    if (require('./error-taxonomy').adaptToolError(cause).code === 'INTERNAL_ERROR') {
      const diagnostics = require('./fleet-diagnostics');
      const diagnostic = diagnostics.recordInternalError(cause, { root: diagnosticRoot, tool: 'fleet.control', action: 'resume', nodeId });
      error = Object.assign(new Error('Resume could not be confirmed. Read fleet.control state and the retained diagnostic before retrying.', { cause }), { code: 'FLEET_RESUME_FAILED' });
      diagnostics.linkDiagnostic(error, diagnostic);
    }
    try {
      const worker = inspect().find(row => row.nodeId === nodeId);
      const binding = require('./fleet-execution-identity').current(document, nodeId);
      if (binding && cause?.nativeFailedLaunch?.nodeId === nodeId && cause.nativeFailedLaunch.launchId === binding.launchId
          && worker?.sessionId === binding.launchId && worker.state === 'failed' && worker.turn === 'none'
          && worker.threadId === null && worker.lastTurn === null && typeof worker.error?.code === 'string') {
        // This is failure/ownership evidence, NEVER a process-quiescence receipt.
        error.nativeStartupFailure = { schema: 'ai.toolsenabled/fleet-startup-failure/v1', source: 'Fleet resume failure', binding, state: 'failed', turn: 'none',
          threadId: null, lastTurn: null, error: clone(worker.error), controlRevision: state().revision };
      }
    } catch { /* Unavailable diagnostics cannot erase the original resume failure or establish an execution binding. */ }
    return error;
  }
  function checkExecutionIdentity(input, nodeId) {
    if (input.expectedExecution === undefined) return;
    if (!require('./fleet-execution-identity').same(input.expectedExecution,
      require('./fleet-execution-identity').current(document, nodeId)))
      refuse('FLEET_V5_CANCEL_OWNERSHIP_UNKNOWN', 'The exact native execution identity changed before cleanup; no lifecycle mutation was dispatched.');
    const node = document.nodes.find(row => row.nodeId === nodeId);
    if (node.state !== 'failed' || node.turn !== 'none' || node.threadId !== null || node.lastTurn !== null
        || typeof input.expectedExecution.failureCode !== 'string' || node.error?.code !== input.expectedExecution.failureCode
        || node.error?.message !== input.expectedExecution.failureMessage)
      refuse('FLEET_V5_CANCEL_OWNERSHIP_UNKNOWN', 'The bound native startup failure changed before cleanup; no lifecycle mutation was dispatched.');
  }
  function checkTaskRevision(input, task, required = false) {
    if (input.expectedTaskRevision === undefined && !required) return;
    if (!task || !Number.isSafeInteger(input.expectedTaskRevision) || input.expectedTaskRevision !== (task.taskRevision || 1))
      refuse('FLEET_TASK_STALE_REVISION', 'This report does not match the assigned taskRevision.');
  }
  function checkWriteRevision(input, action) {
    const revision = input.expectedRevision, current = state();
    const targetScoped = scopedRevisions && (input.revisionScope === 'target'
      || input.revisionScope === undefined && ['task', 'pause', 'stop', 'resume', 'answer', 'assess', 'work-status'].includes(action));
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > current.revision
        || revision !== current.revision && !(targetScoped && writeRevisions.unchanged(current, document.nodes, input, action)))
      refuse('FLEET_CONTROL_STALE_REVISION', targetScoped
        ? 'This target or its shared context changed; read its current state before editing.'
        : 'Read the latest control revision before changing it.');
  }  // Port the existing alpha5 answer+resume operation with a retained attempt.
  // A replay never starts another process, including after a later lead pause
  // or a crash between dispatch and its receipt. Explicit action resume is the
  // recovery route after the lead inspects an unconfirmed or failed attempt.
  async function resumeAnswered(id, by) {
    const ask = state().asks[id];
    const skip = (code, reason, extra = {}) => ({ resumed: false, nodeId: ask.nodeId, code, reason: require('./fleet-recovery').message(code, reason, { tool: 'fleet.control' }), ...extra });
    if (ask.status !== 'answered') return skip('FLEET_ASK_NOT_ANSWERED', `The ask is ${ask.status}; its answer no longer reaches the worker.`);
    const task = state().tasks[ask.nodeId];
    if (!task || (ask.taskRevision || 1) !== (task.taskRevision || 1)) return skip('FLEET_ASK_SUPERSEDED', 'This answer belongs to an earlier task.');
    if (task.status === 'verifying') return skip('FLEET_TASK_VERIFYING', 'Fleet is verifying the retained completion; the answer is saved without starting another turn.');
    if (ask.resumeAttempt) return skip('FLEET_ANSWER_RESUME_RECORDED', 'This answer already has a resume attempt. Inspect the worker; use action resume explicitly if more work is needed.',
      { replay: true, attempt: clone(ask.resumeAttempt), nextAction: { action: 'read', nodeId: ask.nodeId } });
    if (['completed', 'held', 'removed'].includes(task.status)) return skip('FLEET_TASK_COMPLETED', `The task is ${task.status}; assign its next task explicitly.`);
    const node = document.nodes.find(node => node.nodeId === ask.nodeId);
    if (!node) return skip('FLEET_CONTROL_NODE_UNKNOWN', 'The worker that asked is no longer in this tree.');
    if (['running', 'starting'].includes(node.state)) {
      // Retain the no-dispatch decision too: replay after a later explicit
      // pause must not turn the old answer into a fresh resume request.
      commit(value => { value.asks[id].resumeAttempt = { state: 'already-running', taskRevision: task.taskRevision || 1, at: now() }; });
      return skip('FLEET_WORKER_ACTIVE', 'The worker is already running; it can read the retained answer.');
    }
    const answeredBefore = recoveryVersion === 1 ? require('./fleet-v6-owned-recovery').snapshot(document,ask.nodeId) : null;
    commit(value => { value.asks[id].resumeAttempt = { state: 'pending', taskRevision: task.taskRevision || 1, at: now() }; });
    let result;
    try {
      result = await command({ action: 'resume-node', nodeId: ask.nodeId, parentSessionId: rootSessionId, stopAttributionManaged:true });
      if (!result || result.ok === false || result.resumed === false || (result.ok !== true && result.resumed !== true))
        refuse(result?.code || 'FLEET_RESUME_UNCONFIRMED', result?.reason || 'The host did not confirm that the worker resumed. Inspect its state before another lifecycle action.');
    } catch (cause) {
      const error = resumeError(cause, ask.nodeId);
      const code = error.code || 'FLEET_RESUME_FAILED', reason = require('./fleet-recovery').message(code, error.message || error, { tool: 'fleet.control' });
      const diagnostic = require('./fleet-diagnostics').diagnosticFor(error);
      commit(value => { value.asks[id].resumeAttempt = { ...value.asks[id].resumeAttempt, state: 'failed', code, reason, ...(diagnostic ? { diagnostic } : {}), finishedAt: now() }; });
      return skip(code, reason, { ...(diagnostic ? { diagnostic } : {}), nextAction: { action: 'read', nodeId: ask.nodeId } });
    }
    commit(value => {
      value.asks[id].resumeAttempt = { ...value.asks[id].resumeAttempt, state: 'succeeded', finishedAt: now() };
      if(answeredBefore){
        const recovery=require('./fleet-v6-owned-recovery'),after=recovery.snapshot(document,ask.nodeId);
        value.administrativeResumes=[...(value.administrativeResumes||[]),{schema:'ai.toolsenabled/fleet-administrative-resume/v1',
          principal:recovery.rootPrincipal(document,rootSessionId),before:answeredBefore,after,at:now(),controlRevision:state().revision+1,
          status:recovery.administrativeConfirmed(answeredBefore,after)?'confirmed':'unknown',nativeDecision:{action:'answer',askId:id,answerRevision:ask.answerRevision}}];
      }
      value.lifecycle = { nodeId: ask.nodeId, action: 'resume', at: now(), ...stamp(by, { by }) };
    });
    return { resumed: true, nodeId: ask.nodeId, result };
  }
  // Work can be saved successfully while its worker/job is deliberately at
  // rest. Describe the next existing control action without dispatching it.
  function workWait(input, result) {
    const action = input.action.replace(/^job(?=-|$)/, 'lane');
    const jobEdit = ['lane', 'lane-add', 'lane-rule', 'lane-resume', 'lane-schedule'].includes(action);
    const askEdit = ['answer', 'archive-ask'].includes(action);
    if (action !== 'task' && action !== 'pause' && !jobEdit && !askEdit && !(action === 'resume' && input.text !== undefined)) return {};
    const value = state(), ask = askEdit ? value.asks[input.id] : null;
    const lane = jobEdit ? value.lanes?.[input.id] : null;
    const nodeId = input.nodeId || ask?.nodeId || lane?.nodeId;
    const node = document.nodes.find(node => node.nodeId === nodeId), task = value.tasks[nodeId];
    if (action === 'pause' && task?.status !== 'assigned') return {};
    const wait = (waitsFor, nextAction) => ({ waitsFor,
      nextAction: nextAction.action === 'read' ? nextAction : { ...nextAction, expectedRevision: value.revision } });
    if (lane?.state === 'paused') return wait('job-resume', { action: 'job-resume', id: input.id });
    if (task?.status === 'verifying') return wait('verification', { action: 'read', nodeId });
    if (askEdit && ['completed', 'held'].includes(task?.status))
      return wait('task', { action: 'task', nodeId, keepConversation: true });
    if (result?.resume?.nextAction?.action === 'read' || ask?.resumeAttempt?.state === 'failed' || ask?.resumeAttempt?.state === 'pending')
      return wait('inspection', { action: 'read', nodeId });
    const open = Object.entries(value.asks).find(([, question]) => question.nodeId === nodeId && question.status === 'open'
      && (question.taskRevision || 1) === (task?.taskRevision || 1));
    if (open) return wait('answer', { action: 'answer', id: open[0] });
    if (node && !['running', 'starting'].includes(node.state)) return wait('resume', { action: 'resume', nodeId });
    if (!jobEdit && node?.turn === 'idle' && !task?.followupPending && (!assignmentContinuation || task?.autoContinue === false))
      return wait('resume', { action: 'pause', nodeId });
    return {};
  }
  function request(input = {}, sessionId, context) {
    const by = attribution();
    // Capture the revision sent to this turn before queuing the write. Reading
    // the current assignment here could relabel a late report as successor work.
    if (sessionId !== rootSessionId && ['ask', 'progress', 'complete', 'hold', 'work-status'].includes(input.action) && input.expectedTaskRevision === undefined) {
      const node = document.nodes.find(node => node.sessionId === sessionId);
      input = { ...input, expectedTaskRevision: node?.taskRevision };
    }
    return serial(async () => {
      const action = ({ job: 'lane', 'job-add': 'lane-add', 'job-rule': 'lane-rule', 'job-resume': 'lane-resume', 'job-close': 'lane-close', 'job-read': 'lane-read', 'job-schedule': 'lane-schedule' })[input.action] || input.action;
      if (input.revisionScope !== undefined) {
        assertRoot(sessionId);
        if (!['global', 'target'].includes(input.revisionScope) || input.revisionScope === 'target' && (!scopedRevisions || !writeRevisions.supported(action)))
          refuse('FLEET_CONTROL_REVISION_SCOPE_INVALID', 'Target-scoped revisions apply to V3 worker, Ask and job edits; use global revisions for shared edits and subtree actions.');
      }      for (const [field, actions] of Object.entries({ requirements: ['task', 'resume'], result: ['complete', 'hold'], assessment: ['assess'], workItems: ['lane', 'lane-add', 'lane-schedule'], schedule: ['lane-schedule'], waitSeconds: ['progress'], keepConversation: ['task'], contractId: ['usage-read'], workStatus: ['work-status'], remaining: ['work-status'], evidence: ['work-status'] }))
        if (input[field] !== undefined && !actions.includes(action)) refuse('FLEET_RESULT_INPUT_INVALID', `${field} does not apply to action ${action}.`);
      if (input.requirements !== undefined && action === 'resume' && input.text === undefined) refuse('FLEET_RESULT_INPUT_INVALID', 'Resume requirements accompany a new task text.');
      if (Object.hasOwn(input, 'resume') && (typeof input.resume !== 'boolean' || action !== 'answer'))
        refuse('FLEET_CONTROL_RESUME_INVALID', 'resume is a boolean option on action answer; otherwise use action resume.');
      if (input.includeWorkReports !== undefined) {
        assertRoot(sessionId);
        if (typeof input.includeWorkReports !== 'boolean' || action !== 'read' || typeof input.nodeId !== 'string' || !input.nodeId || input.view !== 'full')
          refuse('FLEET_CONTROL_REPORT_PROJECTION_INVALID', 'Work-report projection is a boolean on an exact full worker read.');
      }
      if (input.includeTaskEvidence !== undefined && (typeof input.includeTaskEvidence !== 'boolean' || action !== 'lane-read' || typeof input.id !== 'string' || input.view !== 'full'))
        refuse('FLEET_CONTROL_JOB_EVIDENCE_INVALID', 'Task evidence is a boolean on an exact full job read.');
      if (input.expectedRecovery !== undefined && (recoveryVersion !== 1 || action !== 'resume')) refuse('FLEET_V6_RECOVERY_UNAVAILABLE', 'Owned recovery requires the V6 native resume path.');
      if (input.expectedExecution !== undefined && !['lane-close', 'stop-subtree'].includes(action))
        refuse('FLEET_RESULT_INPUT_INVALID', 'An exact execution fence applies only to native job-close or stop-subtree.');
      if (action === 'history-read') {
        assertRoot(sessionId);
        if (!history) refuse('FLEET_HISTORY_UNAVAILABLE', 'Durable history requires SQLite tree storage.');
        return history.historyPage(document, input);
      }
      if (action === 'usage-read') {
        assertRoot(sessionId);
        if (Object.hasOwn(input, 'contractId') && (typeof input.contractId !== 'string'
            || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(input.contractId)))
          refuse('FLEET_USAGE_CONTRACT_ID_INVALID', 'contractId must be a bounded retained contract identifier.');
        return observability?.summary(input) || { enabled: false, wholeRun: { tokens: null, cost: null, complete: false } };
      }
      if (action === 'metrics-read') { assertRoot(sessionId); return observability?.history(input) || { enabled: false, entries: [], total: 0 }; }
      if (action === 'permission-profiles-read') { assertRoot(sessionId); return { revision: state().revision, profiles: permissionProfiles(), scope: 'workers-only', directUserProvenance: false }; }
      if (['maintenance-pause','maintenance-adopt'].includes(action)) {
        assertRoot(sessionId);
        const maintenanceId = input.maintenanceId;
        if (typeof maintenanceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(maintenanceId)) refuse('FLEET_MAINTENANCE_ID_INVALID', 'maintenanceId must be a bounded stable identifier.');
        identifier(input.nodeId); identifier(input.questionId); text(input.responsibleLead, 'Responsible lead', 160);
        checkWriteRevision(input, action); checkTaskRevision(input, state().tasks[input.nodeId], true);
        const node = document.nodes.find(row => row.nodeId === input.nodeId), task = state().tasks[input.nodeId];
        const identity = { actor: document.root?.actor || null, treeKey: document.treeKey || null, nodeId: input.nodeId, taskRevision: task?.taskRevision || 1, sessionId: node?.sessionId || null, threadId: node?.threadId || null, questionId: input.questionId, responsibleLead: input.responsibleLead, contractId: task?.lane || null, item: task?.laneItem || null, reportId: task?.workStatus?.reportId || null, reportAt: task?.workStatus?.at || null };
        const prior = state().maintenanceContinuity?.[maintenanceId];
        if (prior) {
          if (!isDeepStrictEqual(prior.identity, identity) || (prior.operation || 'maintenance-pause') !== (action === 'maintenance-adopt' ? 'adopt-host-close' : action) || action === 'maintenance-adopt' && (!isDeepStrictEqual(prior.before, input.maintenanceExecution) || !isDeepStrictEqual(prior.stopEvidence,input.maintenanceStop))) refuse('FLEET_MAINTENANCE_IDENTITY_MISMATCH', 'This maintenance id is already bound to a different task, session, question or lead.');
          if (prior.status === 'complete') {
            if (prior.handoffStatus !== 'delivered') announce([{ nodeId: input.nodeId, laneId: identity.contractId, n: identity.item, status: 'maintenance-paused', reason: 'Maintenance paused unfinished native work; inspect the retained maintenance record before any resume.', maintenanceId, questionId: input.questionId, responsibleLead: input.responsibleLead, durableReceiptId: `maintenance-${maintenanceId}` }]);
            return { revision: state().revision, maintenance: clone(prior), replay: true };
          }
          refuse('FLEET_MAINTENANCE_PENDING', 'The prior maintenance pause is unresolved; inspect native state and the retained operation before retrying.');
        }
        const recovery = require('./fleet-v6-owned-recovery');
        if (isClosing()) refuse('FLEET_MAINTENANCE_HOST_CLOSING','Maintenance cannot adopt or pause a closing host.');
        if (!task || task.status !== 'assigned' || task.submission || task.workStatus?.status === 'completed'
            || action === 'maintenance-pause' && task.workStatus?.status !== 'unfinished')
          refuse('FLEET_MAINTENANCE_NOT_UNFINISHED', 'Maintenance requires a retained assigned task without submitted or completed work.');
        if (typeof task.lane !== 'string' || !task.lane || !Number.isSafeInteger(task.laneItem) || task.laneItem < 1)
          refuse('FLEET_MAINTENANCE_PROVENANCE_UNAVAILABLE', 'The assigned work has no exact native job/item binding for responsible-lead continuation.');
        const snapshot = recovery.snapshot(document,input.nodeId), job = state().lanes?.[task.lane];
        if (node?.pending && Object.keys(node.pending).length || !job || ['paused','closed','removed','held','completed'].includes(job.state)
            || action==='maintenance-adopt' && (!snapshot || snapshot.pendingConfiguration || snapshot.binding.memberNodeIds.length!==1
              || !job.items?.some(item=>item.n===task.laneItem && item.taskRevision===task.taskRevision && isDeepStrictEqual(item.requirements,task.requirements))))
          refuse('FLEET_MAINTENANCE_UNAVAILABLE','Pending, held, changed or non-single-worker execution cannot be adopted.');
        const openAsk = Object.values(state().asks).some(ask => ask.nodeId === input.nodeId && ask.status === 'open' && (ask.taskRevision || 1) === identity.taskRevision);
        if (openAsk) refuse('FLEET_MAINTENANCE_OPEN_ASK', 'An open worker ask prevents maintenance continuation; retain the hold for its owner.');
        let stopEvidence;
        if (action === 'maintenance-adopt') {
          const before=input.maintenanceExecution, stop=recovery.currentStop({stopHistory:state().stopHistory},snapshot);
          if (!before || before.state!=='running' || !['running','idle'].includes(before.turn) || before.taskStatus!=='assigned'
              || before.pendingConfiguration || !isDeepStrictEqual(before.binding,snapshot.binding)
              || !isDeepStrictEqual(before.conversation,snapshot.conversation) || before.laneItem!==snapshot.laneItem
              || before.jobState!==snapshot.jobState || node.state!=='stopped' || node.turn!=='none' || !node.threadId)
            refuse('FLEET_MAINTENANCE_IDENTITY_MISMATCH','The exact pre-close execution is no longer the stopped native task.');
          if (recoveryVersion!==1 || !stop || stop.action!=='host-close' || stop.quiescence!=='confirmed'
              || stop.principal?.origin!=='native-host-close' || stop.principal?.authority!=='bound-tree-root'
              || !isDeepStrictEqual(stop,input.maintenanceStop))
            refuse('FLEET_MAINTENANCE_QUIESCENCE_UNKNOWN','Only the exact confirmed native host-close proof can establish maintenance adoption.');
          const contract=typeof maintenanceContract==='function' ? await maintenanceContract(task.lane) : null;
          if(!contract || !['confirmed','reconciled'].includes(contract.operation?.status)
              || ['cancelled','completed','rejected','unknown','failed'].includes(contract.status))
            refuse('FLEET_MAINTENANCE_CONTRACT_UNRESOLVED','The native contract operation must be reconciled before maintenance adoption.');
          recovery.evidence(contract,{...state(),nativeIdentity:{actor:document.root?.actor,treeKey:document.treeKey},executionBindings:{[input.nodeId]:snapshot}},{...job,id:task.lane},{expectedTaskRevision:task.taskRevision});
          stopEvidence=clone(stop);
        } else {
          if (!node || node.state !== 'running' || node.turn !== 'idle' || !node.sessionId || !node.threadId)
            refuse('FLEET_MAINTENANCE_NOT_QUIESCENT', 'The exact assigned worker must be running at an idle turn boundary before maintenance pause.');
          stopEvidence=recoveryVersion===1 ? recovery.stopEvents(document,[input.nodeId],recovery.principal(context)||recovery.rootPrincipal(document,rootSessionId),'pause','Native maintenance pause',state().revision+1,'unknown')[0] : null;
        }
        const record = { schema: 'ai.toolsenabled/fleet-maintenance-continuity/v1', id: maintenanceId, operation:action==='maintenance-adopt'?'adopt-host-close':'maintenance-pause', identity, ...(action==='maintenance-adopt'?{before:clone(input.maintenanceExecution)}:{}), ...(stopEvidence?{stopEvidence}:{}), status: 'pending', handoffStatus: 'pending', createdAt: now(), createdBy: attribution() || null };
        if(action==='maintenance-pause') commit(value => { value.maintenanceContinuity ||= {}; value.maintenanceContinuity[maintenanceId] = record; });
        let result;
        try {
          result = action==='maintenance-adopt' ? {ok:true,stopped:true,quiescent:true,adoptedFromNativeStop:true} : await command({ action: 'pause-node', nodeId: input.nodeId, expectedSessionId:identity.sessionId, parentSessionId: rootSessionId, stopAttributionManaged: true });
          if (!result || result.ok !== true || (action==='maintenance-adopt'?result.stopped:result.paused) !== true || result.quiescent !== true) refuse(result?.code || 'FLEET_MAINTENANCE_PAUSE_UNCONFIRMED', 'Native pause did not confirm quiescence; the operation remains pending for inspection.');
        } catch (cause) {
          commit(value => { const row = value.maintenanceContinuity[maintenanceId]; row.status = 'unknown'; row.failure = { code: cause.code || 'FLEET_MAINTENANCE_PAUSE_UNKNOWN', at: now() }; if(stopEvidence && action==='maintenance-pause') value.stopHistory=[...(value.stopHistory||[]),{...stopEvidence,controlRevision:state().revision+1}]; }); throw cause;
        }
        commit(value => { value.maintenanceContinuity ||= {}; if(action==='maintenance-adopt') value.maintenanceContinuity[maintenanceId]=record; const row = value.maintenanceContinuity[maintenanceId]; row.status = 'complete'; row.completedAt = now(); row.pauseReceipt = clone(result); if(stopEvidence && action==='maintenance-pause'){row.stopEvidence={...stopEvidence,controlRevision:state().revision+1,quiescence:'confirmed'};value.stopHistory=[...(value.stopHistory||[]),row.stopEvidence];} });
        announce([{ nodeId: input.nodeId, laneId: identity.contractId, n: identity.item, status: 'maintenance-paused', reason: 'Maintenance paused unfinished native work; inspect the retained maintenance record before any resume.', maintenanceId, questionId: input.questionId, responsibleLead: input.responsibleLead, durableReceiptId: `maintenance-${maintenanceId}` }]);
        return { revision: state().revision, maintenance: clone(state().maintenanceContinuity[maintenanceId]), result };
      }
      if (action === 'resources-read') {
        assertRoot(sessionId);
        return { revision: state().revision, policy: require('./fleet-v2-resources').validatePolicy(state().resources || { mode: 'mechanical' }), runtime: resources?.snapshot() || null };
      }
      if (action === 'account-read') {
        assertRoot(sessionId);
        if (input.expectedRevision !== undefined && input.expectedRevision !== state().revision) refuse('FLEET_CONTROL_STALE_REVISION', 'Read the latest control revision before continuing account pages.');
        if (input.account && !accounts) refuse('FLEET_ACCOUNT_SERVICE_UNAVAILABLE', 'Configure the account service before requesting a current catalog.');
        const catalog = input.provider === 'codex' && input.account ? await accounts.catalog({ provider: input.provider, account: input.account }) : null;
        const inheritedAccount = node => {
          const binding = node.inheritedBinding;
          if (!binding || node.accountRoute || binding.authentication !== 'inherited-environment') return null;
          if (typeof binding.provider !== 'string' || typeof binding.configDir !== 'string' || !require('node:path').isAbsolute(binding.configDir)) return null;
          return { provider: binding.provider, configDir: binding.configDir, authentication: 'inherited-environment' };
        };
        const { selected: boundWorkers, page } = require('./fleet-v2-control-surface').pageEntries(document.nodes.filter(node => (node.accountRoute || inheritedAccount(node)) && (!input.nodeId || node.nodeId === input.nodeId)), input);
        return { page, ...(catalog ? { catalog } : {}), revision: state().revision, scope: 'future-provider-launches', defaults: clone(state().accountDefaults || {}),
          boundWorkers: boundWorkers.map(node => node.accountRoute ? ({ nodeId: node.nodeId, ...clone(node.accountRoute), ...(node.accountWithheldEnv ? { withheldEnv: clone(node.accountWithheldEnv) } : {}), state: node.state, threadId: node.threadId || null, ...(node.accountUsage ? { usage: clone(node.accountUsage) } : {}), ...(node.accountAdmission ? { admission: clone(node.accountAdmission) } : {}), ...(node.accountWorkEvidence ? { completion: clone(node.accountWorkEvidence) } : {}) })
            : ({ nodeId: node.nodeId, ...inheritedAccount(node), state: node.state, threadId: node.threadId || null })) };
      }
      if (action === 'settings-read') {
        assertRoot(sessionId);
        const { inventory, LEGACY_RULE_SETTINGS } = require('./fleet-v2-settings');
        const catalogue = inventory.entries.filter(row => !LEGACY_RULE_SETTINGS.has(row.id)).map(({ id, disposition, reason, original }) => ({ id, disposition, reason, control: original.control, default: original.default, ...(original.options ? { options: original.options } : {}) }));
        const oldIds = new Set(inventory.entries.map(row => row.id));
        for (const row of require('./settings-registry').loadRegistry().entries) if (!oldIds.has(row.id) && !LEGACY_RULE_SETTINGS.has(row.id))
          catalogue.push({ id: row.id, disposition: 'runtime-setting', reason: row.enforcedBy, control: row.control, default: row.default, ...(row.options ? { options: row.options } : {}) });
        return { revision: state().revision, policies: clone(state().policies || {}), accountRoutes: { control: 'account-select', read: 'account-read', providers: ['claude', 'codex', 'grok', 'gemini'], scope: 'future-launches', defaults: clone(state().accountDefaults || {}) }, catalogue, ...(slotStatus ? { slotLimits: slotStatus() } : {}) };
      }
      if (action === 'read') {
        const value = state();
        if (input.revisionOnly === true) return { revision: value.revision, updatedAt: value.updatedAt };
        const { compactTask, compactRecord, fullRecord, compactWorker, compactView, observeAsks } = require('./fleet-v2-control-surface');
        const compact = compactView(input, sessionId === rootSessionId);
        if (input.expectedRevision !== undefined && input.expectedRevision !== value.revision)
          refuse('FLEET_CONTROL_STALE_REVISION', 'The control record changed while reading; restart the paged read on the current revision.');
        if (sessionId === rootSessionId) {
          const scoped = input.nodeId || input.status || input.offset !== undefined || input.limit !== undefined;
          const singleNodeFull = !compact && Boolean(input.nodeId) && !input.status && input.offset === undefined && input.limit === undefined;
          const canCache = compact && !scoped && !input.id && input.includeWorkReports !== false;
          let visible, workers, historyCounts;
          const wSig = workersSignature();
          if (canCache && compactRootCache && compactRootCache.revision === value.revision && compactRootCache.updatedAt === value.updatedAt && compactRootCache.wSig === wSig) {
            visible = compactRootCache.visible;
            workers = compactRootCache.workers;
            historyCounts = compactRootCache.historyCounts;
          } else if (singleNodeFull) {
            const idx = fullReadIndex(value, wSig);
            const { writeRevisions, ...baseVisible } = value;
            const hasTask = Object.hasOwn(value.tasks, input.nodeId);
            const tasksObj = hasTask ? { [input.nodeId]: value.tasks[input.nodeId] } : {};
            const asksObj = hasTask ? Object.fromEntries(idx.asksByNodeId.get(input.nodeId) || []) : {};
            let lanesObj;
            if (value.lanes) {
              if (!hasTask) {
                lanesObj = {};
              } else {
                const ancestors = new Set([input.nodeId]);
                const visited = new Set();
                for (let node = idx.nodeById.get(input.nodeId); node && !visited.has(node.nodeId); node = idx.nodeById.get(node.parentNodeId)) {
                  visited.add(node.nodeId);
                  ancestors.add(node.nodeId);
                }
                if (ancestors.size === 1) {
                  lanesObj = Object.fromEntries(idx.lanesByNodeId.get(input.nodeId) || []);
                } else {
                  const laneEntries = [];
                  for (const ancId of ancestors) {
                    const list = idx.lanesByNodeId.get(ancId);
                    if (list) for (let i = 0; i < list.length; i += 1) laneEntries.push(list[i]);
                  }
                  lanesObj = Object.fromEntries(laneEntries);
                }
              }
            }
            visible = {
              ...baseVisible,
              tasks: tasksObj,
              asks: asksObj,
              ...(value.taskHistory ? { taskHistory: hasTask ? (idx.taskHistoryByNodeId.get(input.nodeId) || []).slice() : [] } : {}),
              ...(value.lanes ? { lanes: lanesObj } : {}),
            };
            const wEntry = hasTask ? inspectCached(wSig).byId.get(input.nodeId) : null;
            workers = wEntry ? [wEntry] : [];
            historyCounts = history ? { tasks: (value.taskHistory?.length || 0) + history.historyCount('tasks'), rules: (value.ruleHistory?.length || 0) + history.historyCount('rules') } : null;
          } else {
            visible = compact ? compactRecord(value, input) : fullRecord(value, input, document.nodes);
            workers = inspectCached(wSig).list.filter(worker => !scoped || Object.hasOwn(visible.tasks, worker.nodeId)).map(worker => compact ? compactWorker(worker) : worker);
            historyCounts = history ? { tasks: (value.taskHistory?.length || 0) + history.historyCount('tasks'), rules: (value.ruleHistory?.length || 0) + history.historyCount('rules') } : null;
            if (canCache) compactRootCache = { revision: value.revision, updatedAt: value.updatedAt, wSig, visible, workers, historyCounts };
          }
          const result = { ...visible, asks: observeAsks(visible.asks, now()) };
          // Contract inspection consumes exact task/job evidence, not the
          // separate tree-wide Work reports. Omit only when explicitly asked;
          // all native identity, task history and revision fences stay intact.
          if (input.includeWorkReports === false) delete result.workReports;
          let recoveryFields = {};
          if (recoveryVersion === 1 && !compact) {
            if (singleNodeFull) {
              const idx = fullReadIndex(value, wSig);
              const nodeExists = idx.nodeById.has(input.nodeId);
              recoveryFields = {
                closing: isClosing(),
                executionBindings: nodeExists ? { [input.nodeId]: require('./fleet-v6-owned-recovery').snapshot(document, input.nodeId) } : {},
                executionMembers: idx.executionMembers,
                nativeLineageReconciliations: value.nativeLineageReconciliations || {},
                executionTransitions: (idx.executionTransitionsByNodeId.get(input.nodeId) || []).slice(),
                administrativeResumes: (idx.administrativeResumesByNodeId.get(input.nodeId) || []).slice(),
                stopHistory: (idx.stopHistoryByNodeId.get(input.nodeId) || []).slice(),
                ownedRecovery: Object.fromEntries(idx.ownedRecoveryByNodeId.get(input.nodeId) || []),
              };
            } else {
              recoveryFields = {
                closing: isClosing(),
                executionBindings: Object.fromEntries(document.nodes.filter(node => !input.nodeId || input.nodeId === node.nodeId).map(node => [node.nodeId, require('./fleet-v6-owned-recovery').snapshot(document, node.nodeId)])),
                executionMembers: Object.fromEntries(document.nodes.map(node=>[node.nodeId,require('./fleet-v6-execution-lineage').member(node)])),
                nativeLineageReconciliations: value.nativeLineageReconciliations || {},
                executionTransitions: (value.executionTransitions || []).filter(event => !input.nodeId || event.after?.binding?.nodeId === input.nodeId),
                administrativeResumes: (value.administrativeResumes || []).filter(event => !input.nodeId || event.after?.binding?.nodeId === input.nodeId),
                stopHistory: (value.stopHistory || []).filter(event => !input.nodeId || event.target.nodeId === input.nodeId),
                ownedRecovery: Object.fromEntries(Object.entries(value.ownedRecovery || {}).filter(([,entry]) => !input.nodeId || entry.before?.binding?.nodeId === input.nodeId)),
              };
            }
          }
          return { ...result, ...recoveryFields, ...(history ? { historyCounts, history: { action: 'history-read', kinds: ['tasks', 'rules', 'items', 'reports', 'metrics', 'skips', 'failures', 'inbox'] } } : {}), workers,
            ...(document.treeKey && document.root?.actor ? { nativeIdentity: { treeKey: document.treeKey, actor: document.root.actor } } : {}),
            pendingAsks: Object.entries(result.asks).filter(([, ask]) => ask.status === 'open').map(([id, ask]) => ({ id, ...ask })) };
        }
        const node = document.nodes.find(node => node.sessionId === sessionId && node.state === 'running');
        if (!node) refuse('FLEET_CONTROL_SESSION_INVALID', 'The worker session is no longer active.');
        const task = value.tasks[node.nodeId];
        if (!compact && task) seenAssignment.set(node.nodeId, value.revision);
        return { revision: value.revision, assignment: compact
          ? task ? { ...compactTask(task), revision: value.revision, completed: ['completed', 'held'].includes(task.status), taskRevision: task.taskRevision || 1 } : null
          : assignment(node.nodeId), asks: Object.fromEntries(Object.entries(observeAsks(compact ? compactRecord(value, { nodeId: node.nodeId }).asks : value.asks, now())).filter(([, ask]) => ask.nodeId === node.nodeId)) };
      }
      if (action === 'lane-read') {
        assertRoot(sessionId);
        if (input.expectedRevision !== undefined && input.expectedRevision !== state().revision)
          refuse('FLEET_CONTROL_STALE_REVISION', 'The control record changed while reading; restart the paged read on the current revision.');
        const laneNodeId = input.id !== undefined ? state().lanes?.[input.id]?.nodeId : null;
        const wCache = inspectCached();
        const job = lanes.read(input, typeof laneNodeId === 'string' && laneNodeId ? (wCache.byId.has(laneNodeId) ? [wCache.byId.get(laneNodeId)] : []) : wCache.list);
        if (input.includeTaskEvidence === true) {
          // Join the exact revision inside this serialized native read. Cold
          // tasks use the existing indexed history lookup, never the worker's
          // newest result or a scan of unrelated retained task bodies.
          const value = state(), nodeId = job.nodeId;
          job.items = job.items.map(item => {
            const current = value.tasks[nodeId];
            const task = current?.taskRevision === item.taskRevision ? current
              : (value.taskHistory || []).findLast(row => row.nodeId === nodeId && row.taskRevision === item.taskRevision)
                || (Number.isSafeInteger(item.taskRevision) ? history?.archivedTask(nodeId, item.taskRevision)?.row : null);
            const bound = task && task.lane === job.id && task.laneItem === item.n && task.taskRevision === item.taskRevision;
            return { ...item, taskEvidence: bound ? { taskRevision: task.taskRevision, status: task.status,
              requirements: task.requirements || null, submission: task.submission || null,
              assessment: task.assessment || null, verification: task.verification || null,
              workStatus: task.workStatus || null } : null };
          });
        }
        return job;
      }
      if (action === 'work-status') {
        // Explicit reports use the existing durable control record. They never
        // interpret provider prose or dispatch work. Completed task verification
        // remains solely on the existing complete path.
        if (!['unfinished', 'active', 'completed'].includes(input.workStatus))
          refuse('FLEET_WORK_STATUS_INVALID', 'workStatus must be unfinished, active, or completed.');
        text(input.reason, 'Work status reason', 2000);
        if (input.workStatus === 'unfinished') text(input.remaining, 'Remaining work', 16000);
        if (input.workStatus === 'completed') text(input.evidence, 'Completion evidence', 16000);
        const root = sessionId === rootSessionId;
        const node = root ? (input.nodeId ? document.nodes.find(n => n.nodeId === input.nodeId) : null)
          : document.nodes.find(n => n.sessionId === sessionId && n.state === 'running');
        if (root) checkWriteRevision(input, action);
        if (!root || input.nodeId) {
          const task = node && state().tasks[node.nodeId];
          if (!task) refuse('FLEET_CONTROL_SESSION_INVALID', 'Work status belongs to a retained assigned worker.');
          checkTaskRevision(input, task, true);
          if (input.id !== undefined) refuse('FLEET_WORK_SCOPE_INVALID', 'Worker work status belongs to its current task; omit id.');
          if (task.status !== 'assigned') refuse('FLEET_TASK_REPORTED', 'Only an open assignment can report work status.');
          if (input.workStatus === 'completed') refuse('FLEET_WORK_COMPLETE_REQUIRED', 'Use complete and the existing task checks to finish assigned work.');
          if (!root && task.amendedRevision && Math.max(node.assignmentRevision || 0, seenAssignment.get(node.nodeId) || 0) < task.amendedRevision)
            refuse('FLEET_TASK_AMENDED', 'Read the full corrected assignment before reporting work status.');
          const next = commit(value => {
            const task = value.tasks[node.nodeId];
            const report = { status: input.workStatus, reason: input.reason, remaining: input.remaining || '',
              at: now(), taskRevision: task.taskRevision || 1, source: root ? 'lead' : 'worker' };
            task.workStatusHistory ||= []; task.workStatusHistory.push(report);
            task.workStatus = report;
            retainTaskWork(value, node.nodeId, report);
            const item = value.lanes?.[task.lane]?.items.find(item => item.n === task.laneItem);
            if (item) { item.workStatus = report; item.workStatusHistory ||= []; item.workStatusHistory.push(report); }
          });
          const reported = next.tasks[node.nodeId];
          announce([reported.lane ? { laneId: reported.lane, nodeId: node.nodeId, n: reported.laneItem, status: input.workStatus, reason: input.reason } : autoNotice(node.nodeId, input.workStatus, input.reason)]);
          if (input.workStatus === 'active') nudge(node.nodeId);
          return { revision: next.revision, task: next.tasks[node.nodeId] };
        }
        // Leads can report an owner question even without a worker contract.
        identifier(input.id);
        const retained = state().workReports?.[input.id];
        const attached = retained?.taskRef && state().tasks[retained.taskRef.nodeId];
        if (attached && attached.taskRevision === retained.taskRef.taskRevision && ['assigned', 'verifying'].includes(attached.status))
          refuse('FLEET_WORK_SCOPE_INVALID', 'This report belongs to a current worker task. Use nodeId and expectedTaskRevision for work-status, or complete and its existing checks.');
        const next = commit(value => {
          value.workReports ||= {};
          const previous = value.workReports[input.id];
          const report = { id: input.id, status: input.workStatus, reason: input.reason,
            remaining: input.remaining || '', evidence: input.evidence || '', at: now(),
            source: 'lead', actor: document.root?.actor || null };
          value.workReports[input.id] = { ...previous, ...report, history: [...(previous?.history || []), report] };
        });
        return { revision: next.revision, workStatus: next.workReports[input.id] };
      }
      if (action === 'progress' || action === 'complete' || action === 'hold') {
        const node = sessionId === rootSessionId
          ? document.nodes.find(node => node.nodeId === input.nodeId)
          : document.nodes.find(node => node.sessionId === sessionId && node.state === 'running');
        if (!node || !state().tasks[node.nodeId]) refuse('FLEET_CONTROL_SESSION_INVALID', 'Progress belongs to a retained assigned worker.');
        const currentTask = state().tasks[node.nodeId];
        checkTaskRevision(input, currentTask, input.result !== undefined || sessionId !== rootSessionId && requireTaskRevision);
        text(input.text, { complete: 'Completion', hold: 'Hold reason', progress: 'Progress' }[action]);
        if (input.waitSeconds !== undefined && (!Number.isInteger(input.waitSeconds) || input.waitSeconds < 1 || input.waitSeconds > AUTO_WAIT_MAX_SECONDS))
          refuse('FLEET_CONTROL_INPUT_INVALID', `waitSeconds must be a whole number from 1 to ${AUTO_WAIT_MAX_SECONDS}.`);
        if (sessionId === rootSessionId) checkWriteRevision(input, action);        const result = action === 'progress' ? null : results.result(input.result);
        if (sessionId !== rootSessionId && action !== 'progress' && currentTask.status === 'assigned' && currentTask.amendedRevision
            && Math.max(node.assignmentRevision || 0, seenAssignment.get(node.nodeId) || 0) < currentTask.amendedRevision)
          refuse('FLEET_TASK_AMENDED', 'The lead corrected this assignment after your current turn began. Read it with fleet.control action read (view full), finish the corrected task, then report.');
        if (currentTask.status === 'verifying') {
          if (action === 'complete' && currentTask.submission.text === input.text && isDeepStrictEqual(currentTask.submission.result, result))
            return { revision: state().revision, task: currentTask, replay: true };
          refuse('FLEET_TASK_VERIFYING', 'Fleet is verifying the retained completion; wait for its checks before reporting again.');
        }
        if (['completed', 'held', 'removed'].includes(currentTask.status)) {
          if (currentTask.submission && (action === 'complete' && currentTask.status === 'completed' || action === 'hold' && currentTask.status === 'held')
              && currentTask.submission.text === input.text && isDeepStrictEqual(currentTask.submission.result, result))
            return { revision: state().revision, task: currentTask, replay: true };
          refuse('FLEET_TASK_REPORTED', 'This task already has a terminal outcome. Its report is retained; the lead assigns further work explicitly.');
        }
        const verify = action === 'complete' && currentTask.requirements?.checks?.some(check => check.command);
        let event = null;
        const next = commit(value => {
          const task = value.tasks[node.nodeId]; task.progress = input.text; task.progressAt = now(); if (action === 'complete') task.status = 'completed';
          if (task.workStatus && action === 'complete') {
            task.workStatus = { status: verify ? 'verifying' : 'completed', reason: input.text,
              at: task.progressAt, taskRevision: task.taskRevision || 1, source: 'submission' };
            task.workStatusHistory ||= []; task.workStatusHistory.push(task.workStatus);
            retainTaskWork(value, node.nodeId, task.workStatus);
          }
          // Only the latest progress owns the wait. A later report without
          // waitSeconds withdraws it and uses ordinary short-turn pacing.
          if (input.waitSeconds !== undefined) task.waitUntil = new Date(Date.parse(task.progressAt) + Math.max(input.waitSeconds * 1000, autoWaitFloorMs)).toISOString();
          else delete task.waitUntil;
          if (action !== 'progress') {
            // Verification rework keeps the task revision, but a fresh report
            // is a new submission. Acceptance of the earlier report must not
            // authorize this one. Terminal/replaying reports returned above.
            if (task.assessment) {
              task.assessments ||= []; task.assessments.push(task.assessment);
              delete task.assessment;
              const item = task.lane && value.lanes?.[task.lane]?.items.find(item => item.n === task.laneItem && item.taskRevision === task.taskRevision);
              if (item) { delete item.assessment; item.assessments = task.assessments; }
            }
            task.submission = { text: input.text, result, source: sessionId === rootSessionId ? 'lead' : 'worker', at: task.progressAt, taskRevision: task.taskRevision || 1 };
          }
          if (verify) {
            task.status = 'verifying';
            task.verification = { id: require('node:crypto').randomUUID(), status: 'verifying', attempt: (task.verification?.attempt || 0) + 1,
              failures: task.verification?.failures || 0, startedAt: now(), checks: [] };
            event = autoNotice(node.nodeId, 'verifying', 'Fleet is running the lead check commands.');
          } else event = lanes.report(value, node.nodeId, action, input.text, task.progressAt);
          // Outside a lane, hold is the worker's terminal "cannot finish" result.
          if (action === 'hold' && !event) {
            task.status = 'held';
            event = autoNotice(node.nodeId, 'held', input.text);
          }
        });
        announce(event ? [event] : [], { verification: !!verify });
        if (verify) nudge(node.nodeId);
        return { revision: next.revision, task: next.tasks[node.nodeId], ...(event?.laneId ? { lane: { id: event.laneId, n: event.n, status: event.status } } : {}) };
      }
      if (action === 'ask') {
        const node = document.nodes.find(node => node.sessionId === sessionId && node.state === 'running');
        if (!node) refuse('FLEET_CONTROL_WORKER_REQUIRED', 'Only an active worker may file an ask.');
        checkTaskRevision(input, state().tasks[node.nodeId], requireTaskRevision);
        identifier(input.id); text(input.question, 'Question');
        const existing = Object.hasOwn(state().asks, input.id) ? state().asks[input.id] : null;
        if (existing) {
          if (existing.nodeId !== node.nodeId || existing.question !== input.question || (existing.taskRevision || 1) !== (state().tasks[node.nodeId]?.taskRevision || 1)) refuse('FLEET_ASK_REPLAY_CONFLICT', 'This ask id already names another question.');
          return { revision: state().revision, id: input.id, ...clone(existing), replay: true };
        }
        const next = commit(value => { value.asks[input.id] = { nodeId: node.nodeId, taskRevision: value.tasks[node.nodeId]?.taskRevision || 1, question: input.question, status: 'open', filedAt: now() }; });
        let notification = 'recorded';
        try { await onAsk({ id: input.id, nodeId: node.nodeId }); } catch { notification = 'pending-discovery'; }
        return { revision: next.revision, id: input.id, ...next.asks[input.id], notification };
      }
      assertRoot(sessionId);
      checkWriteRevision(input, action);
      if(action==='reconcile-lineage'){
        if(recoveryVersion!==1)refuse('FLEET_V6_LINEAGE_RECONCILIATION_REFUSED','Native lineage reconciliation requires V6.');
        const lib=require('./fleet-v6-lineage-reconciliation'),recovery=require('./fleet-v6-owned-recovery');
        const request=input.expectedLineage,{actor,current,capabilityDecision,members}=lib.assertNative(document,request,context);
        const prior=state().nativeLineageReconciliations?.[request.id];
        if(prior)return {revision:state().revision,reconciliation:clone(prior)};
        const priorStop=recovery.currentStop(state(),current);
        commit(value=>{value.nativeLineageReconciliations ||= {};value.nativeLineageReconciliations[request.id]={...clone(request),principal:actor,status:'pending',at:now(),priorStop,capabilityDecision,membersBefore:members};});
        try {
          // Native subtree cleanup fences new admissions, closes actual owned
          // adapters/processes and verifies its fresh exact logical inventory.
          const result=await stopSubtree({nodeId:current.binding.nodeId,parentSessionId:rootSessionId});
          const after=recovery.snapshot(document,current.binding.nodeId);
          const ids=(result?.receipts||[]).map(row=>row.nodeId).sort();
          if(result?.ok!==true||result.omittedReceipts!==0||result.failed!==0
              ||!isDeepStrictEqual(ids,[...current.binding.memberNodeIds].sort())
              ||!result.receipts.every(row=>row.quiescent===true)
              ||!recovery.nonRootMembersQuiescent(document,current.binding)
              ||!require('./fleet-v6-execution-lineage').anchor(current,after))
            refuse('FLEET_V6_RECOVERY_QUIESCENCE_UNKNOWN','Native reconciliation did not confirm the exact quiet execution.');
          commit(value=>{
            value.nativeLineageReconciliations[request.id]={...value.nativeLineageReconciliations[request.id],status:'confirmed',after,memberCleanup:clone(result),controlRevision:state().revision+1};
            value.stopHistory=[...(value.stopHistory||[]),...recovery.stopEvents(document,[current.binding.nodeId],actor,'lineage-reconcile',request.reason,state().revision+1,'confirmed')];
          });
        }catch(cause){
          commit(value=>{value.nativeLineageReconciliations[request.id]={...value.nativeLineageReconciliations[request.id],status:'unknown',code:cause.code||'FLEET_V6_RECOVERY_UNKNOWN'};});throw cause;
        }
        return {revision:state().revision,reconciliation:clone(state().nativeLineageReconciliations[request.id])};
      }


      if (action === 'reconcile-resume') {
        const recovery = require('./fleet-v6-owned-recovery'), request = input.expectedFailedRecovery;
        const actor = recovery.principal(context, {strict:true});
        if (recoveryVersion !== 1 || !request || !actor || actor.principalId !== request.ownerPrincipalId)
          refuse('FLEET_V6_RECOVERY_FOREIGN_OWNER','Failed continuation reconciliation requires its bound native owner.');
        if (isClosing()) refuse('FLEET_V6_RECOVERY_HOST_CLOSING','The native host is closing.');
        if (request.before?.binding?.nodeId !== input.nodeId)
          refuse('FLEET_V6_RECOVERY_IDENTITY_MISMATCH','The failed continuation names a different worker.');
        checkTaskRevision(input,state().tasks[input.nodeId],true);
        recovery.assertFailedContinuation(document,request);
        const result = await command({action:'pause-node',nodeId:input.nodeId,parentSessionId:rootSessionId,
          expectedSessionId:request.before.binding.launchId, expectedFailedRecovery:request,
          recoveryContext:context,stopAttributionManaged:true});
        const after = recovery.snapshot(document,input.nodeId);
        if(result?.paused!==true || result.quiescent!==true || !recovery.sameAnchor(request.before,after)
            || after.binding.taskRevision!==request.before.binding.taskRevision
            || after.state!=='paused' || after.turn!=='none')
          refuse('FLEET_V6_RECOVERY_QUIESCENCE_UNKNOWN','Failed continuation cleanup was not positively confirmed.');
        const next=commit(value=>{
          const prior=value.ownedRecovery[request.id];
          prior.failureReconciliation={status:'quiesced',priorOutcome:'unknown',quiescence:'confirmed',
            ownerPrincipalId:actor.principalId,before:clone(request.before),after,at:now()};
          value.stopHistory=[...(value.stopHistory||[]),...recovery.stopEvents(document,[input.nodeId],actor,
            'failed-continuation-reconcile','Retained failed continuation quiesced without replay.',value.revision+1,'confirmed')];
        });
        return {revision:next.revision,recovery:clone(next.ownedRecovery[request.id])};
      }
      if (action === 'account-select') {
        if (input.nodeId) refuse('FLEET_ACCOUNT_SCOPE_INVALID', 'Account selection sets this hub default for future launches; omit nodeId.');
        if (!['claude', 'codex', 'grok', 'gemini', 'agy', 'antigravity'].includes(input.provider)) refuse('FLEET_ACCOUNT_PROVIDER_UNSUPPORTED', 'Select a Claude/Codex account or a configured provider API-key route.');
        let selected = null;
        if (input.active !== false) {
          if (!accounts) refuse('FLEET_ACCOUNT_SERVICE_UNAVAILABLE', 'Configure the existing account-home service on this Fleet host before selecting an account.');
          if (input.provider === 'codex' && input.account !== 'api-key' && (typeof input.model !== 'string' || !input.model.trim())) refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Choose an explicit model from this account’s current authenticated catalog.');
          const route = { provider: input.provider, account: input.account, ...(input.provider === 'codex' && input.model !== undefined ? { admission: 'ordinary-work', model: input.model } : {}) };
          const validated = await accounts.validate(route);
          if (input.provider === 'codex' && validated?.authentication !== 'api-key' && (typeof input.model !== 'string' || !input.model.trim())) refuse('FLEET_ACCOUNT_MODEL_MISMATCH', 'Choose an explicit model from this account’s current authenticated catalog.');
          selected = { ...(validated || route), verifiedAt: now(), ...stamp(by, { selectedBy: by }) };
        }
        const current = state().accountDefaults?.[input.provider];
        if ((!selected && !current) || (selected && current && ['provider', 'account', 'admission', 'model', 'authentication'].every(key => selected[key] === current[key]))) return { revision: state().revision, action, replay: true, scope: 'future-provider-launches', defaults: clone(state().accountDefaults || {}) };
        const next = commit(value => {
          value.accountDefaults ||= {};
          if (selected) value.accountDefaults[input.provider] = selected;
          else delete value.accountDefaults[input.provider];
        });
        return { revision: next.revision, scope: 'future-provider-launches', defaults: clone(next.accountDefaults) };
      }      if (action === 'assess') {
        identifier(input.nodeId);
        if (!Number.isSafeInteger(input.expectedTaskRevision) || input.expectedTaskRevision < 1) refuse('FLEET_TASK_STALE_REVISION', 'Name the exact expectedTaskRevision being assessed.');
        let archivedTask = null;
        const target = value => {
          const live = value.tasks[input.nodeId];
          if ((live?.taskRevision || 1) === input.expectedTaskRevision && (live?.submission || ['completed', 'held'].includes(live?.status))) return live;
          return (value.taskHistory || []).findLast(task => task.nodeId === input.nodeId && (task.taskRevision || 1) === input.expectedTaskRevision && (task.submission || ['completed', 'held'].includes(task.status))) || archivedTask?.row;
        };
        if (!target(state())) archivedTask = history?.archivedTask(input.nodeId, input.expectedTaskRevision);
        if (!target(state())) refuse('FLEET_RESULT_UNKNOWN', 'No terminal result exists for that worker and task revision.');
        const assessment = results.assessment(input.assessment);
        const previous = target(state()).assessment;
        if (previous && (previous.by || null) === (by || null) && isDeepStrictEqual({ decision: previous.decision, note: previous.note, evidence: previous.evidence }, assessment))
          return { revision: state().revision, nodeId: input.nodeId, taskRevision: input.expectedTaskRevision, outcome: results.outcome(target(state())), replay: true };
        const historyUpdates = [];
        let assessed;
        const apply = task => {
          if (task.assessment) { task.assessments ||= []; task.assessments.push(task.assessment); }
          task.assessment = { ...assessment, source: 'lead', at: now(), taskRevision: input.expectedTaskRevision, ...stamp(by, { by }) };
        };
        const next = commit(value => {
          const task = archivedTask ? require('./fleet-state-draft').produce(archivedTask.row, apply) : target(value);
          if (!archivedTask) apply(task);
          else historyUpdates.push({ ...archivedTask, row: task });
          assessed = task;
          if (task.lane && value.lanes?.[task.lane]) {
            const lane = value.lanes[task.lane];
            lane.assessmentRevision = (lane.assessmentRevision || 0) + 1;
            const item = lane.items.find(item => item.n === task.laneItem && item.taskRevision === input.expectedTaskRevision);
            if (item) { item.assessment = task.assessment; if (task.assessments) item.assessments = task.assessments; }
            else {
              const cold = history?.archivedItem(task.lane, task.laneItem);
              if (cold) {
                const changed = require('./fleet-state-draft').produce(cold.row, draft => { draft.assessment = clone(task.assessment); if (task.assessments) draft.assessments = clone(task.assessments); });
                historyUpdates.push({ ...cold, row: changed });
                const before = require('./fleet-history-retention').outcomeCounts([cold.row]);
                const after = require('./fleet-history-retention').outcomeCounts([changed]);
                for (const key of Object.keys(after)) lane.archivedItems.outcomes[key] += after[key] - before[key];
              }
            }
          }
          // Cold-only edits still invalidate this node's target revision.
          if (archivedTask) value.archivedAssessment = { nodeId: input.nodeId, taskRevision: input.expectedTaskRevision, at: now() };
        }, undefined, historyUpdates);
        return { revision: next.revision, nodeId: input.nodeId, taskRevision: input.expectedTaskRevision, outcome: results.outcome(assessed) };
      }
      if (['lane', 'lane-add', 'lane-rule', 'lane-resume', 'lane-close', 'lane-schedule'].includes(action)) {
        identifier(input.id);
        if (action === 'lane-close' && input.expectedExecution !== undefined) {
          if (input.id !== input.expectedExecution.jobId) refuse('FLEET_V5_CANCEL_OWNERSHIP_UNKNOWN', 'Cleanup names a different native job.');
          checkExecutionIdentity(input, input.expectedExecution.nodeId);
        }
        // Appending after a terminal task may encounter an older maintenance
        // pause without a receipt. Obtain real native quiescence before activation;
        // labels alone never certify that a previous process stopped.
        if (recoveryVersion === 1 && action === 'lane-add') {
          const nodeId=state().lanes[input.id]?.nodeId, task=state().tasks[nodeId];
          const recovery=require('./fleet-v6-owned-recovery'), snap=recovery.snapshot(document,nodeId);
          if (snap && ['held','completed'].includes(task?.status) && ['paused','stopped'].includes(snap.state)
              && snap.turn==='none' && recovery.currentStop(state(),snap)?.quiescence!=='confirmed') {
            const events=recovery.stopEvents(document,[nodeId],recovery.rootPrincipal(document,rootSessionId),
              'amendment-quiesce','Quiesce the retained terminal task before native follow-up work.',state().revision+1,'unknown');
            let quiet=false;
            try { const receipt=await command({action:'pause-node',nodeId,parentSessionId:rootSessionId,expectedSessionId:snap.binding.launchId,stopAttributionManaged:true}); quiet=receipt?.quiescent===true; }
            finally { commit(value=>{value.stopHistory=[...(value.stopHistory||[]),...events.map(e=>({...e,quiescence:quiet?'confirmed':'unknown'}))];}); }
            if(!quiet) refuse('FLEET_V6_RECOVERY_QUIESCENCE_UNKNOWN','Native amendment cleanup was not confirmed.');
          }
        }
        let effortChange=null, previousPolicies=null;
        if(input.effortUpdate!==undefined){
          if(recoveryVersion!==1 || action!=='lane-add') refuse('FLEET_V6_EFFORT_UPDATE_REFUSED','Effort updates require a native follow-up task.');
          effortChange=require('./fleet-prospective-effort').prepare(document,input.id,input.effortUpdate,context);
          previousPolicies=effortChange.members.map(node=>[node,node.workforceMembership]);
          for(const node of effortChange.members) node.workforceMembership=clone(effortChange.next);
        }
        let result;
        try {
        result = { lane: lanes.create, 'lane-add': lanes.add, 'lane-schedule': lanes.schedule, 'lane-rule': lanes.rule, 'lane-resume': lanes.resume, 'lane-close': lanes.close }[action](input, by);
        } catch(cause) {
          if(previousPolicies) for(const [node,policy] of previousPolicies) { if(policy===undefined) delete node.workforceMembership; else node.workforceMembership=policy; }
          throw cause;
        }
        const closeReceipt = action === 'lane-close' ? { receipt: { action: 'job-close', jobId: input.id,
          nodeId: (result.lane || state().lanes[input.id]).nodeId, state: 'closed', revision: state().revision, historyRetained: true } } : {};
        if (result.replay) return { revision: state().revision, replay: true, lane: result.lane, ...closeReceipt };
        announce(result.events); nudge(result.wake);
        return { revision: result.next.revision, lane: lanes.read({ ...input, id: input.id }, inspect()), ...closeReceipt };
      }
      if (action === 'permission-profiles') {
        if (document.nodes.some(node => ['running', 'starting'].includes(node.state))) refuse('FLEET_SETTINGS_PAUSE_REQUIRED', 'Pause workers before changing their action permission profiles.');
        const profiles = require('./action-permission-profiles').normalize(input.profiles);
        return commit(value => { value.permissionProfiles = profiles; });
      }
      if (action === 'resources') {
        const policy = require('./fleet-v2-resources').validatePolicy(input.policy);
        return commit(value => { value.resources = policy; });
      }
      if (action === 'resource-advice') {
        if (!resources) refuse('FLEET_RESOURCE_GATE_UNAVAILABLE', 'This host has no native resource gate.');
        const result = resources.advise({ id: input.id, provider: input.provider, decision: input.decision, launches: input.launches, expiresAtMs: input.expiresAtMs, reason: input.reason });
        const next = commit(value => { value.resourceAdvice = { id: input.id, provider: input.provider, decision: input.decision, at: now() }; });
        return { revision: next.revision, result };
      }
      if (action === 'stop-subtree') {
        identifier(input.nodeId);
        checkExecutionIdentity(input, input.nodeId);
        if (typeof stopSubtree !== 'function') refuse('FLEET_SUBTREE_STOP_UNAVAILABLE', 'This host has no subtree stop implementation.');
        const recovery = require('./fleet-v6-owned-recovery');
        const ids = new Set([input.nodeId]); let beforeSize;
        do { beforeSize=ids.size; for(const node of document.nodes) if(ids.has(node.parentNodeId)) ids.add(node.nodeId); } while(ids.size!==beforeSize);
        const provenance = recoveryVersion === 1 ? recovery.stopEvents(document,[...ids],recovery.principal(context)||recovery.rootPrincipal(document,rootSessionId),action,input.reason,state().revision+1,'unknown') : [];
        let result;
        try { result = await stopSubtree({ nodeId: input.nodeId, parentSessionId: rootSessionId }); }
        catch(cause){ if(provenance.length) commit(value=>{value.stopHistory=[...(value.stopHistory||[]),...provenance.map(event=>({...event,controlRevision:state().revision+1}))];});throw cause; }
        const next = commit(value => { if(provenance.length) value.stopHistory = [...(value.stopHistory || []), ...provenance.map(event => ({...event, controlRevision:state().revision+1, quiescence:result.ok===true && result.failed===0 && result.total===result.quiescent && result.omittedReceipts===0 ? 'confirmed':'unknown'}))]; value.lifecycle = { nodeId: input.nodeId, action, at: now(), ok: result.ok, ...stamp(by, { by }) }; });
        return { revision: next.revision, result };
      }
      if (['pause', 'stop', 'resume', 'remove'].includes(action)) {
        identifier(input.nodeId);
        const recovery = require('./fleet-v6-owned-recovery');
        const stopProvenance = recoveryVersion === 1 && ['stop','pause'].includes(action)
          ? recovery.stopEvents(document,[input.nodeId],recovery.principal(context)||recovery.rootPrincipal(document,rootSessionId),action,input.reason,state().revision+1,'unknown') : [];
        let recoveryRequest = input.expectedRecovery;
        if (recoveryRequest) {
          const actor=recovery.principal(context);
          if(!actor || actor.principalId!==recoveryRequest.ownerPrincipalId) refuse('FLEET_V6_RECOVERY_FOREIGN_OWNER','The native resume request is not bound to its creating transport.');
          const existing=state().ownedRecovery?.[recoveryRequest.id];
          if(existing) {
            if(existing.principal?.principalId!==actor.principalId || existing.before?.binding?.nodeId!==input.nodeId)
              refuse('FLEET_V6_RECOVERY_IDENTITY_MISMATCH','The retained recovery handle belongs to another target or principal.');
            return {revision:state().revision, recovery:existing, replay:true};
          }
          if(isClosing()) refuse('FLEET_V6_RECOVERY_HOST_CLOSING','The native host is closing.');
          recovery.assertNativeRequest(document,recoveryRequest);
          checkTaskRevision(input,state().tasks[input.nodeId],true);
          commit(value=>{value.ownedRecovery ||= {};value.ownedRecovery[recoveryRequest.id]={id:recoveryRequest.id,status:'pending',before:clone(recoveryRequest.before),...(recoveryRequest.startupFailure===true?{startupFailure:true}:{}),principal:actor,at:now()};});
          const lane=state().lanes?.[recoveryRequest.before.binding.jobId];
          if(lane?.state==='paused') lanes.resume({id:recoveryRequest.before.binding.jobId},by);
          recoveryRequest={...recoveryRequest,before:recovery.snapshot(document,input.nodeId)};
        }
        if (action === 'resume' && input.text !== undefined) replaceTask(input.nodeId, input.text, true, by, input.requirements);
        // Lifecycle is awaited: a pause receipt means the owned session is quiet.
        if (action === 'resume') {
          const pausedHoldLane = !recoveryRequest && lanes.laneAt(state(), input.nodeId);
          if (pausedHoldLane && pausedHoldLane[1].state === 'paused' && pausedHoldLane[1].attention?.kind === 'no-progress-hold') lanes.resume({ id: pausedHoldLane[0] }, by);
          announce(lanes.prepare(input.nodeId));
        }
        if (action === 'resume' && ['completed', 'held'].includes(state().tasks[input.nodeId]?.status))
          refuse('FLEET_TASK_COMPLETED', 'Read job-read for the current lane. For a finished open lane, explicitly pause the worker, job-close the lane id, task with keepConversation true, then resume. For a plain assignment, use task with keepConversation true before resume. Preserve unchecked work and history.');
        // This receipt records current root-authorized lifecycle, not a claim
        // that the original contract owner requested or observed the recovery.
        const administrativeBefore = recoveryVersion === 1 && action === 'resume' && !recoveryRequest
          ? recovery.snapshot(document,input.nodeId) : null;
        let result;
        try {
          if (recoveryRequest?.continuation) {
            // Ownership, exact revision/report and idle state were rechecked
            // inside this queue. Keep the session, task and conversation.
            commit(value => {
              const task = value.tasks[input.nodeId];
              const report = {status:'active',reason:'Continue the retained unfinished work within its existing contract.',
                remaining:task.workStatus.remaining,at:now(),taskRevision:task.taskRevision,source:'lead'};
              task.workStatusHistory ||= []; task.workStatusHistory.push(report); task.workStatus=report;
              retainTaskWork(value,input.nodeId,report);
              const item=value.lanes[task.lane].items.find(item=>item.n===task.laneItem);
              item.workStatus=report;item.workStatusHistory ||= [];item.workStatusHistory.push(report);
            });
            const sent = await wake(input.nodeId);
            result = {ok:sent===true,resumed:sent===true,continued:sent===true,nodeId:input.nodeId};
          } else result = await command({ action: `${action}-node`, nodeId: input.nodeId, parentSessionId: rootSessionId, stopAttributionManaged:true, ...(recoveryRequest ? {expectedRecovery:recoveryRequest,recoveryContext:context,expectedSessionId:recoveryRequest.before.binding.launchId}: {}) });
        }
        catch (cause) {
          if(recoveryRequest) commit(value=>{value.ownedRecovery[recoveryRequest.id]={...value.ownedRecovery[recoveryRequest.id],status:'unknown',code:cause.code||'FLEET_RESUME_FAILED',finishedAt:now()};});
          if(stopProvenance.length) commit(value=>{value.stopHistory=[...(value.stopHistory||[]),...stopProvenance.map(event=>({...event,controlRevision:state().revision+1}))];});
          throw action === 'resume' ? resumeError(cause, input.nodeId) : cause;
        }
        if (result?.ok === false || result?.[{ pause: 'paused', stop: 'stopped', resume: 'resumed', remove: 'removed' }[action]] === false) {
          if(stopProvenance.length) commit(value=>{value.stopHistory=[...(value.stopHistory||[]),...stopProvenance.map(event=>({...event,controlRevision:state().revision+1}))];});
          if(recoveryRequest) commit(value=>{value.ownedRecovery[recoveryRequest.id]={...value.ownedRecovery[recoveryRequest.id],status:'unknown',code:result.code||'FLEET_LIFECYCLE_FAILED',finishedAt:now()};});
          refuse(result.code || 'FLEET_LIFECYCLE_FAILED', result.reason || `The host did not confirm ${action}; inspect the worker before retrying.`);
        }
        const next = commit(value => {
          if(stopProvenance.length) value.stopHistory=[...(value.stopHistory||[]),...stopProvenance.map(event=>({...event,controlRevision:state().revision+1,quiescence:result?.quiescent===true?'confirmed':'unknown'}))];
          if(recoveryRequest){const after=recovery.snapshot(document,input.nodeId);const ok=recoveryRequest.startupFailure===true?recovery.startupConfirmed(recoveryRequest.before,after):recovery.confirmed(recoveryRequest.before,after);value.ownedRecovery[recoveryRequest.id]={...value.ownedRecovery[recoveryRequest.id],status:result?.resumed===true&&ok?'confirmed':'unknown',after,finishedAt:now()};}
          if(administrativeBefore){
            const after=recovery.snapshot(document,input.nodeId);
            value.administrativeResumes=[...(value.administrativeResumes||[]),{
              schema:'ai.toolsenabled/fleet-administrative-resume/v1',
              principal:recovery.rootPrincipal(document,rootSessionId),
              before:administrativeBefore,after,at:now(),controlRevision:state().revision+1,
              status:result?.resumed===true && recovery.administrativeConfirmed(administrativeBefore,after)?'confirmed':'unknown'
            }];
          }
          value.lifecycle = { nodeId: input.nodeId, action, at: now(), ...stamp(by, { by }) };
          if (action === 'remove' && value.tasks[input.nodeId]) value.tasks[input.nodeId].status = 'removed';
          const lane = action === 'remove' && lanes.laneAt(value, input.nodeId);
          if (lane) { lane[1].state = 'removed'; lane[1].reason = 'the lane worker was removed'; }
        });
        return { revision: next.revision, result, ...(recoveryRequest ? {recovery:clone(next.ownedRecovery[recoveryRequest.id])}:{}) };
      }
      if (action === 'task') {
        identifier(input.nodeId);
        return replaceTask(input.nodeId, input.text, input.newTask === true, by, input.requirements, { autoContinue: input.autoContinue, keepConversation: input.keepConversation });
      }
      if (action === 'rule') {
        identifier(input.id); text(input.text, 'Rule');
        return commit(value => { if (Object.hasOwn(value.rules, input.id)) { value.ruleHistory ||= []; value.ruleHistory.push({ id: input.id, ...value.rules[input.id], retiredAt: now() }); } value.rules[input.id] = { text: input.text, active: input.active !== false, editedAt: now(), ...stamp(by, { editedBy: by }) }; });
      }
      const pauseManagedForAsk = async (nodeId, stopAction, reason, extraCommand = {}) => {
        const recovery = recoveryVersion === 1 ? require('./fleet-v6-owned-recovery') : null;
        const actor = recovery ? (recovery.principal(context) || recovery.rootPrincipal(document, rootSessionId)) : null;
        const stopProvenance = recovery ? recovery.stopEvents(document, [nodeId], actor, stopAction, reason, state().revision + 1, 'unknown') : [];
        let pauseResult;
        try {
          pauseResult = await command({ action: 'pause-node', nodeId, parentSessionId: rootSessionId, stopAttributionManaged: true, ...extraCommand });
        } catch (cause) {
          if (stopProvenance.length) commit(value => { value.stopHistory = [...(value.stopHistory || []), ...stopProvenance.map(event => ({ ...event, controlRevision: value.revision + 1 }))]; });
          throw cause;
        }
        if (pauseResult?.ok === false || pauseResult?.paused === false) {
          if (stopProvenance.length) commit(value => { value.stopHistory = [...(value.stopHistory || []), ...stopProvenance.map(event => ({ ...event, controlRevision: value.revision + 1 }))]; });
          refuse(pauseResult.code || 'FLEET_LIFECYCLE_FAILED', pauseResult.reason || 'The host did not confirm pause; inspect the worker before retrying.');
        }
        return stopProvenance.map(event => ({ ...event, quiescence: pauseResult?.quiescent === true ? 'confirmed' : 'unknown' }));
      };
      if (action === 'archive-ask') {
        identifier(input.id);
        const ask = Object.hasOwn(state().asks, input.id) ? state().asks[input.id] : null;
        if (!ask) refuse('FLEET_ASK_UNKNOWN', 'There is no retained ask with that id.');
        const node = document.nodes.find(node => node.nodeId === ask.nodeId);
        const currentTask = state().tasks[ask.nodeId];
        const stopEvents = (ask.taskRevision || 1) === (currentTask?.taskRevision || 1) && node && ['running', 'starting'].includes(node.state)
          ? await pauseManagedForAsk(node.nodeId, 'archive-ask', `Archive Ask ${input.id}`)
          : [];
        return commit(value => {
          if (stopEvents.length) value.stopHistory = [...(value.stopHistory || []), ...stopEvents.map(event => ({ ...event, controlRevision: value.revision + 1 }))];
          value.asks[input.id].status = 'archived'; value.asks[input.id].archivedAt = now(); Object.assign(value.asks[input.id], stamp(by, { archivedBy: by }));
        });
      }
      if (action === 'answer') {
        identifier(input.id); text(input.answer, 'Answer');
        const ask = Object.hasOwn(state().asks, input.id) ? state().asks[input.id] : null;
        if (!ask) refuse('FLEET_ASK_UNKNOWN', 'There is no retained ask with that id.');
        if (Object.hasOwn(ask, 'answer')) {
          if (ask.answer !== input.answer) refuse('FLEET_ASK_ALREADY_ANSWERED', 'The ask already has a different answer.');
          if (recoveryVersion === 1) {
            const recovery = require('./fleet-v6-owned-recovery'), snap = recovery.snapshot(document, ask.nodeId);
            const currentTask = state().tasks[ask.nodeId];
            if (snap && (ask.taskRevision || 1) === (currentTask?.taskRevision || 1)
                && ['paused', 'stopped'].includes(snap.state) && snap.turn === 'none'
                && recovery.currentStop(state(), snap)?.quiescence !== 'confirmed') {
              const events = await pauseManagedForAsk(ask.nodeId, 'answer-pause', `Confirm quiescence for answered Ask ${input.id}`,
                snap.binding?.launchId ? { expectedSessionId: snap.binding.launchId } : {});
              if (events.length) commit(value => { value.stopHistory = [...(value.stopHistory || []), ...events.map(event => ({ ...event, controlRevision: value.revision + 1 }))]; });
            }
          }
          const resume = input.resume !== false ? await resumeAnswered(input.id, by) : null;
          return { revision: state().revision, id: input.id, replay: true, ...clone(state().asks[input.id]), ...(resume ? { resume } : {}) };
        }
        const currentTask = state().tasks[ask.nodeId];
        if (ask.status === 'superseded' || (ask.taskRevision || 1) !== (currentTask?.taskRevision || 1)) refuse('FLEET_ASK_SUPERSEDED', 'This question belongs to an earlier task; it cannot interrupt the current assignment.');
        // A default answer keeps active/starting turns and their tools alive.
        // Explicit resume:false retains its documented pause semantics. An idle
        // session uses pause/resume to receive the answer; stopped workers resume
        // directly through resumeAnswered below.
        const node = document.nodes.find(node => node.nodeId === ask.nodeId);
        const stopEvents = currentTask?.status !== 'verifying' && node &&
            (input.resume === false && ['running', 'starting'].includes(node.state) ||
             node.state === 'running' && node.turn === 'idle')
          ? await pauseManagedForAsk(node.nodeId, 'answer-pause', `Pause worker for Ask ${input.id}`)
          : [];
        commit(value => {
          if (stopEvents.length) value.stopHistory = [...(value.stopHistory || []), ...stopEvents.map(event => ({ ...event, controlRevision: value.revision + 1 }))];
          Object.assign(value.asks[input.id], { answer: input.answer, status: 'answered', answeredAt: now(),
            answerRevision: value.revision + 1, ...stamp(by, { answeredBy: by }) });
          if (value.tasks[ask.nodeId]?.lane && value.tasks[ask.nodeId].status === 'assigned') delete value.tasks[ask.nodeId].waitUntil;
        });
        const resume = input.resume !== false ? await resumeAnswered(input.id, by) : null;
        return { revision: state().revision, id: input.id, ...clone(state().asks[input.id]), ...(resume ? { resume } : {
          nextAction: { action: 'resume', nodeId: ask.nodeId, expectedRevision: state().revision } }) };
      }
      if (action === 'settings' || action === 'import-settings') {
        if (!settings) refuse('FLEET_SETTINGS_UNAVAILABLE', 'This host has no settings writer.');
        // Only these two settings affect admission of new nodes, never an
        // existing worker's assignment, session or permission boundary. Check
        // the raw map so mixed imports cannot smuggle other settings through.
        const ids = input.changes && typeof input.changes === 'object' && !Array.isArray(input.changes) ? Object.keys(input.changes) : [];
        const liveResize = ids.length > 0 && ids.every(id => id === 'fleet.tree_width' || id === 'fleet.tree_depth');
        if (!liveResize && document.nodes.some(node => ['running', 'starting'].includes(node.state)))
          refuse('FLEET_SETTINGS_PAUSE_REQUIRED', 'Pause workers before changing shared orchestration settings.');
        const result = settings(input.changes, { import: action === 'import-settings' });
        const next = commit(value => { value.settingsChangedAt = now(); Object.assign(value, stamp(by, { settingsChangedBy: by })); if (result.resources) value.resources = result.resources; if (result.permissionProfiles) value.permissionProfiles = result.permissionProfiles; value.policies = { ...(value.policies || {}), ...(result.policies || {}) }; });
        return { revision: next.revision, result: { ...result, ...(liveResize && slotStatus ? { slotLimits: slotStatus() } : {}) } };
      }
      refuse('FLEET_CONTROL_ACTION_INVALID', 'Unknown Fleet control action.');
    }, result => {
      const receipt = require('./fleet-v2-control-surface').mutationReceipt(result, input);
      const waiting = sessionId === rootSessionId ? workWait(input, result) : {};
      return waiting.waitsFor ? { ...receipt, ...waiting } : receipt;
    })
      .catch(error => { throw require('./fleet-recovery').error(error, { tool: 'fleet.control', action: input.action }); });
  }
  // Host turn boundary. phase "ended" scores the turn that just ended;
  // phase "next" (an idle worker the host may send to) returns the next lane
  // turn's text, or null. A refusal pauses the lane and says why.
  function laneTurn({ nodeId, phase, status, ...details }) {
    // This callback is private to the native host, never a worker wire action.
    if(phase==='execution-transition'){
      if(recoveryVersion!==1||!['member-added','host-recovery','native-resume','usage-return-resume'].includes(details.kind)||!details.before)return null;
      const recovery=require('./fleet-v6-owned-recovery'),after=recovery.snapshot(document,nodeId);
      if(!after)return null;
      commit(value=>{value.executionTransitions||=[];value.executionTransitions.push({schema:'ai.toolsenabled/fleet-execution-transition/v1',
        ...clone(details),after,principal:recovery.rootPrincipal(document,rootSessionId),status:'confirmed',at:now(),controlRevision:state().revision+1});});
      return {recorded:true};
    }
    if (phase === 'failed' || phase === 'ended' && !['completed', 'interrupted'].includes(status)) {
      // Provider prose can contain credentials. Redact exact environment
      // secrets and known credential patterns before bounding retained text.
      const redactor = require('./agent-engine/stream-redactor').createEnvironmentRedactor(process.env);
      const reason = redactor.write(String(details.reason || `The provider turn ended with status ${status || 'submission-uncertain'}.`)) + redactor.end();
      details.reason = require('./audit').scrubText(reason, 2000);
      if (details.code) details.code = require('./audit').scrubText(details.code, 160);
    }
    if (['account-waiting', 'account-continued'].includes(phase) && details.failure) {
      // The same redaction as a failed turn: provider prose can carry secrets.
      const redactor = require('./agent-engine/stream-redactor').createEnvironmentRedactor(process.env);
      const reason = redactor.write(String(details.failure.reason || 'The provider account is exhausted.')) + redactor.end();
      details.failure = { ...details.failure, reason: require('./audit').scrubText(reason, 2000) };
    }
    if (phase === 'account-record') return lanes.laneAt(state(), nodeId) ? lanes.accountRecord(nodeId) : null;
    if (phase === 'account-waiting') { if (lanes.laneAt(state(), nodeId)) announce(lanes.accountWaiting(nodeId, details)); return null; }
    if (phase === 'account-continued') { if (lanes.laneAt(state(), nodeId)) announce(lanes.accountContinued(nodeId, details)); return null; }
    if (phase === 'account-linked') { if (lanes.laneAt(state(), nodeId)) announce(lanes.accountLinked(nodeId, details.threadId, details)); return null; }
    if (phase === 'account-resumed') return lanes.accountResumed(nodeId, details);
    if (state().tasks[nodeId]?.status === 'verifying') return null;
    if (phase === 'next') {
      const value = state(), task = value.tasks[nodeId];
      const node = document.nodes.find(entry => entry.nodeId === nodeId);
      const lane = lanes.laneAt(value, nodeId);
      // An answer committed after the context this worker actually received
      // is directed work, even if its old active turn later reported waiting.
      // Preserve that turn and deliver the answer at its known idle boundary.
      // A full native read counts as receiving it too: later deliberate rests
      // must not be overridden by an old answer.
      const seen = Number.isSafeInteger(node?.assignmentRevision)
        ? Math.max(node.assignmentRevision, seenAssignment.get(nodeId) || 0) : null;
      const answer = task?.status === 'assigned' && task.workStatus?.status === 'unfinished'
        && task.workStatus.source === 'worker' && node?.state === 'running' && node.turn === 'idle'
        && (!lane || lane[1].state === 'running') && seen !== null && !openAskFor(value, nodeId, task)
        ? Object.entries(value.asks).find(([, ask]) => ask.nodeId === nodeId && ask.status === 'answered'
          && (ask.taskRevision || 1) === (task.taskRevision || 1) && ask.resumeAttempt?.state === 'already-running'
          && Number.isSafeInteger(ask.answerRevision) && ask.answerRevision > seen && ask.answerRevision <= value.revision) : null;
      if (answer) commit(edit => {
        const current = edit.tasks[nodeId];
        const report = { status: 'active', reason: `Delivering retained answer ${answer[0]} at the idle turn boundary.`,
          at: now(), taskRevision: current.taskRevision || 1, source: 'Fleet' };
        current.workStatus = report; current.workStatusHistory ||= []; current.workStatusHistory.push(report);
        retainTaskWork(edit, nodeId, report);
        delete current.waitUntil;
        if (!lane) current.followupPending = true;
        const item = lane && edit.lanes[lane[0]].items.find(entry => entry.n === current.laneItem);
        if (item) { item.workStatus = report; item.workStatusHistory ||= []; item.workStatusHistory.push(report); }
      });
    }
    if (['next', 'recover', 'recoverable'].includes(phase) && state().tasks[nodeId]?.workStatus?.status === 'unfinished' && state().tasks[nodeId]?.status === 'assigned') return null;
    const lane = lanes.laneAt(state(), nodeId);
    if (lane && ['recover', 'recoverable'].includes(phase)) {
      const task = state().tasks[nodeId], item = lane[1].items.find(entry => entry.status === 'active');
      if (lane[1].state !== 'running' || task?.status !== 'assigned' || task.lane !== lane[0]
          || task.laneItem !== item?.n || task.taskRevision !== item?.taskRevision || openAskFor(state(), nodeId, task)) return null;
      // Any open running lane at a known idle boundary is eligible for restart;
      // the host proves the completed turn boundary before retaining it, and
      // recover below still enforces any scheduled waitUntil deadline.
      if (phase === 'recoverable') return { ready: true };
      const node = document.nodes.find(node => node.nodeId === nodeId);
      return node?.assignmentRecovery?.taskRevision === task.taskRevision
        && (!task.waitUntil || Date.parse(now()) >= Date.parse(task.waitUntil)) ? { ready: true } : null;
    }
    if (phase === 'unsent' && lane) return null;
    if (!lanes.laneAt(state(), nodeId)) {
      try { return assignmentTurn({ nodeId, phase, status, ...details }); } catch (error) {
        return phase === 'next' ? { error: { code: error.code || 'FLEET_ASSIGNMENT_CONTINUATION_ERROR', message: String(error.message || error) } } : null;
      }
    }
    try {
      if (phase === 'ended') { announce(lanes.turnEnded(nodeId, status, details)); return null; }
      if (phase === 'failed') { announce(lanes.failed(nodeId, status || 'submission-uncertain', details)); return null; }
      const { turn, events } = lanes.nextTurn(nodeId, null);
      announce(events);
      if (!turn) return null;
      // The host's lifecycle delivery owns rule refreshes. Repeating a lane
      // task must not smuggle unchanged rules back into every user message.
      const current = render(state(), nodeId, state().tasks[nodeId], { includeRules: false });
      const streakNote = !turn.fresh && turn.textOnlyStreak > 0
        ? ` Your previous turn returned text only without calling any tool or fleet.control (${turn.textOnlyStreak}${turn.maxNoProgressTurns ? ` of ${turn.maxNoProgressTurns}` : ''} consecutive text-only turns${turn.maxNoProgressTurns ? `; Fleet holds the task with no_progress at ${turn.maxNoProgressTurns}` : ''}).` : '';
      const lead = turn.fresh ? `Fleet sent this automatically: your next lane task (lane ${turn.laneId}, task ${turn.n}).`
        : `Lane ${turn.laneId} task ${turn.n} is not finished (automatic turn ${turn.attempt}).${streakNote} Continue it: record progress with fleet.control action progress, finish with complete, or hold with the reason. Your task remains assigned until you explicitly complete or hold it; use an Ask for a blocking dependency.`;
      const context = turn.fresh ? `Fleet assigned this lane task at ${now()}.`
        : `Fleet sent an automatic lane turn at ${now()}${turn.waitUntil ? `; waitUntil ${turn.waitUntil} has passed` : ''}.`;
      return { ...turn, text: `${context}\n\n${lead}\n\n${current}`, taskRevision: state().tasks[nodeId].taskRevision, revision: state().revision, brief: current };
    } catch (error) {
      const found = lanes.laneAt(state(), nodeId);
      if (found && found[1].state === 'running') {
        const reason = `${error.code || 'FLEET_LANE_ERROR'}: ${String(error.message).slice(0, 300)}`;
        try { commit(value => { value.lanes[found[0]].state = 'paused'; value.lanes[found[0]].reason = reason; }); } catch { /* host must quiesce even if this pause cannot be saved */ }
        announce([{ laneId: found[0], nodeId, n: null, status: 'paused', reason }]);
      }
      return { error: { code: error.code || 'FLEET_LANE_ERROR', message: String(error.message || error) } };
    }
  }
  function ensureTask(nodeId, brief, options = {}) {
    identifier(nodeId); text(brief, 'Task');
    const requirements = results.requirements(options.requirements);
    return serial(() => {
      if (options.newTask === true) return replaceTask(nodeId, brief, true, attribution(), requirements);
      if (!state().tasks[nodeId]) commit(value => { value.tasks[nodeId] = { text: brief, taskRevision: 1, status: 'assigned', editedAt: now(), ...(requirements ? { requirements } : {}) }; });
    });
  }
  function scheduleTick() {
    return serial(() => {
      const wakes = lanes.scheduleTick();
      for (const nodeId of wakes) nudge(nodeId);
      return { queued: wakes.length };
    });
  }

  // Private host callbacks, never exposed through fleet.control. The retained
  // verification id fences late results after a lead replaces the assignment.
  function pendingVerification(nodeId) {
    const task = state().tasks[nodeId];
    if (task?.status !== 'verifying') return null;
    // Job task.text has a display header on the contract's opening line. Use
    // the canonical item text so its target resolves exactly as a plain task.
    const item = task.lane && state().lanes?.[task.lane]?.items.find(item => item.n === task.laneItem && item.taskRevision === task.taskRevision);
    return clone({ id: task.verification.id, text: item?.text || task.text,
      workspaceRoot: task.requirements.workspaceRoot || null,
      taskRevision: task.taskRevision || 1, checks: task.requirements.checks.filter(check => check.command) });
  }
  function finishVerification(nodeId, id, checks) {
    return serial(() => {
      const task = state().tasks[nodeId];
      if (task?.status !== 'verifying' || task.verification.id !== id) return false;
      const expected = task.requirements.checks.filter(check => check.command);
      if (checks.length !== expected.length || checks.some((check, n) => check.id !== expected[n].id))
        refuse('FLEET_VERIFICATION_RESULTS_INVALID', 'Host results must cover every lead command in order.');
      const passed = checks.every(check => check.status === 'passed');
      const failures = task.verification.failures + (passed ? 0 : 1);
      const held = !passed && (failures >= 3 || task.autoContinue === false || !assignmentContinuation);
      const reason = passed ? 'All lead check commands passed; verified by Fleet.'
        : `${held ? 'Held for the lead' : 'Rework required'} after command verification ${failures} failed: ` + checks.filter(check => check.status !== 'passed').map(check => `${check.id} (exit ${check.exitCode}${check.timedOut ? ', timeout' : ''}):\n${check.outputTail}`).join('\n');
      let event;
      const next = commit(value => {
        const current = value.tasks[nodeId];
        const previous = current.verification;
        current.verificationHistory ||= [];
        current.verification = { ...previous, status: passed ? 'passed' : 'failed', source: 'Fleet', ...(passed ? { verifiedBy: 'Fleet' } : {}), failures, checks, finishedAt: now() };
        current.verificationHistory.push(clone(current.verification));
        current.status = passed ? 'completed' : held ? 'held' : 'assigned';
        if (current.workStatus) {
          current.workStatus = { status: passed ? 'completed' : held ? 'unfinished' : 'active',
            reason, at: now(), taskRevision: current.taskRevision || 1, source: 'Fleet' };
          current.workStatusHistory ||= []; current.workStatusHistory.push(current.workStatus);
          retainTaskWork(value, nodeId, current.workStatus);
        }
        // Rework is fresh directed evidence, not another no-progress attempt.
        delete current.auto; delete current.waitUntil;
        if (passed || held) event = lanes.report(value, nodeId, held ? 'hold' : 'complete', held ? reason : current.submission.text, now());
        event = { ...(event || autoNotice(nodeId, current.status, reason)), reason };
      });
      announce([event], { verification: true }); nudge(nodeId);
      return next.tasks[nodeId];
    });
  }
  // The host calls this while it ends a worker, also while a queued start or resume makes room for
  // another one. Waiting for the queue there would wait for itself and block every later write, so the
  // record is saved at once: it is a single synchronous commit that only adds to the history.
  async function recordStopEvidence(events) { commit(value=>{value.stopHistory=[...(value.stopHistory||[]),...events.map(event=>({...event,controlRevision:state().revision+1}))];}); }
  function permissionProfiles() { return require('./action-permission-profiles').normalize(state().permissionProfiles || { v: 1, activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default', parentId: null, actions: { agentResume: 'automatic' } }] }); }
  const startupMaintenanceNotices = [];
  // Reconcile the one crash window in which native pause committed but its
  // completion receipt did not. A stopped/running or identity-changed execution
  // is ambiguous and remains unknown; startup never retries or wakes a worker.
  for (const row of Object.values(state().maintenanceContinuity || {})) {
    if (row?.status !== 'pending') continue;
    const identity = row.identity || {}, node = document.nodes.find(item => item.nodeId === identity.nodeId), task = state().tasks[identity.nodeId];
    const sameExecution = node && node.state === 'paused' && node.sessionId === identity.sessionId && node.threadId === identity.threadId
      && task?.status === 'assigned' && task.workStatus?.status === 'unfinished' && (task.taskRevision || 1) === identity.taskRevision;
    if (sameExecution) commit(value => { const current = value.maintenanceContinuity[row.id]; current.status = 'complete'; current.completedAt = now(); current.recoveredAt = now(); current.pauseReceipt = { ok: true, paused: true, quiescent: true, recoveredFromNativeState: true }; if(current.stopEvidence){current.stopEvidence={...current.stopEvidence,quiescence:'confirmed',controlRevision:state().revision+1};value.stopHistory=[...(value.stopHistory||[]),current.stopEvidence];} });
    else commit(value => { const current = value.maintenanceContinuity[row.id]; current.status = 'unknown'; current.failure = { code: 'FLEET_MAINTENANCE_RESTART_OUTCOME_UNKNOWN', at: now() }; });
  }
  // Restart recovery is notification-only: it never resumes or wakes a worker.
  // The host inbox receipt makes a crash between delivery and this state commit idempotent.
  for (const row of Object.values(state().maintenanceContinuity || {})) {
    if (row?.status === 'complete' && row.handoffStatus !== 'delivered') {
      const { nodeId, questionId, responsibleLead, contractId, item } = row.identity || {};
      if (nodeId && questionId && responsibleLead && contractId && Number.isSafeInteger(item)) startupMaintenanceNotices.push({ nodeId, laneId: contractId, n: item, status: 'maintenance-paused',
        reason: 'Maintenance paused unfinished native work; inspect the retained maintenance record before any resume.',
        maintenanceId: row.id, questionId, responsibleLead, durableReceiptId: `maintenance-${row.id}` });
    }
  }
  // host-agent-mode constructs the control object before assigning its host.
  // Defer delivery until that native host exists; provenance is already saved.
  if (startupMaintenanceNotices.length) setImmediate(() => announce(startupMaintenanceNotices));
  // Internal, synchronous read fence for background contract materialization.
  // It is not a wire action and grants no authority. The caller retains its
  // result in the same JavaScript turn, after this exact native-state check.
  function inspectionCurrent(snapshot, nodeId) {
    if (!snapshot || typeof nodeId !== 'string' || !nodeId || !Number.isSafeInteger(snapshot.revision)) return false;
    try {
      if (state().revision !== snapshot.revision) return false;
      const nativeIdentity = document.treeKey && document.root?.actor
        ? { treeKey: document.treeKey, actor: document.root.actor } : undefined;
      if (!isDeepStrictEqual(snapshot.nativeIdentity, nativeIdentity)) return false;
      if (recoveryVersion === 1) {
        const executionBindings = Object.fromEntries(document.nodes.filter(node => node.nodeId === nodeId)
          .map(node => [node.nodeId, require('./fleet-v6-owned-recovery').snapshot(document, node.nodeId)]));
        if (snapshot.closing !== isClosing() || !isDeepStrictEqual(snapshot.executionBindings, clone(executionBindings))) return false;
      }
      return true;
    } catch { return false; }
  }
  function jobQuiescentToken(id) {
    if (controlDepth !== 0 || typeof id !== "string" || !id) return null;
    try {
      const value = state();
      const lane = value.lanes?.[id];
      if (!lane || typeof lane !== "object") return null;
      return { revision: value.revision, laneRef: lane, archivedAssessment: value.archivedAssessment || null };
    } catch { return null; }
  }
  return Object.freeze({ request, inspectionCurrent, jobQuiescentToken, assignment, rulesFor, ensureTask, assertRoot, permissionProfiles, recordStopEvidence, laneTurn, scheduleTick, pendingVerification, finishVerification });
}
module.exports = { createFleetControl };

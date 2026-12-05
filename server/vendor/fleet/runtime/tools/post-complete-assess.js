#!/usr/bin/env node
'use strict';

// Deterministic post-completion verification & auto-assessment engine.
// Fail-closed: only recommends `auto-accept` when Fleet checks explicitly passed,
// zero blocking Asks remain, zero checks failed/unknown, and every declared JSON
// receipt on disk independently validates against size & pass criteria.

const fs = require('node:fs');
const path = require('node:path');

const TERMINAL_STATUSES = new Set(['completed', 'closed']);
const DEFAULT_MAX_RECEIPT_BYTES = 3072;

function isObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function validateReceiptFile(filePath, { maxBytes = DEFAULT_MAX_RECEIPT_BYTES, requiredKeys = [] } = {}) {
  let st;
  try { st = fs.statSync(filePath); } catch {
    return { ok: false, path: filePath, reason: 'missing' };
  }
  if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
    return { ok: false, path: filePath, reason: `size ${st.size} outside 1..${maxBytes}` };
  }
  let data;
  try { data = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (err) {
    return { ok: false, path: filePath, reason: `invalid-json: ${err.message}` };
  }
  if (!isObject(data)) {
    return { ok: false, path: filePath, reason: 'not-json-object' };
  }
  for (const k of requiredKeys) {
    if (!(k in data) || data[k] === null || data[k] === undefined || data[k] === '') {
      return { ok: false, path: filePath, reason: `missing-key:${k}` };
    }
  }
  const okTop = data.passed === true || data.ok === true
    || data.status === 'passed' || data.status === 'ok' || data.status === 'completed';
  let okOutcomes = false;
  if (isObject(data.outcomes) || Array.isArray(data.outcomes)) {
    const vals = Array.isArray(data.outcomes) ? data.outcomes : Object.values(data.outcomes);
    okOutcomes = vals.length > 0 && vals.every((v) => isObject(v) && v.passed === true);
  }
  if (!okTop && !okOutcomes) {
    return { ok: false, path: filePath, reason: 'receipt-not-passing' };
  }
  return { ok: true, path: filePath, bytes: st.size, keys: Object.keys(data) };
}

function extractReceiptTargets(contract) {
  const targets = [];
  const seen = new Set();
  const add = (p, maxBytes = DEFAULT_MAX_RECEIPT_BYTES, requiredKeys = []) => {
    if (typeof p !== 'string' || !p.trim() || seen.has(p.trim())) return;
    seen.add(p.trim());
    targets.push({ path: p.trim(), maxBytes, requiredKeys });
  };
  if (!isObject(contract)) return targets;

  // From built-in receipt-json compose refs
  if (Array.isArray(contract.compose)) {
    for (const ref of contract.compose) {
      if (isObject(ref) && ref.use === 'receipt-json') {
        const p = ref.params?.path || 'result.json';
        const maxB = Number(ref.params?.maxBytes) || DEFAULT_MAX_RECEIPT_BYTES;
        const reqK = typeof ref.params?.requiredKeys === 'string'
          ? ref.params.requiredKeys.split(',').filter(Boolean)
          : [];
        add(p, maxB, reqK);
      }
    }
  }
  // From outputs naming JSON receipts
  if (Array.isArray(contract.outputs)) {
    for (const out of contract.outputs) {
      if (isObject(out) && typeof out.path === 'string' && /(?:result|receipt|stage-report|inventory|repro|stage).*\.json$/i.test(out.path)) {
        add(out.path, DEFAULT_MAX_RECEIPT_BYTES, []);
      }
    }
  }
  return targets;
}

/**
 * Evaluate a single Fleet contract record (from `fleet.contract.inspect`) for
 * deterministic post-completion assessment and watch cleanup.
 */
function evaluateContractCompletion(record, options = {}) {
  if (!isObject(record)) {
    return { decision: 'wake-lead-review', wakeLead: true, unscheduleWatches: false, reason: 'invalid-record' };
  }
  const contractId = record.contractId || null;
  const status = String(record.status || 'unknown');
  const blockingAsks = Array.isArray(record.blockingAsks) ? record.blockingAsks : [];
  const co = isObject(record.checkedOutcome) ? record.checkedOutcome : {};
  const assessments = Array.isArray(co.assessments) ? co.assessments : [];
  const fvStatus = String(co.fleetVerification?.status || 'unknown');
  const cv = record.operationalObservation?.checkedVerification || null;
  const itemStatuses = record.operationalObservation?.outcomes?.itemStatuses || null;

  // Already fully assessed -> skip
  if (assessments.length > 0 && assessments.every((a) => a === 'accepted' || a === 'rejected')) {
    return {
      contractId,
      decision: 'skip-already-assessed',
      wakeLead: false,
      unscheduleWatches: TERMINAL_STATUSES.has(status) || status === 'cancelled',
      reason: `Already assessed (${assessments.join(', ')}).`,
    };
  }

  // Cancelled -> clean up watches silently, no assessment needed
  if (status === 'cancelled') {
    return {
      contractId,
      decision: 'cleanup-cancelled',
      wakeLead: false,
      unscheduleWatches: true,
      reason: 'Contract is cancelled; retire linked schedules/watches.',
    };
  }

  // Still actively running or blocked on open asks -> do not assess yet
  if (blockingAsks.length > 0) {
    return {
      contractId,
      decision: 'defer-open-asks',
      wakeLead: false,
      unscheduleWatches: false,
      reason: `${blockingAsks.length} blocking ask(s) remain open.`,
    };
  }

  const allItemsDone = itemStatuses
    ? (Number(itemStatuses.active || 0) === 0 && Number(itemStatuses.held || 0) === 0 && Number(itemStatuses.queued || 0) === 0 && Number(itemStatuses.done || 0) > 0)
    : false;

  if (!TERMINAL_STATUSES.has(status) && !allItemsDone) {
    return {
      contractId,
      decision: 'defer-in-progress',
      wakeLead: false,
      unscheduleWatches: false,
      reason: `Contract status is "${status}" and work is not yet complete.`,
    };
  }

  // Explicit verification failure -> wake lead for rework
  if (fvStatus === 'failed' || (isObject(cv) && Number(cv.failedChecks || 0) > 0)) {
    return {
      contractId,
      decision: 'wake-lead-rework',
      wakeLead: true,
      unscheduleWatches: false,
      reason: `Fleet verification failed (fleetVerification=${fvStatus}, failedChecks=${cv?.failedChecks ?? 'unknown'}).`,
    };
  }

  // Fail-closed if Fleet verification is not explicitly 'passed'
  if (fvStatus !== 'passed') {
    return {
      contractId,
      decision: 'wake-lead-review',
      wakeLead: true,
      unscheduleWatches: false,
      reason: `Fleet verification status is "${fvStatus}" (requires explicit "passed" for auto-accept).`,
    };
  }

  // Fail-closed if checkedVerification reports unknown/notRun checks
  if (isObject(cv) && (Number(cv.unknownChecks || 0) > 0 || Number(cv.notRunChecks || 0) > 0)) {
    return {
      contractId,
      decision: 'wake-lead-review',
      wakeLead: true,
      unscheduleWatches: false,
      reason: `Checked verification incomplete (unknownChecks=${cv.unknownChecks}, notRunChecks=${cv.notRunChecks}).`,
    };
  }

  // Independently verify any declared JSON receipts on disk
  const contract = isObject(record.contract) ? record.contract : null;
  const folder = options.workspaceFolder || contract?.scope?.folder || null;
  const receiptChecks = [];
  if (options.verifyReceipts !== false && folder && contract) {
    for (const target of extractReceiptTargets(contract)) {
      const full = path.isAbsolute(target.path) ? target.path : path.resolve(folder, target.path);
      const vr = validateReceiptFile(full, { maxBytes: target.maxBytes, requiredKeys: target.requiredKeys });
      receiptChecks.push(vr);
      if (!vr.ok) {
        return {
          contractId,
          decision: 'wake-lead-rework',
          wakeLead: true,
          unscheduleWatches: false,
          receiptChecks,
          reason: `Receipt validation failed for ${target.path}: ${vr.reason}`,
        };
      }
    }
  }

  const note = `Auto-accepted: fleetVerification=passed, blockingAsks=0${receiptChecks.length ? `, verifiedReceipts=${receiptChecks.length}` : ''}.`;
  return {
    contractId,
    decision: 'auto-accept',
    wakeLead: options.wakeLeadOnFinal === true,
    unscheduleWatches: true,
    assessPayload: {
      contractId,
      assessment: 'accepted',
      note,
    },
    receiptChecks,
    summary: {
      contractId,
      status,
      verification: fvStatus,
      verifiedReceipts: receiptChecks.map((r) => ({ path: path.basename(r.path), bytes: r.bytes })),
      note,
    },
    reason: note,
  };
}

function evaluateBatch(records, options = {}) {
  const buckets = {
    autoAccept: [],
    cleanupCancelled: [],
    wakeRework: [],
    wakeReview: [],
    deferred: [],
    skipped: [],
  };
  for (const rec of Array.isArray(records) ? records : []) {
    const res = evaluateContractCompletion(rec, options);
    if (res.decision === 'auto-accept') buckets.autoAccept.push(res);
    else if (res.decision === 'cleanup-cancelled') buckets.cleanupCancelled.push(res);
    else if (res.decision === 'wake-lead-rework') buckets.wakeRework.push(res);
    else if (res.decision === 'wake-lead-review') buckets.wakeReview.push(res);
    else if (res.decision === 'skip-already-assessed') buckets.skipped.push(res);
    else buckets.deferred.push(res);
  }
  return {
    total: (Array.isArray(records) ? records : []).length,
    counts: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length])),
    ...buckets,
  };
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function main(argv) {
  const file = flagValue(argv, '--file');
  const workspaceFolder = flagValue(argv, '--workspace') || undefined;
  const raw = file ? fs.readFileSync(file, 'utf8') : fs.readFileSync(0, 'utf8');
  const doc = JSON.parse(raw);
  const out = Array.isArray(doc)
    ? evaluateBatch(doc, { workspaceFolder })
    : evaluateContractCompletion(doc, { workspaceFolder });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = Object.freeze({
  validateReceiptFile,
  extractReceiptTargets,
  evaluateContractCompletion,
  evaluateBatch,
});

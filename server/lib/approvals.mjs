import { randomUUID } from 'node:crypto';

import { scrubSecrets } from './safety-guard.mjs';
import { MAX_TIMER_MS } from './turn-defaults.mjs';

export const DEFAULT_APPROVAL_TIMEOUT_SEC = 15 * 60;
export const MAX_APPROVAL_TIMEOUT_SEC = 24 * 60 * 60;
export const WAITING_FOR_APPROVAL = 'Waiting for your approval: ';

export function validApprovalTimeout(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_APPROVAL_TIMEOUT_SEC;
}

// A turn deadline that pauses while the turn waits for approval. A limit of 0, a negative number or Infinity
// means no limit: the deadline never fires. Limits longer than one setTimeout can hold are chained.
export function createTurnDeadline(milliseconds, onTimeout) {
  const limit = Number(milliseconds);
  const unlimited = !Number.isFinite(limit) || limit <= 0;
  let remaining = unlimited ? Infinity : limit;
  let startedAt;
  let timer;
  let closed = false;

  function pause() {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(0, remaining - (performance.now() - startedAt));
  }

  function arm() {
    startedAt = performance.now();
    const step = Math.min(remaining, MAX_TIMER_MS);
    timer = setTimeout(() => {
      timer = null;
      remaining = Math.max(0, remaining - (performance.now() - startedAt));
      if (remaining > 0 && step >= MAX_TIMER_MS) return arm();
      closed = true;
      onTimeout();
    }, step);
    timer.unref();
  }

  function resume() {
    if (timer || closed || unlimited) return;
    arm();
  }

  resume();
  return {
    pause,
    resume,
    close() { pause(); closed = true; },
  };
}

// Only the live broker knows the native request ID and driver. Saved cards are
// receipts for display and audit, and never provide authority to answer a CLI.
export function createApprovalBroker({ getTimeoutSec, onRequested, onResolved }) {
  const pending = new Map();

  function forDriver(driver) {
    return [...pending.values()].filter((entry) => entry.driver === driver);
  }

  function forget(entry) {
    pending.delete(entry.card.id);
    clearTimeout(entry.timer);
  }

  function expire(entry, reason) {
    forget(entry);
    if (entry.card.status !== 'pending') return;
    Object.assign(entry.card, { status: 'expired', resolvedAt: new Date().toISOString(), reason });
    entry.onWaiting(forDriver(entry.driver)[0]?.card || null);
    onResolved(entry.card);
  }

  async function answer(entry, decision, automatic) {
    if (!entry.isCurrent()) {
      expire(entry, 'turn-ended');
      return { ok: false, status: 409, error: 'approval_expired' };
    }
    if (!automatic && performance.now() >= entry.deadline) {
      await answer(entry, 'deny', true);
      return { ok: false, status: 409, error: 'approval_expired' };
    }

    forget(entry);
    let status = 'delivery-failed';
    let reason = 'driver-could-not-answer';
    try {
      if (entry.driver.hasPendingApproval(entry.requestId)) {
        if (automatic) entry.onTimeout(entry.card);
        const result = await entry.driver.answerApproval(entry.requestId, decision);
        if (result?.ok) {
          status = automatic ? 'timed-out' : (result.decision === 'cancelled' ? 'cancelled' : (decision === 'approve' ? 'approved' : 'denied'));
          reason = automatic ? 'unattended-timeout' : 'operator';
        }
      } else {
        status = 'expired';
        reason = 'native-request-ended';
      }
    } catch {
      // A transport write can have an unknown outcome. Never send a second answer.
    }

    Object.assign(entry.card, {
      status, decision, reason, resolvedAt: new Date().toISOString(),
    });
    entry.onWaiting(forDriver(entry.driver)[0]?.card || null);
    await onResolved(entry.card);
    if (status === 'delivery-failed') return { ok: false, status: 502, error: 'approval_delivery_failed' };
    if (status === 'expired') return { ok: false, status: 409, error: 'approval_expired' };
    return { ok: true, approval: entry.card };
  }

  function hold({ lead, worker = null, turnId, messageId = null, driver, event, isCurrent, onWaiting, onTimeout }) {
    const requestId = event.approvalId;
    if (forDriver(driver).some((entry) => entry.requestId === requestId)) return;
    const now = Date.now();
    const wait = getTimeoutSec() * 1000;
    const card = {
      id: randomUUID(), leadId: lead.id, workerId: worker?.id || null, turnId, messageId,
      summary: scrubSecrets(String(event.summary || 'Tool use')).replace(/\s+/g, ' ').trim().slice(0, 300) || 'Tool use',
      kind: scrubSecrets(String(event.kind || 'tool')).slice(0, 120),
      requestedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + wait).toISOString(),
      status: 'pending',
    };
    const owner = worker || lead;
    owner.approvals ??= [];
    owner.approvals.push(card);
    const entry = { card, driver, requestId, isCurrent, onWaiting, onTimeout, deadline: performance.now() + wait, timer: null };
    pending.set(card.id, entry);
    entry.timer = setTimeout(() => {
      if (pending.get(card.id) === entry) answer(entry, 'deny', true).catch(() => {});
    }, wait);
    entry.timer.unref();
    onWaiting(forDriver(driver)[0].card);
    onRequested(card);
  }

  return {
    hold,
    list: () => [...pending.values()].filter((entry) => entry.isCurrent()).map((entry) => entry.card),
    expireDriver(driver, reason) {
      for (const entry of forDriver(driver)) expire(entry, reason);
    },
    resolve(leadId, workerId, approvalId, decision) {
      const entry = pending.get(approvalId);
      if (!entry || entry.card.leadId !== leadId || entry.card.workerId !== workerId) {
        return { ok: false, status: 404, error: 'pending_approval_not_found' };
      }
      return answer(entry, decision, false);
    },
  };
}

export function withApprovalNotices(text, target) {
  return [text, ...(target.approvalNotices || [])].filter(Boolean).join('\n\n');
}

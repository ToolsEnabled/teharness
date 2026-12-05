'use strict';

// Owner-only decision classes are a contract fact. Fleet records a deferral
// inside the list and refuses every other one. It does not open an owner
// question, a notification, or any external event.

const DEFAULT_OWNER_DECISION_CLASSES = Object.freeze([
  'payment/purchase',
  'physical security key or MFA',
  'publishing/public release',
  'irreversible deletion of unverified unique data'
]);

const MAX_CLASSES = 16;
const MAX_CLASS_LENGTH = 200;

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'FLEET_V5_CONTRACT_INVALID' });
}

function canonical(value) {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

// Absent means the default list. An explicit list, including an empty one,
// replaces the default. Callers store only an explicit list.
function normalizeDeclaredClasses(value) {
  if (!Array.isArray(value) || value.length > MAX_CLASSES)
    invalid('ownerDecisionClasses must be a list of up to 16 unique classes.');
  const cleaned = [];
  for (const item of value) {
    if (typeof item !== 'string' || /[\r\n\0]/.test(item))
      invalid('ownerDecisionClasses must be a list of up to 16 unique classes.');
    const text = item.trim().replace(/\s+/g, ' ');
    if (!text || text.length > MAX_CLASS_LENGTH)
      invalid('ownerDecisionClasses must be a list of up to 16 unique classes.');
    cleaned.push(text);
  }
  if (new Set(cleaned.map(canonical)).size !== cleaned.length)
    invalid('ownerDecisionClasses must be a list of up to 16 unique classes.');
  return cleaned;
}

function effectiveClasses(value) {
  if (value === undefined) return [...DEFAULT_OWNER_DECISION_CLASSES];
  return normalizeDeclaredClasses(value);
}

function applyOwnerDecisionClasses(contract) {
  if (!contract || typeof contract !== 'object' || !Object.hasOwn(contract, 'ownerDecisionClasses')) return contract;
  return { ...contract, ownerDecisionClasses: normalizeDeclaredClasses(contract.ownerDecisionClasses) };
}

const DEFERRAL_MARKERS = 'hold for owner decision|owner decision|hold';
const INVISIBLE = /[\u200B-\u200D\uFEFF\u2060\u180E]/g;

function deferralClass(value) {
  return String(value || '').trim().replace(/\.$/, '');
}

// A deferral is the marker "hold", "owner decision", or "hold for owner
// decision" on any line: alone, or with a separator and a class anywhere in
// the answer. Ordinary sentences that use those words without that shape,
// such as "Hold the file lock until the write finishes.", are not deferrals.
// Invisible characters are removed so they cannot hide a marker.
function ownerDeferral(answer) {
  const lines = String(answer).replace(INVISIBLE, '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const exact = new RegExp(`^(${DEFERRAL_MARKERS})(?:\\s*[:\\-–—]\\s*(\\S(?:.*\\S)?))?\\s*\\.?\\s*$`, 'i').exec(line);
    if (exact) return { decisionClass: deferralClass(exact[2]) };
    const embedded = new RegExp(`(?:^|[\\s([{"'\`])(${DEFERRAL_MARKERS})\\s*[:\\-–—]\\s*(.*?)\\s*$`, 'i').exec(line);
    if (embedded) return { decisionClass: deferralClass(embedded[2]) };
  }
  return null;
}

function matchClass(decisionClass, classes) {
  if (typeof decisionClass !== 'string' || !decisionClass.trim()) return null;
  const wanted = canonical(decisionClass);
  return classes.find(item => canonical(item) === wanted) || null;
}

function refusalMessage(decisionClass) {
  const named = decisionClass ? `"${decisionClass}"` : 'with no class';
  return `Ask answer defers ${named} to the owner, and that class is not an owner-only decision on this contract. Resolve it within the lead's authority: allow it, or amend the contract.`;
}

module.exports = {
  DEFAULT_OWNER_DECISION_CLASSES,
  normalizeDeclaredClasses,
  effectiveClasses,
  applyOwnerDecisionClasses,
  ownerDeferral,
  matchClass,
  refusalMessage
};

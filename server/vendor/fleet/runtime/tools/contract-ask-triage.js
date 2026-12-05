#!/usr/bin/env node
'use strict';

// Deterministic Fleet worker Ask triage & batch coalescing engine.
// Classifies open Asks into deterministic zero-lead-token actions (auto-hold
// for owner-decision classes, auto-nudge for non-blocking status pings) or
// enriched single-wake lead escalations (with live path probes and check-fix hints).

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_OWNER_CLASSES = Object.freeze([
  'payment/purchase',
  'physical security key or MFA',
  'publishing/public release',
  'irreversible deletion of unverified unique data',
]);

const OWNER_ACTION_PATTERNS = Object.freeze([
  { cls: 'physical security key or MFA', re: /\b(2fa|mfa|one[- ]time code|verification code|two[- ]factor|security key|key touch|passkey|hardware key|authenticator)\b/i },
  { cls: 'payment/purchase', re: /\b(payment|purchase|checkout|charge|credit card|billing|buy|spend\s+\$?\d)\b/i },
  { cls: 'publishing/public release', re: /\b(publish(?:ing)?|public release|push\s+public|make\s+public|deploy\s+publicly)\b/i },
  { cls: 'irreversible deletion of unverified unique data', re: /\b(irreversible\s+delet|wipe\s+(?:disk|partition|drive)|delete\s+unverified|permanently\s+delete)\b/i },
]);

const NEGATIVE_DECLARATIVE_RE = /(^|[.!;]\s+)no\s+([^.!?;\n]+)(?=[.!;]|$)/gi;
const ACTIONABLE_REQUEST_RE = /\b(approve|authori[sz]e|allow|permit|need|needs|required|requires|requesting|please|confirm|proceed|should\s+i|may\s+i|can\s+i|could\s+i|paused\s+at|waiting\s+(?:for|on)|hold\b)/i;
const DIAGNOSTIC_CONTEXT_RE = /\b(lexical|keyword|regex|heuristic|classifier|test\s+case|unit\s+test|synthetic)\b/i;

const CHECK_ENV_FIXES = Object.freeze([
  {
    code: 'scope-only-non-git',
    re: /scope-only[\s\S]{0,160}(?:not a git repository|exit(?:ed|s)?\s+128|git status)/i,
    recommendation: 'Replace scope-only with built-in non-git-scope-only (plus baseline manifest) via fleet.contract.amend.',
    suggestedSnippet: { use: 'non-git-scope-only', params: { paths: '<allowed-paths>', baseline: '.fleet-scope-baseline.json' } },
  },
  {
    code: 'no-secrets-binary-false-positive',
    re: /no-secrets[\s\S]{0,160}(?:compile[- ]?cache|opaque|binary|non-base64)/i,
    recommendation: 'Upgrade to binary-safe no-secrets (skips NUL-byte / compile-cache files) or amend checks to exclude cache artifact.',
    suggestedSnippet: { use: 'no-secrets' },
  },
  {
    code: 'node-test-directory-arg',
    re: /(?:node\s+--test[\s\S]{0,120}MODULE_NOT_FOUND|directory\s+argument)/i,
    recommendation: 'Amend check command to pass an explicit file glob (e.g., node --test tests/*.test.js) for Node 22+.',
    suggestedSnippet: { use: 'tests-pass', params: { runner: 'node --test tests/*.test.js' } },
  },
  {
    code: 'stale-workspace-binding',
    re: /(?:workspace\s+binding|wrong\s+workspace|stale\s+native\s+command|base64\s+argument\s+decodes)/i,
    recommendation: 'Use fleet.contract.amend with updated check command and persistChecks so Fleet re-runs the corrected target workspace.',
    suggestedSnippet: null,
  },
]);

const MISSING_FACT_RE = /\b(does not exist|doesn't exist|no such file|not found|cannot find|can't find|missing from|where is|which path|which file|wrong path)\b/i;
const BLOCKER_OR_DECISION_RE = /(\?|\b(block(?:ed|er)|fail(?:ed|s|ure)?|error|denied|unauthorized|cannot|can't|unable|missing|should\s+i|may\s+i|can\s+i|which\s+|choose|prefer|clarify|confirm|approve|hold|wait(?:ing)?|conflict|overlap|stale|broken)\b)/i;
const CHECKPOINT_PING_RE = /\b(status\s+update|progress\s+update|checkpoint|ready\s+for\s+review|completed\s+step|handoff\s+note|fyi)\b/i;
const PATH_EXTRACT_RE = /(?:^|[\s`"'(])((?:\/[A-Za-z0-9_.-]+){2,}|[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})(?=$|[\s`"'),;:])/g;

function normalizeClasses(contractClasses) {
  return Array.isArray(contractClasses) && contractClasses.length
    ? contractClasses.map((c) => String(c).trim()).filter(Boolean)
    : [...DEFAULT_OWNER_CLASSES];
}

function matchOwnerDecisionClass(question, contractClasses) {
  const firstLine = String(question || '').split('\n')[0];
  const cleaned = firstLine.replace(NEGATIVE_DECLARATIVE_RE, (clause, boundary, body) => (
    /\b(?:but|however|unless|except|may|can|could|please|approve|allow|authori[sz]e|need|require)\b/i.test(body)
      ? clause
      : boundary
  ));
  if (!cleaned.trim()) return null;
  if (DIAGNOSTIC_CONTEXT_RE.test(cleaned) && !ACTIONABLE_REQUEST_RE.test(cleaned)) return null;

  const classes = normalizeClasses(contractClasses);
  const lower = cleaned.toLowerCase();

  // 1. Check declared contract classes (exact or slash-delimited term)
  for (const cls of classes) {
    const terms = [cls.toLowerCase(), ...cls.toLowerCase().split('/').map((s) => s.trim()).filter((s) => s.length >= 4)];
    for (const term of terms) {
      if (lower.includes(term) && (ACTIONABLE_REQUEST_RE.test(cleaned) || firstLine.includes('?'))) {
        return cls;
      }
    }
  }

  // 2. Check universal owner-action patterns (MFA/passkey/payment/publish/wipe)
  const fullText = String(question || '');
  for (const { cls, re } of OWNER_ACTION_PATTERNS) {
    if (re.test(cleaned) || (re.test(fullText) && /\b(NEEDS_PERSON|needs=push|passkey\s+prompt|sign-in\s+request|hardware\s+key|checkout\s+button)\b/i.test(fullText))) {
      // Match back to the contract's own declared class string if one overlaps
      const aligned = classes.find((c) => c.toLowerCase().includes(cls.split('/')[0].toLowerCase())) || cls;
      return aligned;
    }
  }
  return null;
}

function probeMentionedPaths(text, workspaceFolder) {
  const seen = new Set();
  const facts = [];
  for (const m of String(text || '').matchAll(PATH_EXTRACT_RE)) {
    const raw = m[1];
    if (seen.has(raw) || facts.length >= 8) continue;
    seen.add(raw);
    const resolved = path.isAbsolute(raw) ? raw : (workspaceFolder ? path.resolve(workspaceFolder, raw) : null);
    if (!resolved) continue;
    try {
      const st = fs.lstatSync(resolved);
      facts.push({
        ref: raw,
        resolved,
        exists: true,
        kind: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file',
        size: st.isFile() ? st.size : null,
      });
    } catch {
      facts.push({ ref: raw, resolved, exists: false, kind: null, size: null });
    }
  }
  return facts;
}

/**
 * Deterministically triage a single worker Ask.
 */
function triageAsk(ask, context = {}) {
  const askId = ask?.id || ask?.askId || 'unknown';
  const contractId = ask?.contractId || context.contractId || null;
  const question = String(ask?.question || ask?.prompt || ask?.summary || ask?.body || '');
  const classes = normalizeClasses(context.ownerDecisionClasses || ask?.ownerDecisionClasses);
  const workspaceFolder = context.workspaceFolder || null;

  // 1. Deterministic Owner-Decision Hold (no lead wake needed!)
  const ownerClass = matchOwnerDecisionClass(question, classes);
  if (ownerClass) {
    return {
      askId,
      contractId,
      action: 'auto-hold',
      category: 'owner-decision',
      wakeLead: false,
      ownerDecisionClass: ownerClass,
      answerText: `hold: ${ownerClass}\nDeferred deterministically by ask-triage because this Ask requires owner-only class "${ownerClass}".`,
      reason: `Matched ownerDecisionClass "${ownerClass}".`,
    };
  }

  // 2. Deterministic Known Check-Environment Failure -> Amend Hint
  for (const fix of CHECK_ENV_FIXES) {
    if (fix.re.test(question)) {
      return {
        askId,
        contractId,
        action: 'amend-check',
        category: 'broken-check-environment',
        wakeLead: true,
        fixCode: fix.code,
        recommendation: fix.recommendation,
        suggestedSnippet: fix.suggestedSnippet,
        attachedFacts: probeMentionedPaths(question, workspaceFolder),
        reason: `Detected known check environment issue (${fix.code}).`,
      };
    }
  }

  // 3. Conservative Routine Status/Checkpoint Ping -> Auto-Nudge without Lead Wake
  if (CHECKPOINT_PING_RE.test(question) && !BLOCKER_OR_DECISION_RE.test(question)) {
    return {
      askId,
      contractId,
      action: 'auto-nudge-complete',
      category: 'routine-checkpoint',
      wakeLead: false,
      answerText: 'Acknowledged progress checkpoint. Continue executing within your existing contract scope, write the declared JSON receipt on completion, and open an Ask only if genuinely blocked.',
      reason: 'Non-blocking status/checkpoint ping with no question, error, or decision requested.',
    };
  }

  // 4. Missing-Fact / Wrong-Path Ask -> Wake Lead WITH Pre-Probed Filesystem Facts
  if (MISSING_FACT_RE.test(question)) {
    return {
      askId,
      contractId,
      action: 'wake-lead-missing-fact',
      category: 'missing-fact',
      wakeLead: true,
      attachedFacts: probeMentionedPaths(question, workspaceFolder),
      reason: 'Worker reported missing/mismatched path; attached live filesystem probes for 1-turn resolution.',
    };
  }

  // 5. Genuine Ambiguity / Implementation Decision -> Wake Lead
  return {
    askId,
    contractId,
    action: 'wake-lead',
    category: 'lead-decision',
    wakeLead: true,
    attachedFacts: probeMentionedPaths(question, workspaceFolder),
    reason: 'Requires lead decision or domain judgment.',
  };
}

/**
 * Coalesce a batch of open Asks: separates zero-lead-token autoActions from
 * lead-bound asks grouped into at most one wake per contractId.
 */
function triageBatch(asks, contextByContract = {}) {
  const autoActions = [];
  const leadByContract = new Map();

  for (const ask of Array.isArray(asks) ? asks : []) {
    const cid = ask?.contractId || 'unscoped';
    const ctx = contextByContract[cid] || contextByContract['*'] || {};
    const decision = triageAsk(ask, { ...ctx, contractId: cid });
    if (!decision.wakeLead) {
      autoActions.push(decision);
    } else {
      if (!leadByContract.has(cid)) leadByContract.set(cid, []);
      leadByContract.get(cid).push(decision);
    }
  }

  const leadWakeBatches = [...leadByContract.entries()].map(([contractId, items]) => ({
    contractId,
    askCount: items.length,
    categories: [...new Set(items.map((i) => i.category))],
    items,
  }));

  return {
    totalAsks: (Array.isArray(asks) ? asks : []).length,
    autoHandledCount: autoActions.length,
    leadWakeCount: leadWakeBatches.length,
    autoActions,
    leadWakeBatches,
  };
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function main(argv) {
  const mode = flagValue(argv, '--mode') || 'triage';
  const file = flagValue(argv, '--file');
  const raw = file ? fs.readFileSync(file, 'utf8') : fs.readFileSync(0, 'utf8');
  const doc = JSON.parse(raw);
  const out = mode === 'batch'
    ? triageBatch(doc.asks || doc, doc.contextByContract || {})
    : triageAsk(doc.ask || doc, doc.context || {});
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = Object.freeze({
  DEFAULT_OWNER_CLASSES,
  matchOwnerDecisionClass,
  probeMentionedPaths,
  triageAsk,
  triageBatch,
});

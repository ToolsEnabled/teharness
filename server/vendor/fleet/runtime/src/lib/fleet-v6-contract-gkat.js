'use strict';

// GKAT reading of a Fleet V5/V6 contract at review time.
//
// The executable core is the loop-free fragment proved in
// LeanBenchFormal/Guarded.lean: actions, asserts, sequence and guarded choice
// (ite = e +_b f), interpreted as in `den` (deterministic Option Kleisli).
// Boolean tests follow `BExp.sat`. Normalization applies only equations that
// file proves for every DInterp: S1_assoc, S2_fail_left, S4_skip_left,
// S5_skip_right, U1_idem, U2_skew_comm. It does not apply S3_fail_right or
// left distribution. Equivalence does not apply S3 either. Termination.lean
// S3_fails_for_traces shows e·0 differs from 0 when the action is observed, so
// an action followed by failure stays a different trace from immediate failure.
// Guarded.lean left_distrib_fails shows a state-changing prefix does not
// distribute over guarded choice. The normal form keeps actions in front of fail.
// swap_overlap_fails is why overlapping guarded choices are not reordered;
// U2_skew_comm only flips a leading negation, which that file does prove.
//
// The rework loop is the one guarded loop e^(b). Nothing in Guarded.lean
// proves W1–W3 or the uniqueness axiom. Productivity E(body) ≡ 0 is the W3
// side condition from Smolka et al. POPL 2020; §9 of that paper says the side
// condition is language-model only. This module computes it and reports it.
// It does not assume it, and it does not decide equivalence of loops.
//
// Equivalence of the loop-free fragment is guarded-string trace equivalence on
// the primitive tests that actually occur (at most MAX_PRIMS). An action is
// kept when its continuation fails. That decision procedure is not a Lean
// theorem. Soundness of the cited equations for `den` is what Guarded.lean proves.

const catalogLib = require('./fleet-v5-catalog');

const SCHEMA = 'ai.toolsenabled/fleet-v6-contract-gkat/v1';
const MAX_PRIMS = 12;

const tt = () => ({ op: 'tt' });
const ff = () => ({ op: 'ff' });
const prim = name => ({ op: 'prim', name: String(name) });
const not = test => ({ op: 'not', test });
const and = (left, right) => ({ op: 'and', left, right });
const or = (left, right) => ({ op: 'or', left, right });
const act = name => ({ op: 'act', name: String(name) });
const assert = test => ({ op: 'assert', test });
const seq = (left, right) => ({ op: 'seq', left, right });
const ite = (test, thenBranch, elseBranch) => ({ op: 'ite', test, then: thenBranch, else: elseBranch });
const loop = (test, body) => ({ op: 'loop', test, body });
const skip = () => assert(tt());
const fail = () => assert(ff());

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function isSkip(term) { return term?.op === 'assert' && term.test?.op === 'tt'; }
function isFail(term) { return term?.op === 'assert' && term.test?.op === 'ff'; }

function seqAll(terms) {
  const items = terms.filter(Boolean);
  if (items.length === 0) return skip();
  return items.reduce((left, right) => seq(left, right));
}

function conjoin(tests) {
  if (!tests.length) return tt();
  return tests.reduce((left, right) => and(left, right));
}

function negate(test) {
  if (test.op === 'not') return test.test;
  if (test.op === 'tt') return ff();
  if (test.op === 'ff') return tt();
  return not(test);
}

function normalizeTest(test) {
  if (!isObject(test)) return ff();
  if (test.op === 'tt' || test.op === 'ff') return { op: test.op };
  if (test.op === 'prim') return prim(test.name);
  if (test.op === 'not') {
    const inner = normalizeTest(test.test);
    if (inner.op === 'not') return inner.test;
    if (inner.op === 'tt') return ff();
    if (inner.op === 'ff') return tt();
    return not(inner);
  }
  if (test.op === 'and' || test.op === 'or') return normalizeConnective(test.op, test);
  return ff();
}

function flattenConnective(op, test, out) {
  if (test.op === op) {
    flattenConnective(op, test.left, out);
    flattenConnective(op, test.right, out);
  } else out.push(normalizeTest(test));
}

function normalizeConnective(op, test) {
  const parts = [];
  flattenConnective(op, test, parts);
  const absorber = op === 'and' ? 'ff' : 'tt';
  const identity = op === 'and' ? 'tt' : 'ff';
  const kept = new Map();
  for (const part of parts) {
    if (part.op === absorber) return { op: absorber };
    if (part.op === identity) continue;
    const key = canonical(part);
    if (kept.has(canonical(negate(part)))) return { op: absorber === 'ff' ? 'ff' : 'tt' };
    if (!kept.has(key)) kept.set(key, part);
  }
  const sorted = [...kept.values()].sort((a, b) => (canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0));
  if (sorted.length === 0) return { op: identity };
  if (sorted.length === 1) return sorted[0];
  return sorted.reduce((left, right) => ({ op, left, right }));
}

function normalize(term) {
  if (!isObject(term)) return fail();
  if (term.op === 'act') return act(term.name);
  if (term.op === 'assert') return assert(normalizeTest(term.test));
  if (term.op === 'loop') return loop(normalizeTest(term.test), normalize(term.body));
  if (term.op === 'ite') {
    const test = normalizeTest(term.test);
    if (test.op === 'tt') return normalize(term.then);
    if (test.op === 'ff') return normalize(term.else);
    const thenBranch = normalize(term.then);
    const elseBranch = normalize(term.else);
    if (canonical(thenBranch) === canonical(elseBranch)) return thenBranch;
    if (test.op === 'not') return normalize(ite(test.test, elseBranch, thenBranch));
    return ite(test, thenBranch, elseBranch);
  }
  if (term.op === 'seq') {
    const parts = [];
    flattenNormalizedSeq(term, parts);
    const live = [];
    for (const part of parts) {
      if (isSkip(part)) continue;
      live.push(part);
      if (isFail(part)) break;
    }
    if (live.length === 0) return skip();
    if (live.length === 1) return live[0];
    let combined = live[live.length - 1];
    for (let i = live.length - 2; i >= 0; i--) combined = seq(live[i], combined);
    return combined;
  }
  return fail();
}

function flattenNormalizedSeq(term, out) {
  const normalized = term.op === 'seq' ? null : normalize(term);
  if (term.op !== 'seq') { out.push(normalized); return; }
  flattenNormalizedSeq(term.left, out);
  flattenNormalizedSeq(term.right, out);
}

function primitives(term, out = new Set()) {
  if (!isObject(term)) return [...out].sort();
  if (term.op === 'prim') out.add(String(term.name));
  for (const value of Object.values(term)) {
    if (isObject(value)) primitives(value, out);
  }
  return [...out].sort();
}

function containsLoop(term) {
  if (!isObject(term)) return false;
  if (term.op === 'loop') return true;
  return Object.values(term).some(value => isObject(value) && containsLoop(value));
}

function actionNames(term, out = new Set()) {
  if (!isObject(term)) return [...out].sort();
  if (term.op === 'act') out.add(String(term.name));
  for (const value of Object.values(term)) if (isObject(value)) actionNames(value, out);
  return [...out].sort();
}

function sat(test, atom) {
  const value = normalizeTest(test);
  if (value.op === 'tt') return true;
  if (value.op === 'ff') return false;
  if (value.op === 'prim') return atom[value.name] === true;
  if (value.op === 'not') return !sat(value.test, atom);
  if (value.op === 'and') return sat(value.left, atom) && sat(value.right, atom);
  if (value.op === 'or') return sat(value.left, atom) || sat(value.right, atom);
  return false;
}

function assignments(names) {
  const total = 1 << names.length;
  const rows = [];
  for (let mask = 0; mask < total; mask++) {
    const atom = {};
    for (let i = 0; i < names.length; i++) atom[names[i]] = Boolean(mask & (1 << i));
    rows.push(atom);
  }
  return rows;
}

function freezeAtom(atom) {
  const out = {};
  for (const key of Object.keys(atom).sort()) out[key] = atom[key] === true;
  return out;
}

// One deterministic step, matching den on assert, seq and ite.
// An action does not update the atom: the next atom is quantified by the caller,
// which is the uninterpreted reading. den's eval may change state; that dependence
// is not decided here.
function behavior(term, atom) {
  if (!isObject(term)) return { kind: 'fail' };
  if (term.op === 'act') return { kind: 'step', action: String(term.name), cont: skip() };
  if (term.op === 'assert') return sat(term.test, atom) ? { kind: 'accept' } : { kind: 'fail' };
  if (term.op === 'ite') return behavior(sat(term.test, atom) ? term.then : term.else, atom);
  if (term.op === 'seq') {
    const left = behavior(term.left, atom);
    if (left.kind === 'fail') return left;
    if (left.kind === 'step') return { kind: 'step', action: left.action, cont: seq(left.cont, term.right) };
    return behavior(term.right, atom);
  }
  if (term.op === 'loop') return { kind: 'loop' };
  return { kind: 'fail' };
}

const emptyCache = new Map();

function languageEmpty(term) {
  if (containsLoop(term)) return null;
  const key = canonical(term);
  if (emptyCache.has(key)) return emptyCache.get(key);
  const names = primitives(term);
  if (names.length > MAX_PRIMS) { emptyCache.set(key, null); return null; }
  let empty = true;
  for (const atom of assignments(names)) {
    const step = behavior(term, atom);
    if (step.kind === 'accept') { empty = false; break; }
    if (step.kind === 'step') {
      const rest = languageEmpty(step.cont);
      if (rest === null) { empty = null; break; }
      if (rest === false) { empty = false; break; }
    }
  }
  emptyCache.set(key, empty);
  return empty;
}

function acceptingSuffix(term, names) {
  if (languageEmpty(term) !== false) return null;
  const used = [...new Set([...names, ...primitives(term)])].sort();
  if (used.length > MAX_PRIMS) return null;
  for (const atom of assignments(used)) {
    const step = behavior(term, atom);
    if (step.kind === 'accept') return [{ atom: freezeAtom(atom), end: 'accept' }];
    if (step.kind === 'step' && languageEmpty(step.cont) === false) {
      const rest = acceptingSuffix(step.cont, used);
      if (rest) return [{ atom: freezeAtom(atom), action: step.action }, ...rest];
    }
  }
  return null;
}

function equivalent(left, right) {
  const refused = reason => ({ equivalent: null, fragment: 'loop-free', proved: false, witness: null, reason });
  if (containsLoop(left) || containsLoop(right)) {
    return refused('A guarded loop is outside the loop-free decision procedure. W1–W3 and the uniqueness axiom are not proved in Guarded.lean.');
  }
  const names = [...new Set([...primitives(left), ...primitives(right)])].sort();
  if (names.length > MAX_PRIMS) return refused(`More than ${MAX_PRIMS} primitive tests; exact atom enumeration was refused.`);
  const seen = new Set();
  const queue = [{ x: left, y: right, path: [] }];
  while (queue.length) {
    const current = queue.shift();
    const key = `${canonical(current.x)}|${canonical(current.y)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const atom of assignments(names)) {
      const bx = behavior(current.x, atom);
      const by = behavior(current.y, atom);
      const same = bx.kind === by.kind && (bx.kind !== 'step' || bx.action === by.action);
      if (!same) {
        return {
          equivalent: false, fragment: 'loop-free', proved: false,
          witness: distinguish(atom, current.path, bx, by, names),
          reason: null
        };
      }
      if (bx.kind === 'step') {
        queue.push({ x: bx.cont, y: by.cont, path: current.path.concat([{ atom: freezeAtom(atom), action: bx.action }]) });
      }
    }
  }
  return {
    equivalent: true, fragment: 'loop-free', proved: false, witness: null, reason: null,
    note: 'Guarded-string trace equivalence. An action followed by failure is kept (S3_fails_for_traces). S3_fail_right equates that with failure only for den, and left distribution is not a rewrite (left_distrib_fails). This procedure is not a Lean theorem.'
  };
}

function witnessedStep(side, step, other, prefix, frozen, names) {
  let guardedString;
  const empty = languageEmpty(step.cont);
  if (empty === false) {
    const rest = acceptingSuffix(step.cont, names);
    guardedString = rest
      ? [...prefix, { atom: frozen, action: step.action }, ...rest]
      : [...prefix, { atom: frozen, action: step.action }];
  } else if (empty === true) {
    guardedString = [...prefix, { atom: frozen, action: step.action }, { atom: frozen, end: 'fail' }];
  } else {
    guardedString = [...prefix, { atom: frozen, action: step.action }];
  }
  return {
    in: side, notIn: side === 'left' ? 'right' : 'left', guardedString, at: frozen,
    left: side === 'left' ? step.kind : other.kind, right: side === 'right' ? step.kind : other.kind,
    leftAction: side === 'left' ? step.action : (other.action || null),
    rightAction: side === 'right' ? step.action : (other.action || null)
  };
}

function distinguish(atom, path, bx, by, names) {
  const prefix = path.map(step => ({ atom: step.atom, action: step.action }));
  const frozen = freezeAtom(atom);
  if (bx.kind === 'step' && by.kind !== 'step') return witnessedStep('left', bx, by, prefix, frozen, names);
  if (by.kind === 'step' && bx.kind !== 'step') return witnessedStep('right', by, bx, prefix, frozen, names);
  // Two different actions. The accepting-suffix path drops a step whose
  // continuation fails, which is exactly buy·fail versus other·fail. Record
  // the left action, and end:fail when that continuation accepts nothing.
  if (bx.kind === 'step' && by.kind === 'step' && bx.action !== by.action) {
    return witnessedStep('left', bx, by, prefix, frozen, names);
  }
  const finish = (side, behaviorSide) => {
    if (behaviorSide.kind === 'accept') return [...prefix, { atom: frozen, end: 'accept' }];
    if (behaviorSide.kind === 'step') {
      const rest = acceptingSuffix(behaviorSide.cont, names);
      if (rest) return [...prefix, { atom: frozen, action: behaviorSide.action }, ...rest];
    }
    return null;
  };
  const leftString = finish('left', bx);
  if (leftString && by.kind !== 'accept' && !(by.kind === 'step' && bx.kind === 'step' && bx.action === by.action)) {
    if (bx.kind === 'accept' || bx.kind === 'step') {
      return { in: 'left', notIn: 'right', guardedString: leftString, at: frozen, left: bx.kind, right: by.kind,
        leftAction: bx.action || null, rightAction: by.action || null };
    }
  }
  const rightString = finish('right', by);
  if (rightString) {
    return { in: 'right', notIn: 'left', guardedString: rightString, at: frozen, left: bx.kind, right: by.kind,
      leftAction: bx.action || null, rightAction: by.action || null };
  }
  return { in: leftString ? 'left' : null, notIn: 'right', guardedString: leftString || [...prefix, { atom: frozen, left: bx.kind, right: by.kind }],
    at: frozen, left: bx.kind, right: by.kind, leftAction: bx.action || null, rightAction: by.action || null };
}

// E(e): the test under which e accepts without performing an action.
// E(loop) is not claimed; callers pass the loop body.
function immediate(term) {
  if (!isObject(term)) return ff();
  if (term.op === 'act') return ff();
  if (term.op === 'assert') return normalizeTest(term.test);
  if (term.op === 'seq') return normalizeTest(and(immediate(term.left), immediate(term.right)));
  if (term.op === 'ite') {
    const test = normalizeTest(term.test);
    return normalizeTest(or(and(test, immediate(term.then)), and(not(test), immediate(term.else))));
  }
  if (term.op === 'loop') return null;
  return ff();
}

// Reachability is advisory (it only adds unreachable-task findings) and runs on the
// hub request path, so it is bounded: past either budget the answer is undecided,
// exactly like a loop or too many tests. Unbounded, one large contract kept the hub
// main thread busy indefinitely and the hub stopped accepting connections (2026-11-04).
const REACH_MAX_STATES = 2000;
const REACH_MAX_MS = 200;

// A search result depends only on the term, so it is kept per canonical term.
// A budget result is kept too: the same term is not searched again.
const REACH_MEMO_MAX = 256;
const reachMemo = new Map();

function reachableActions(term) {
  if (containsLoop(term)) return { decided: false, actions: [], reason: 'loop' };
  const names = primitives(term);
  if (names.length > MAX_PRIMS) return { decided: false, actions: [], reason: 'too-many-tests' };
  // Hash-consed keys: each term object's canonical form is computed once, from
  // its children's, and reused by every state that shares it. The strings equal
  // canonical(), so the search visits the same states as before.
  const keys = new WeakMap();
  const keyOf = value => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    let key = keys.get(value);
    if (key !== undefined) return key;
    key = Array.isArray(value) ? `[${value.map(keyOf).join(',')}]`
      : `{${Object.keys(value).sort().map(name => `${JSON.stringify(name)}:${keyOf(value[name])}`).join(',')}}`;
    keys.set(value, key);
    return key;
  };
  const memoKey = keyOf(term);
  let result = reachMemo.get(memoKey);
  if (result) { reachMemo.delete(memoKey); reachMemo.set(memoKey, result); }
  else {
    result = searchReachable(term, names, keyOf);
    reachMemo.set(memoKey, result);
    if (reachMemo.size > REACH_MEMO_MAX) reachMemo.delete(reachMemo.keys().next().value);
  }
  return { ...result, actions: [...result.actions] };
}

function searchReachable(term, names, keyOf) {
  const started = Date.now();
  const overBudget = states => states >= REACH_MAX_STATES || Date.now() - started > REACH_MAX_MS;
  const seen = new Set();
  const actions = new Set();
  const queue = [term];
  while (queue.length) {
    if (overBudget(seen.size)) return { decided: false, actions: [], reason: 'budget' };
    const current = queue.shift();
    const key = keyOf(current);
    if (seen.has(key)) continue;
    seen.add(key);
    let tried = 0;
    for (const atom of assignments(names)) {
      if ((++tried & 255) === 0 && overBudget(seen.size)) return { decided: false, actions: [], reason: 'budget' };
      const step = behavior(current, atom);
      if (step.kind === 'step') {
        actions.add(step.action);
        queue.push(step.cont);
      }
    }
  }
  return { decided: true, actions: [...actions].sort(), reason: null };
}

function hasCommand(check) {
  return typeof check?.command === 'string' && check.command.trim() !== '';
}

// Syntactic allowlist for one simple command. A shell command is not proved
// read-only; anything outside this list is an action followed by the recorded
// test. Chained and compound commands are actions: `;`, `&`, `|`, `&&`, `||`,
// newlines, command substitution `$(` and backticks, parentheses, and
// redirections. LEANBENCH-FOR-CONTRACTS.md section 3 records that there is no
// decidability oracle for arbitrary shell checks.
function commandIsReadOnly(command) {
  if (typeof command !== 'string') return false;
  const text = command.trim();
  if (!text || /[;&|<>`$()\n\r]/.test(text)) return false;
  if (/\b(?:rm|mv|cp|tee|mkdir|touch|install|dd|sed|perl|python\d*|node|npm|npx|sh|bash|chmod|chown|ln|curl|wget|ssh|scp|rsync)\b/i.test(text)) return false;
  if (/\bgit\s+(?:add|commit|push|reset|checkout|clean|rebase|merge)\b/i.test(text)) return false;
  return /^(?:true|false|test|\[|grep|head|cat|wc|stat|git(?:\s+(?:status|rev-parse|diff|log|show))+)\b/i.test(text);
}

function classifyCommand(check) {
  if (!hasCommand(check)) return { readOnly: true, model: 'test', reason: 'no-command' };
  if (commandIsReadOnly(check.command)) return { readOnly: true, model: 'test', reason: 'read-only-command' };
  return { readOnly: false, model: 'action-then-test', reason: 'command-may-write' };
}

function prohibits(sentence) {
  return /\b(?:never|do not|don't|cannot|can't|must not|\bno\b)\b/i.test(sentence);
}

function sentencesOf(text) {
  return String(text).split(/(?<=[.?!])\s+/).map(sentence => sentence.trim()).filter(Boolean);
}

// Candidate actions that could discharge "a verified route for every remaining file".
// A rule excludes an action only when one of its sentences says so. This calculus
// is unproved: it is not a GKAT theorem and it is not a decision procedure for English.
const ROUTE_ACTIONS = Object.freeze([
  { id: 'drive', test: sentence => prohibits(sentence) && /\bdrive\b/i.test(sentence) && /\b(?:place|put|copy|upload|\bon\b|\bto\b)\b/i.test(sentence) },
  { id: 'desktop', test: sentence => prohibits(sentence) && /\bdesktop\b/i.test(sentence) },
  { id: 'new-destination', test: sentence => (prohibits(sentence) && /\b(?:expand(?:ing)? storage destinations|additional destination|new destination)\b/i.test(sentence))
      || (prohibits(sentence) && /\bdestination\b/i.test(sentence) && /\b(?:additional|expand)\b/i.test(sentence)) },
  { id: 'disk-floor', test: sentence => /\bweaken\s+floors?\b/i.test(sentence)
      || /\b(?:unchanged|fixed|preserved)\s+(?:disk\s+)?floors?\b/i.test(sentence)
      || /\b(?:preserve|preserved|respect)\s+(?:the\s+|existing\s+|root-)?floors?\b/i.test(sentence) }
]);

const RULE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function requiresUniversalRoute(text) {
  const everyFile = /\b(?:every|all)\b[^.]{0,120}\b(?:files?|members?|paths?)\b/i.test(text);
  const unresolved = /\bno unresolved paths?\b/i.test(text);
  const route = /\b(?:routes?|destinations?|coverage)\b/i.test(text);
  return (everyFile || unresolved) && route;
}

// The rule keeps a residue the worker is not allowed to clear.
const RESIDUE_STAYS = /unresolved rows stay preserved|\bstays held\b|\bstay held\b|\bkeep it held\b/i;
// The check requires that residue to be gone, or a measured deletion the staying container blocks.
const CLEARANCE = /no unresolved paths?|at least\s+\d+(?:\.\d+)?\s*GB/i;

function residueAgainstCheck(rules, tasks) {
  const hits = [];
  for (const [id, ruleText] of Object.entries(rules)) {
    if (typeof ruleText !== 'string') continue;
    for (const sentence of sentencesOf(ruleText)) {
      if (RESIDUE_STAYS.test(sentence) && !hits.some(row => row.id === id)) hits.push({ id, sentence: sentence.trim() });
    }
  }
  if (!hits.length) return [];
  const keys = hits.map(row => row.id).sort();
  const quote = hits[0].sentence.length > 180 ? `${hits[0].sentence.slice(0, 177)}...` : hits[0].sentence;
  const found = [];
  for (const task of tasks) {
    for (const check of task.checks) {
      if (!CLEARANCE.test(`${check.description || ''} ${task.done || ''}`)) continue;
      found.push({
        code: 'unsatisfiable-completion', ref: String(check.id), check: String(check.id), task: task.requirementId,
        rules: keys, proved: false, calculus: 'residue-against-check',
        message: `Completion check ${check.id} cannot be made true: rules ${keys.join(', ')} keep a residue ("${quote}") while the check requires it cleared.`
      });
    }
  }
  return found;
}

function takeRule(rules, id, text) {
  if (typeof id !== 'string' || typeof text !== 'string' || !text.trim() || !RULE_ID.test(id)) return;
  rules[id] = text;
}

function mergedRuleText(source, composed) {
  const rules = {};
  if (isObject(source.rules)) for (const [id, text] of Object.entries(source.rules)) takeRule(rules, id, text);
  if (isObject(composed?.rules)) for (const [id, text] of Object.entries(composed.rules)) takeRule(rules, id, text);
  if (Array.isArray(source.amendments)) {
    for (const amendment of source.amendments) {
      const patch = amendment?.patch?.rules;
      if (!isObject(patch)) continue;
      for (const [id, text] of Object.entries(patch)) takeRule(rules, id, text);
    }
  }
  return rules;
}

function routeExclusions(rules) {
  const excluded = ROUTE_ACTIONS.map(action => ({ action: action.id, rules: [] }));
  for (const [id, text] of Object.entries(rules)) {
    for (const sentence of sentencesOf(text)) {
      ROUTE_ACTIONS.forEach((action, index) => {
        if (action.test(sentence) && !excluded[index].rules.includes(id)) excluded[index].rules.push(id);
      });
    }
  }
  for (const row of excluded) row.rules.sort();
  return excluded;
}

// An empty covers list is the author saying the check covers no requirement.
// Omitting covers leaves the recorded boolean as a guard of acceptance.
function declaredGuard(check) {
  return !(Array.isArray(check?.covers) && check.covers.length === 0);
}

function taskAction(id) { return `task:${id}`; }

function compileCheck(check, { guard, namespace }) {
  const classification = classifyCommand(check);
  const parts = [];
  let recorded = null;
  if (!classification.readOnly && hasCommand(check)) parts.push(act(`check:${namespace}:${check.id}`));
  if (guard) {
    recorded = prim(`recorded:${namespace}:${check.id}`);
    parts.push(assert(recorded));
  }
  return { term: parts.length ? seqAll(parts) : skip(), recorded, ran: hasCommand(check) && !classification.readOnly, guard, ...classification };
}

function referencedBundles(compose) {
  const ids = new Set();
  const walk = ref => {
    if (!isObject(ref)) return;
    if (typeof ref.use === 'string') ids.add(ref.use);
    if (isObject(ref.slots)) for (const child of Object.values(ref.slots)) walk(child);
  };
  for (const ref of Array.isArray(compose) ? compose : []) walk(ref);
  return ids;
}

function pushFinding(findings, finding) {
  const key = `${finding.code}\u0000${finding.ref || ''}`;
  if (findings.some(row => `${row.code}\u0000${row.ref || ''}` === key)) return;
  findings.push(finding);
}

// A guarded-choice finding is for an alternative the contract still leaves open
// ("either", "or", "whichever", "you decide", "your choice"). A concrete
// intention ("use the README table") is a decision, not an unguarded choice.
function openAlternative(value) {
  return /\b(?:either|or|whichever|you decide|your choice)\b/i.test(String(value || ''));
}

function compile(contract) {
  const source = isObject(contract) ? contract : {};
  const findings = [];
  const recorded = [];
  const parts = [];
  const checkModels = [];
  let status = 'compiled';
  let composed = null;
  if (source.compose !== undefined) {
    composed = catalogLib.compileContract({ catalog: source.catalog, compose: source.compose });
    if (composed.status !== 'compiled') {
      status = 'invalid';
      pushFinding(findings, { code: 'composition-invalid', ref: 'compose',
        message: `The composition does not compile: ${(composed.problems || []).map(item => item.message).join(' ')}` });
    }
  }
  const tasks = composed?.status === 'compiled' ? composed.tasks : [];
  for (const task of tasks) {
    parts.push(act(taskAction(task.requirementId)));
    if (!task.checks.length) {
      pushFinding(findings, { code: 'completion-no-test', ref: task.requirementId,
        message: `Task ${task.bundleId} (${task.requirementId}) has no completion test. Its work is only an action.` });
    }
    for (const check of task.checks) {
      const compiled = compileCheck(check, { guard: true, namespace: 'task' });
      parts.push(compiled.term);
      if (compiled.recorded) recorded.push(compiled.recorded);
      checkModels.push({ id: String(check.id), namespace: 'task', model: compiled.model, readOnly: compiled.readOnly, reason: compiled.reason });
    }
    for (const intention of task.intentions || []) {
      if (!openAlternative(`${intention.about || ''} ${intention.intent || ''}`)) continue;
      pushFinding(findings, { code: 'choice-without-guard', ref: intention.id, task: task.requirementId,
        message: `Intention ${intention.id} on ${task.requirementId} is a choice with no guard test, so it is not a guarded choice e +_b f.` });
    }
  }
  if (composed?.status === 'compiled') {
    const used = referencedBundles(source.compose);
    for (const bundle of Array.isArray(source.catalog) ? source.catalog : []) {
      if (!isObject(bundle) || bundle.semantics?.kind !== 'task') continue;
      if (used.has(bundle.id) || tasks.some(task => task.bundleId === bundle.id)) continue;
      pushFinding(findings, { code: 'unreachable-task', ref: bundle.id,
        message: `Task ${bundle.id} is in the catalog and on no path of the composed term.` });
    }
    for (const row of composed.variance || []) {
      const allowed = Array.isArray(row.allowed) ? row.allowed.join(' ') : row.allowed || '';
      if (!openAlternative(`${row.choice || ''} ${allowed}`)) continue;
      pushFinding(findings, { code: 'choice-without-guard', ref: row.id,
        message: `Choice ${row.id} allows ${(row.allowed || []).length} values and has no guard test, so it is not e +_b f.` });
    }
  }
  const excluded = routeExclusions(mergedRuleText(source, composed));
  const admissible = excluded.filter(row => row.rules.length === 0).map(row => row.action);
  if (admissible.length === 0 && excluded.some(row => row.rules.length > 0)) {
    const keys = [...new Set(excluded.flatMap(row => row.rules))].sort();
    for (const task of tasks) {
      for (const check of task.checks) {
        if (!requiresUniversalRoute(`${check.description || ''} ${task.done || ''}`)) continue;
        pushFinding(findings, {
          code: 'unsatisfiable-completion', ref: String(check.id), check: String(check.id), task: task.requirementId,
          rules: keys, excluded, admissible: [], proved: false, calculus: 'syntactic-route-exclusion',
          message: `Completion check ${check.id} cannot be made true: rules ${keys.join(', ')} exclude every admissible route action (drive, desktop, new-destination, disk-floor).`
        });
      }
    }
  }
  // A rule that keeps a residue (unresolved rows stay preserved, a refused row
  // stays held) against a check that requires that residue gone. Pushed after
  // the route exclusion so the same check keeps the route finding.
  for (const finding of residueAgainstCheck(mergedRuleText(source, composed), tasks)) pushFinding(findings, finding);
  for (const row of Array.isArray(source.variance) ? source.variance : []) {
    if (!isObject(row) || row.id === undefined) continue;
    const allowed = Array.isArray(row.allowed) ? row.allowed.join(' ') : row.allowed || '';
    if (!openAlternative(`${row.choice || ''} ${allowed}`)) continue;
    pushFinding(findings, { code: 'choice-without-guard', ref: String(row.id),
      message: `Variance ${row.id} is a choice with no guard test, so it is not e +_b f.` });
  }
  const wide = [];
  if (composed?.status === 'compiled') for (const check of composed.checks) wide.push({ check, namespace: 'snippet' });
  for (const check of Array.isArray(source.checks) ? source.checks : []) {
    if (isObject(check) && check.id !== undefined) wide.push({ check, namespace: 'contract' });
  }
  for (const { check, namespace } of wide) {
    const guard = declaredGuard(check);
    const compiled = compileCheck(check, { guard, namespace });
    parts.push(compiled.term);
    if (compiled.recorded) recorded.push(compiled.recorded);
    checkModels.push({ id: String(check.id), namespace, model: compiled.model, readOnly: compiled.readOnly, reason: compiled.reason });
    if (!guard) {
      const shape = compiled.readOnly ? 'a read-only test that guards nothing' : 'an action with no test guarding acceptance or a later branch';
      pushFinding(findings, { code: 'contract-check-guards-nothing', ref: String(check.id),
        message: `Contract-wide check ${check.id} declares empty covers. It is ${shape}.` });
    }
  }
  const body = seqAll(parts);
  const reach = reachableActions(body);
  if (reach.decided) {
    for (const name of actionNames(body)) {
      if (!name.startsWith('task:')) continue;
      if (!reach.actions.includes(name)) {
        pushFinding(findings, { code: 'unreachable-task', ref: name.slice('task:'.length),
          message: `Task action ${name} is on no guarded path of the loop-free term.` });
      }
    }
  }
  const productivity = productivityOf(body, recorded);
  if (productivity.status === 'fails') {
    pushFinding(findings, { code: 'rework-not-productive', ref: 'rework',
      message: 'The rework body can accept without an action, so E(body) ≡ 0 does not hold. The guarded loop is reported with that side condition false; it is not assumed.',
      immediateTermination: productivity.immediateTermination });
  }
  const term = productivity.status === 'not-applicable' ? body : seq(body, loop(not(conjoin(recorded)), body));
  return {
    schema: SCHEMA, status, fragment: 'loop-free-plus-rework-loop',
    term, normalForm: normalize(term), body, normalBody: normalize(body),
    productivity, findings, checkModels, reachability: reach.decided ? 'decided' : reach.reason,
    actions: actionNames(body), tests: primitives(body),
    proved: false
  };
}

function productivityOf(body, recorded) {
  const note = 'W3\'s side condition E(body) ≡ 0 is language-model only (Smolka et al., POPL 2020, §9). Guarded.lean proves no while law. The condition is computed and reported, not assumed.';
  if (!recorded.length) {
    return { status: 'not-applicable', sideCondition: 'E(body) ≡ 0', holds: null, proved: false,
      immediateTermination: null, reason: 'No recorded check test, so a failed-check rework loop is not in the term.', note };
  }
  const immediateTermination = immediate(body);
  const holds = immediateTermination?.op === 'ff';
  return { status: holds ? 'holds' : 'fails', sideCondition: 'E(body) ≡ 0', holds, proved: false, immediateTermination, reason: null, note };
}

function loopFreeBody(term) {
  if (!isObject(term)) return null;
  if (!containsLoop(term)) return term;
  if (term.op === 'seq' && term.right?.op === 'loop' && canonical(term.left) === canonical(term.right.body)) return term.left;
  return null;
}

function compareContracts(before, after) {
  const left = compile(before);
  const right = compile(after);
  const unsatisfiable = right.findings.filter(row => row.code === 'unsatisfiable-completion');
  const leftBody = loopFreeBody(left.term);
  const rightBody = loopFreeBody(right.term);
  if (!leftBody || !rightBody) {
    return { equivalent: null, witness: null, scope: 'loop-free contract body', proved: false,
      reason: 'The rework loop could not be removed without a loop law. Loop equivalence is unproved.',
      productivity: { before: left.productivity, after: right.productivity }, unsatisfiable };
  }
  const decision = equivalent(leftBody, rightBody);
  return {
    equivalent: decision.equivalent, witness: decision.witness, scope: 'loop-free contract body',
    proved: false, reason: decision.reason, fragment: decision.fragment,
    productivity: { before: left.productivity, after: right.productivity }, unsatisfiable,
    note: 'Amend preview compares the loop-free bodies. Rules are not GKAT operators, so a rule-only change can leave the terms equivalent. An empty admissible route set is reported in unsatisfiable; that calculus is not a proved equivalence.'
  };
}

function reviewSection(contract, previous) {
  const compiled = compile(contract);
  const amend = previous === undefined ? { status: 'not-a-preview' } : compareContracts(previous, contract);
  return { ...compiled, amend };
}

function findingsFromTerm(term, tasks = []) {
  const findings = [];
  const body = loopFreeBody(term) || (containsLoop(term) ? null : term);
  const names = new Set(actionNames(body || {}).filter(name => name.startsWith('task:')));
  for (const task of tasks) names.add(taskAction(task.id || task.requirementId || task));
  if (body) {
    const reach = reachableActions(body);
    if (reach.decided) for (const name of names) {
      if (!reach.actions.includes(name)) {
        findings.push({ code: 'unreachable-task', ref: name.slice('task:'.length),
          message: `Task action ${name} is on no guarded path of the loop-free term.` });
      }
    }
  }
  const subject = body || term;
  if (isObject(term) && term.op === 'loop') {
    const immediateTermination = immediate(term.body);
    if (immediateTermination?.op !== 'ff') {
      findings.push({ code: 'rework-not-productive', ref: 'rework', immediateTermination,
        message: 'The guarded loop body can accept without an action. E(body) ≡ 0 does not hold.' });
    }
  } else if (subject && containsLoop(term)) {
    const loopNode = term.op === 'seq' ? term.right : null;
    if (loopNode?.op === 'loop') {
      const immediateTermination = immediate(loopNode.body);
      if (immediateTermination?.op !== 'ff') {
        findings.push({ code: 'rework-not-productive', ref: 'rework', immediateTermination,
          message: 'The guarded loop body can accept without an action. E(body) ≡ 0 does not hold.' });
      }
    }
  }
  return findings;
}

module.exports = Object.freeze({
  SCHEMA, MAX_PRIMS, tt, ff, prim, not, and, or, act, assert, seq, ite, loop, skip, fail,
  canonical, normalize, normalizeTest, sat, immediate, equivalent, reachableActions, languageEmpty,
  compile, compareContracts, reviewSection, findingsFromTerm, loopFreeBody, primitives, actionNames
});

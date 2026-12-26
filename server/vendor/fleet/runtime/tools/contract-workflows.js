#!/usr/bin/env node
'use strict';

// Parameterized Fleet contract & V6 graph workflow generators.
// Covers the 5 core archetypes observed across 87.6% of Live TEHarness contracts
// (and 98% of research/desktop contracts), outputting preflight-ready,
// openPoints=0 contracts and DAGs with composable rule packs and built-in checks.
//
// CLI:
//   node contract-workflows.js --list
//   node contract-workflows.js --workflow audit-reconcile --params '{"folder":"/path","subject":"billing API"}' [--preflight]

const fs = require('node:fs');
const { compileCompactContract, preflightContract, preflightGraph } = require('./contract-preflight');

function reqStr(params, key) {
  const v = params?.[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new Error(`workflow parameter "${key}" must be a non-empty string`);
  }
  return v.trim();
}

function optStr(params, key, fallback = '') {
  const v = params?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : fallback;
}

function makeScope(folder, prompt, access = 'read-write') {
  return { mode: 'folder', access, folder, prompt };
}

function makeInputs(list) {
  if (!Array.isArray(list) || !list.length) return undefined;
  return list.map((item, i) => (
    typeof item === 'string'
      ? { id: `input-${i + 1}`, reference: item }
      : { id: item.id || `input-${i + 1}`, reference: item.reference || item.path }
  ));
}

function makeTaskAtom(id, text, done, checks, intentions = []) {
  return {
    id,
    version: '1',
    kind: 'atom',
    role: 'task',
    text,
    semantics: {
      kind: 'task',
      completion: { done, checks },
      ...(intentions.length ? { intention: intentions } : {}),
    },
  };
}

/**
 * 1. audit-reconcile (57.2% of Live TEHarness contracts, 91.0% of research contracts)
 */
function buildAuditReconcile(params = {}) {
  const folder = reqStr(params, 'folder');
  const subject = reqStr(params, 'subject');
  const receiptPath = optStr(params, 'receiptPath', 'result.json');
  const reportPath = optStr(params, 'reportPath', 'REPORT.md');
  const requiredKeys = optStr(params, 'requiredKeys', 'area,outcomes');
  const mode = optStr(params, 'mode', 'contract');
  const inputs = makeInputs(params.inputs);
  const scopePaths = optStr(params, 'scopePaths', '');
  const extraChecks = Array.isArray(params.checks) ? params.checks : [];

  const compose = [
    { use: 'receipt-json', params: { path: receiptPath, maxBytes: Number(params.maxBytes) || 3072, requiredKeys, requirePassed: 'true' } },
    { use: 'file-min-bytes', params: { path: reportPath, minBytes: Number(params.minReportBytes) || 64 } },
    { use: 'no-secrets' },
  ];
  if (scopePaths) {
    compose.push(params.nonGitScope
      ? { use: 'non-git-scope-only', params: { paths: scopePaths, baseline: optStr(params, 'baseline', '.fleet-scope-baseline.json') } }
      : { use: 'scope-only', params: { paths: scopePaths } });
  }

  const baseContract = compileCompactContract({
    objective: `The audit lane needs evidence-bound reconciliation for ${subject}, recorded in ${reportPath} and ${receiptPath}.`,
    scope: makeScope(folder, `Inspect and reconcile ${subject} within ${folder}; write findings to ${reportPath} and structured receipt ${receiptPath}.`),
    ...(inputs ? { inputs } : {}),
    outputs: [
      { id: 'receipt', path: receiptPath, description: `Structured JSON receipt (<=3072 bytes) for ${subject}.` },
      { id: 'report', path: reportPath, description: `Evidence-bound audit report for ${subject}.` },
    ],
    rulesPacks: ['pack-base-safety', 'pack-single-writer'],
    compose,
    ...(extraChecks.length ? { checks: extraChecks } : {}),
  }, { defaults: params.defaults }).contract;

  if (mode !== 'graph') return { kind: 'contract', workflow: 'audit-reconcile', contract: baseContract };

  const discoverReceipt = optStr(params, 'discoverReceipt', 'inventory.json');
  const discoverContract = compileCompactContract({
    objective: `The audit lane needs an observed inventory snapshot for ${subject} in ${discoverReceipt}.`,
    scope: makeScope(folder, `Collect factual inventory for ${subject} into ${discoverReceipt}.`),
    ...(inputs ? { inputs } : {}),
    outputs: [{ id: 'inventory', path: discoverReceipt, description: `Factual inventory JSON for ${subject}.` }],
    rulesPacks: ['pack-base-safety', 'pack-single-writer'],
    compose: [
      { use: 'receipt-json', params: { path: discoverReceipt, maxBytes: 3072, requiredKeys: 'area,outcomes', requirePassed: 'true' } },
      { use: 'no-secrets' },
    ],
  }, { defaults: params.defaults }).contract;

  return {
    kind: 'graph',
    workflow: 'audit-reconcile',
    graph: {
      maxConcurrent: Number(params.maxConcurrent) || 2,
      nodes: [
        { id: 'discover', dependsOn: [], contract: discoverContract },
        { id: 'verify', dependsOn: ['discover'], contract: baseContract },
      ],
      finalGuards: [{ nodeId: 'verify', checkIds: ['receipt-json', 'file-min-bytes', 'no-secrets'] }],
    },
  };
}

/**
 * 2. bugfix-regression (12.0% of Live TEHarness contracts)
 */
function buildBugfixRegression(params = {}) {
  const folder = reqStr(params, 'folder');
  const subject = reqStr(params, 'subject');
  const controlCmd = reqStr(params, 'controlCommand');
  const candidateCmd = reqStr(params, 'candidateCommand');
  const receiptPath = optStr(params, 'receiptPath', 'result.json');
  const rollbackPath = optStr(params, 'rollbackPath', 'rollback.sh');
  const mode = optStr(params, 'mode', 'contract');
  const inputs = makeInputs(params.inputs);
  const scopePaths = optStr(params, 'scopePaths', '');

  const compose = [
    { use: 'regression-pair', params: { control: controlCmd, candidate: candidateCmd } },
    { use: 'receipt-json', params: { path: receiptPath, maxBytes: 3072, requiredKeys: 'area,outcomes', requirePassed: 'true' } },
    { use: 'file-exists', params: { path: rollbackPath } },
    { use: 'no-secrets' },
  ];
  if (scopePaths) {
    compose.push(params.nonGitScope
      ? { use: 'non-git-scope-only', params: { paths: scopePaths, baseline: optStr(params, 'baseline', '.fleet-scope-baseline.json') } }
      : { use: 'scope-only', params: { paths: scopePaths } });
  }

  const fixContract = compileCompactContract({
    objective: `The repair lane needs a verified root-cause fix for ${subject} with regression proof, ${rollbackPath}, and ${receiptPath}.`,
    scope: makeScope(folder, `Repair ${subject} in ${folder} with a regression control, rollback script ${rollbackPath}, and receipt ${receiptPath}.`),
    ...(inputs ? { inputs } : {}),
    outputs: [
      { id: 'receipt', path: receiptPath, description: `Regression-verified fix receipt for ${subject}.` },
      { id: 'rollback', path: rollbackPath, description: `Executable rollback script for ${subject}.` },
    ],
    rulesPacks: ['pack-base-safety', 'pack-single-writer', 'pack-test-isolation'],
    compose,
  }, { defaults: params.defaults }).contract;

  if (mode !== 'graph') return { kind: 'contract', workflow: 'bugfix-regression', contract: fixContract };

  const reproReceipt = 'repro.json';
  const reproContract = compileCompactContract({
    objective: `The repair lane needs a reproducible failing control for ${subject} recorded in ${reproReceipt}.`,
    scope: makeScope(folder, `Build and verify the baseline reproducer for ${subject} in ${folder}.`),
    ...(inputs ? { inputs } : {}),
    outputs: [{ id: 'repro', path: reproReceipt, description: `Baseline reproduction receipt for ${subject}.` }],
    rulesPacks: ['pack-base-safety', 'pack-test-isolation'],
    compose: [
      { use: 'receipt-json', params: { path: reproReceipt, maxBytes: 3072, requiredKeys: 'area,outcomes', requirePassed: 'true' } },
      { use: 'no-secrets' },
    ],
  }, { defaults: params.defaults }).contract;

  return {
    kind: 'graph',
    workflow: 'bugfix-regression',
    graph: {
      maxConcurrent: Number(params.maxConcurrent) || 2,
      nodes: [
        { id: 'reproduce', dependsOn: [], contract: reproContract },
        { id: 'patch-and-verify', dependsOn: ['reproduce'], contract: fixContract },
      ],
      finalGuards: [{ nodeId: 'patch-and-verify', checkIds: ['regression-pair', 'receipt-json', 'file-exists', 'no-secrets'] }],
    },
  };
}

/**
 * 3. guarded-release (12.2% of Live TEHarness contracts)
 */
function buildGuardedRelease(params = {}) {
  const folder = reqStr(params, 'folder');
  const subject = reqStr(params, 'subject');
  const testCommand = reqStr(params, 'testCommand');
  const receiptPath = optStr(params, 'receiptPath', 'STAGE-REPORT.json');
  const rollbackPath = optStr(params, 'rollbackPath', 'rollback.sh');
  const healthUrl = optStr(params, 'healthUrl', '');
  const healthContains = optStr(params, 'healthContains', '');
  const mode = optStr(params, 'mode', 'contract');
  const inputs = makeInputs(params.inputs);

  const compose = [
    { use: 'tests-pass', params: { runner: testCommand } },
    { use: 'receipt-json', params: { path: receiptPath, maxBytes: 3072, requiredKeys: 'area,outcomes', requirePassed: 'true' } },
    { use: 'file-exists', params: { path: rollbackPath } },
    { use: 'no-secrets' },
  ];
  if (healthUrl) {
    compose.push({ use: 'http-health', params: { url: healthUrl, status: Number(params.healthStatus) || 200, contains: healthContains } });
  }

  const releaseContract = compileCompactContract({
    objective: `The release lane needs a qualified, rollback-ready candidate for ${subject} with ${rollbackPath} and ${receiptPath}.`,
    scope: makeScope(folder, `Stage, qualify, and verify ${subject} in ${folder} with rollback ${rollbackPath} and receipt ${receiptPath}.`),
    ...(inputs ? { inputs } : {}),
    outputs: [
      { id: 'stage-report', path: receiptPath, description: `Qualification and release receipt for ${subject}.` },
      { id: 'rollback', path: rollbackPath, description: `Verified rollback script (mode 0700) for ${subject}.` },
    ],
    rulesPacks: ['pack-base-safety', 'pack-single-writer', 'pack-guarded-release', 'pack-test-isolation'],
    compose,
  }, { defaults: params.defaults }).contract;

  if (mode !== 'graph') return { kind: 'contract', workflow: 'guarded-release', contract: releaseContract };

  const stageContract = compileCompactContract({
    objective: `The release lane needs staged build artifacts and test verification for ${subject} in stage.json.`,
    scope: makeScope(folder, `Build and run offline qualification tests for ${subject} inside ${folder}.`),
    ...(inputs ? { inputs } : {}),
    outputs: [{ id: 'stage', path: 'stage.json', description: `Staged build receipt for ${subject}.` }],
    rulesPacks: ['pack-base-safety', 'pack-single-writer', 'pack-guarded-release', 'pack-test-isolation'],
    compose: [
      { use: 'tests-pass', params: { runner: testCommand } },
      { use: 'receipt-json', params: { path: 'stage.json', maxBytes: 3072, requiredKeys: 'area,outcomes', requirePassed: 'true' } },
      { use: 'no-secrets' },
    ],
  }, { defaults: params.defaults }).contract;

  const finalCheckIds = ['tests-pass', 'receipt-json', 'file-exists', 'no-secrets', ...(healthUrl ? ['http-health'] : [])];
  return {
    kind: 'graph',
    workflow: 'guarded-release',
    graph: {
      maxConcurrent: Number(params.maxConcurrent) || 2,
      nodes: [
        { id: 'stage-qualify', dependsOn: [], contract: stageContract },
        { id: 'verify-release', dependsOn: ['stage-qualify'], contract: releaseContract },
      ],
      finalGuards: [{ nodeId: 'verify-release', checkIds: finalCheckIds }],
    },
  };
}

/**
 * 4. web-feature (5.7% of Live TEHarness contracts)
 */
function buildWebFeature(params = {}) {
  const folder = reqStr(params, 'folder');
  const subject = reqStr(params, 'subject');
  const testCommand = reqStr(params, 'testCommand');
  const receiptPath = optStr(params, 'receiptPath', 'result.json');
  const healthUrl = optStr(params, 'healthUrl', '');
  const healthContains = optStr(params, 'healthContains', '');
  const inputs = makeInputs(params.inputs);

  const compose = [
    { use: 'tests-pass', params: { runner: testCommand } },
    { use: 'receipt-json', params: { path: receiptPath, maxBytes: 3072, requiredKeys: 'area,outcomes', requirePassed: 'true' } },
    { use: 'no-secrets' },
  ];
  if (healthUrl) {
    compose.push({ use: 'http-health', params: { url: healthUrl, status: Number(params.healthStatus) || 200, contains: healthContains } });
  }

  const contract = compileCompactContract({
    objective: `The web lane needs a verified implementation for ${subject} with automated checks and ${receiptPath}.`,
    scope: makeScope(folder, `Build and verify ${subject} in ${folder}; emit ${receiptPath}.`),
    ...(inputs ? { inputs } : {}),
    outputs: [{ id: 'receipt', path: receiptPath, description: `Web verification receipt for ${subject}.` }],
    rulesPacks: ['pack-base-safety', 'pack-single-writer', 'pack-test-isolation'],
    compose,
  }, { defaults: params.defaults }).contract;

  return { kind: 'contract', workflow: 'web-feature', contract };
}

/**
 * 5. research-experiment (3.3% of Live TEHarness contracts; core research/benchmark/Lean lanes)
 */
function buildResearchExperiment(params = {}) {
  const folder = reqStr(params, 'folder');
  const subject = reqStr(params, 'subject');
  const experimentCommand = reqStr(params, 'experimentCommand');
  const receiptPath = optStr(params, 'receiptPath', 'result.json');
  const reportPath = optStr(params, 'reportPath', 'REPORT.md');
  const readOnly = params.readOnly !== false;
  const inputs = makeInputs(params.inputs);

  const rulesPacks = ['pack-base-safety', ...(readOnly ? ['pack-research-readonly'] : ['pack-single-writer']), 'pack-test-isolation'];
  const contract = compileCompactContract({
    objective: `The research lane needs reproducible measurements for ${subject} recorded in ${reportPath} and ${receiptPath}.`,
    scope: makeScope(folder, `Run bounded experiment for ${subject} inside ${folder}; record findings in ${reportPath} and ${receiptPath}.`),
    ...(inputs ? { inputs } : {}),
    outputs: [
      { id: 'receipt', path: receiptPath, description: `Metrics receipt JSON for ${subject}.` },
      { id: 'report', path: reportPath, description: `Evidence-bound research report for ${subject}.` },
    ],
    rulesPacks,
    compose: [
      { use: 'tests-pass', params: { runner: experimentCommand } },
      { use: 'receipt-json', params: { path: receiptPath, maxBytes: 3072, requiredKeys: 'area,outcomes', requirePassed: 'true' } },
      { use: 'file-min-bytes', params: { path: reportPath, minBytes: Number(params.minReportBytes) || 64 } },
      { use: 'no-secrets' },
    ],
  }, { defaults: params.defaults }).contract;

  return { kind: 'contract', workflow: 'research-experiment', contract };
}

const WORKFLOWS = Object.freeze({
  'audit-reconcile': {
    description: 'Verification, audit, or reconciliation lane with JSON receipt and evidence report (contract or 2-node graph).',
    requiredParams: ['folder', 'subject'],
    build: buildAuditReconcile,
  },
  'bugfix-regression': {
    description: 'Root-cause repair with regression-pair (control fails, candidate passes), rollback script, and receipt.',
    requiredParams: ['folder', 'subject', 'controlCommand', 'candidateCommand'],
    build: buildBugfixRegression,
  },
  'guarded-release': {
    description: 'Staged qualification, rollback script, guarded release rules, and optional live HTTP health probe.',
    requiredParams: ['folder', 'subject', 'testCommand'],
    build: buildGuardedRelease,
  },
  'web-feature': {
    description: 'Web or UI feature build with test runner, optional live HTTP probe, and structured receipt.',
    requiredParams: ['folder', 'subject', 'testCommand'],
    build: buildWebFeature,
  },
  'research-experiment': {
    description: 'Bounded research/benchmark experiment with honest-verdict rules, metrics receipt, and report.',
    requiredParams: ['folder', 'subject', 'experimentCommand'],
    build: buildResearchExperiment,
  },
});

function generateWorkflow(name, params = {}, options = {}) {
  const entry = WORKFLOWS[name];
  if (!entry) {
    throw new Error(`Unknown workflow "${name}". Available: ${Object.keys(WORKFLOWS).join(', ')}`);
  }
  const built = entry.build(params);
  if (options.preflight) {
    const checkOpts = { checkFilesystem: options.checkFilesystem !== false, allowMissingFolder: options.allowMissingFolder === true };
    const pf = built.kind === 'graph'
      ? preflightGraph(built.graph, checkOpts)
      : preflightContract(built.contract, checkOpts);
    return { ...built, preflight: pf };
  }
  return built;
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function main(argv) {
  if (argv.includes('--list')) {
    const rows = Object.entries(WORKFLOWS).map(([id, w]) => ({ id, description: w.description, requiredParams: w.requiredParams }));
    process.stdout.write(`${JSON.stringify({ workflows: rows }, null, 2)}\n`);
    process.exit(0);
  }
  const wf = flagValue(argv, '--workflow');
  const paramsRaw = flagValue(argv, '--params');
  const paramsFile = flagValue(argv, '--params-file');
  const params = paramsFile ? JSON.parse(fs.readFileSync(paramsFile, 'utf8')) : paramsRaw ? JSON.parse(paramsRaw) : {};
  const runPf = argv.includes('--preflight');
  const out = generateWorkflow(wf, params, { preflight: runPf });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  if (runPf && !out.preflight.ok) process.exit(2);
  process.exit(0);
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = Object.freeze({
  WORKFLOWS,
  generateWorkflow,
  buildAuditReconcile,
  buildBugfixRegression,
  buildGuardedRelease,
  buildWebFeature,
  buildResearchExperiment,
  makeTaskAtom,
});

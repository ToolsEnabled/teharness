/**
 * fleet-teci-router.mjs — Fleet Quota-Saver Contract Splitting & Global-n TECI Sub-Task Router.
 *
 * Bridges TEHarness's open f(x) contract classifier (`fx-contract.mjs`), safe local workspace
 * assist packaging (`teci-workspace-assist.mjs`), bundled Fleet V6 quota-saver splitter
 * (`fleet-v6-teci-split.js`), and the shared hub TECI node budget (`fleet-hub-budget.js`).
 *
 * Core invariants:
 *   1. Global `n` (`teciNodes`) caps ONLY concurrent TECI agents/nodes — NEVER caps frontier workers.
 *   2. When TECI API is OFF, effective `n` is 0n and ZERO sub-tasks route to TECI.
 *   3. High-stakes (secrets, auth, billing, deploy, production, destructive, patent), multi-file writes,
 *      architecture/design synthesis, and external side-effects stay strictly fail-closed on frontier.
 *   4. Every TECI-routed sub-task validates its reply via `checkHostedAnswer()` + optional checks and
 *      automatically falls back fail-closed to frontier if TECI abstains, errors, or fails checks.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';

import * as fxContract from './fx-contract.mjs';
import * as workspaceAssist from './teci-workspace-assist.mjs';
import { scrubSecrets } from './safety-guard.mjs';

const require = createRequire(import.meta.url);
const fleetSplit = require('../vendor/fleet/runtime/src/lib/fleet-v6-teci-split.js');

function normalizePreset(raw) {
  const s = String(raw || 'auto').trim().toLowerCase();
  if (s === 'off' || s === 'disabled' || s === 'none') return 'off';
  if (s === 'quota-saver' || s === 'quota_saver' || s === 'saver') return 'saver';
  if (s === 'frontier' || s === 'max-frontier') return 'frontier';
  return 'auto';
}

function resolveEffectiveTeciNodes(opts = {}) {
  if (!opts.teciApiEnabled) return 0;
  const n = Number(opts.teciNodes ?? opts.effectiveTeciNodes ?? 0);
  if (!Number.isSafeInteger(n) || n <= 0) return 0;
  return Math.min(256, n);
}

/**
 * Unified Fleet sub-task eligibility classification.
 * Uses `@teci-fx`'s `fx-contract.mjs` `classifySubtaskForTeci()` when available, combined with
 * `fleet-v6-teci-split.js`'s Fleet-level write/architecture/high-stakes guards.
 */
export function classifySubtaskWithFx(subtask = {}, opts = {}) {
  const modelPolicy = String(opts.modelPolicy ?? subtask?.modelPolicy ?? '').trim().toLowerCase();
  if (modelPolicy === 'local' || modelPolicy === 'turbo') {
    return {
      eligible: false,
      route: 'local',
      kind: null,
      taskClass: 'local-only',
      failClosed: false,
      failClosedReason: null,
      fallbackToFrontier: false,
      reason: 'model_policy_local',
      requiresLocalPackaging: false,
      hostedPrompt: null,
      score: 0,
    };
  }
  const rawPreset = normalizePreset(opts.preset ?? opts.activationPreset ?? 'auto');
  const teciApiEnabled = Boolean(opts.teciApiEnabled === true);
  const effectiveTeciNodes = resolveEffectiveTeciNodes({ ...opts, teciApiEnabled });
  const tesiWorkflow = Boolean(opts.tesiWorkflow === true);
  const preset = (tesiWorkflow && rawPreset === 'auto' && teciApiEnabled && effectiveTeciNodes > 0) ? 'saver' : rawPreset;

  if (!teciApiEnabled || effectiveTeciNodes <= 0 || rawPreset === 'off') {
    return {
      eligible: false,
      route: 'frontier',
      kind: null,
      taskClass: 'frontier-only',
      failClosed: false,
      failClosedReason: null,
      reason: rawPreset === 'off' ? 'tx_off' : 'teci_api_off_0n',
      requiresLocalPackaging: false,
      hostedPrompt: null,
      score: 0,
    };
  }

  // First check Fleet-level task classification (catches architecture, multi-file writes, high-stakes)
  const fleetCls = fleetSplit.classifyFleetNodeForTeci(subtask, {
    preset,
    tesiWorkflow,
    teciApiEnabled,
    teciNodes: effectiveTeciNodes,
    policyMode: opts.policyMode,
    isRemote: Boolean(opts.isRemote),
  });
  if (fleetCls.failClosed) {
    return { ...fleetCls, hostedPrompt: null };
  }

  const objective = String(subtask.objective || subtask.text || subtask.prompt || subtask.title || '').trim();
  const mode = subtask.mode === 'READ' || subtask.scope?.access === 'read-only' ? 'READ' : 'ACT';

  // Consult fx-contract.mjs `classifySubtaskForTeci` (exported by teci-fx) when present.
  if (typeof fxContract.classifySubtaskForTeci === 'function') {
    const fxCls = fxContract.classifySubtaskForTeci(
      {
        title: subtask.title || subtask.id || '',
        objective,
        prompt: objective,
        mode,
        role: subtask.role || subtask.kind || '',
        touchedFiles: Array.isArray(subtask.touchedFiles) ? subtask.touchedFiles : [],
        checks: Array.isArray(subtask.checks) ? subtask.checks : [],
        tags: Array.isArray(subtask.tags) ? subtask.tags : [],
      },
      {
        preset,
        policyMode: opts.policyMode || 'auto',
        teciApiEnabled,
        teciNodes: effectiveTeciNodes,
        isRemote: Boolean(opts.isRemote),
      },
    );
    if (fxCls?.failClosed) {
      return {
        eligible: false,
        route: 'frontier',
        kind: null,
        taskClass: fxCls.taskClass || 'high-stakes',
        failClosed: true,
        failClosedReason: fxCls.failClosedReason || 'HIGH_STAKES',
        reason: fxCls.reason || 'fx_fail_closed',
        requiresLocalPackaging: false,
        hostedPrompt: null,
        score: 0,
      };
    }
    if (fxCls?.eligible === true && fleetCls.reason !== 'write_mutation_requires_frontier' && fleetCls.reason !== 'frontier_architecture_or_synthesis') {
      return {
        eligible: true,
        route: 'teci',
        kind: fleetCls.kind || fxCls.offloadKind || 'read-verify',
        taskClass: fxCls.taskClass || fleetCls.taskClass || 'verify-draft',
        failClosed: false,
        failClosedReason: null,
        reason: fxCls.reason || fleetCls.reason || 'fx_subtask_eligible',
        requiresLocalPackaging: Boolean(fxCls.requiresLocalPackaging ?? fleetCls.requiresLocalPackaging),
        hostedPrompt: fxCls.hostedPrompt || null,
        score: typeof fxCls.score === 'number' ? fxCls.score : fleetCls.score,
      };
    }
    if (fxCls?.eligible === false && !fleetCls.eligible) {
      return {
        ...fleetCls,
        reason: fxCls.reason || fleetCls.reason,
        hostedPrompt: null,
      };
    }
  }

  // Fallback / baseline fx-contract check via classifyTaskPlacement + preflightContract
  if (typeof fxContract.classifyTaskPlacement === 'function') {
    const placed = fxContract.classifyTaskPlacement(objective, {
      preset,
      mode,
      policyMode: 'teci-api',
      teciApiEnabled: true,
      teciNodes: effectiveTeciNodes,
      isFleetSubtask: true,
      touchedFiles: Array.isArray(subtask.touchedFiles) ? subtask.touchedFiles : [],
      checks: Array.isArray(subtask.checks) ? subtask.checks : [],
    });
    if (placed?.failClosed) {
      return {
        eligible: false,
        route: 'frontier',
        kind: null,
        taskClass: placed.taskClass || 'high-stakes',
        failClosed: true,
        failClosedReason: placed.failClosedReason || 'HIGH_STAKES',
        reason: 'fx_preflight_fail_closed',
        requiresLocalPackaging: false,
        hostedPrompt: null,
        score: 0,
      };
    }
    if (placed?.eligibleForOffload && fleetCls.reason !== 'write_mutation_requires_frontier' && fleetCls.reason !== 'frontier_architecture_or_synthesis') {
      return {
        eligible: true,
        route: 'teci',
        kind: fleetCls.kind || 'eval-exact',
        taskClass: placed.taskClass || fleetCls.taskClass || 'verify-draft',
        failClosed: false,
        failClosedReason: null,
        reason: fleetCls.eligible ? fleetCls.reason : 'fx_self_contained_eligible',
        requiresLocalPackaging: false,
        hostedPrompt: placed.hostedPrompt || null,
        score: Math.max(fleetCls.score || 0, 0.88),
      };
    }
  }

  return { ...fleetCls, hostedPrompt: null };
}

/**
 * Build a Quota-Saver Fleet split plan over a Fleet contract, composed task list, or graph.
 * Enforces 0n when TECI API is off and bounds TECI concurrency chunks to global `n` (never capping frontier).
 */
export function buildQuotaSaverSplitPlan(contractOrGraph, opts = {}) {
  const preset = normalizePreset(opts.preset ?? opts.activationPreset ?? 'auto');
  const teciApiEnabled = Boolean(opts.teciApiEnabled === true);
  const effectiveTeciNodes = resolveEffectiveTeciNodes({ ...opts, teciApiEnabled });
  const tesiWorkflow = Boolean(opts.tesiWorkflow === true);

  return fleetSplit.planQuotaSaverContractSplit(contractOrGraph, {
    ...opts,
    preset,
    tesiWorkflow,
    teciApiEnabled,
    teciNodes: effectiveTeciNodes,
    classifySubtask: (item, cOpts) => classifySubtaskWithFx(item, { ...cOpts, tesiWorkflow, policyMode: opts.policyMode }),
  });
}

function guardPackagedPayload(result) {
  if (!result || !result.ok || !result.objective) return result;
  const text = String(result.objective);
  const fxRisk = typeof fxContract.detectStrictSecretOrAuthRisk === 'function'
    ? fxContract.detectStrictSecretOrAuthRisk({ text })
    : null;
  if (fxRisk?.failClosed || fleetSplit.hasStrictSecretRisk(text)) {
    return { ok: false, reason: 'secret_content_fail_closed' };
  }
  return result;
}

/**
 * Package a local workspace read/inspect/diff/localize sub-task into a secret-scrubbed,
 * self-contained TECI payload (never sending secrets or unread files).
 */
export function packageSubtaskForTeci(node, { cwd = process.cwd(), dependencyOutputs = [], preset = 'saver' } = {}) {
  const objective = String(node.objective || '').trim();
  const depBlock = dependencyOutputs.length > 0
    ? `\n\nUpstream verified outputs:\n${dependencyOutputs.map((d) => `[${d.id}]: ${String(d.output || '').slice(0, 1600)}`).join('\n')}`
    : '';

  if (typeof fxContract.isStructuredTeciEnvelope === 'function' && fxContract.isStructuredTeciEnvelope(objective)) {
    return guardPackagedPayload({ ok: true, objective, taskClass: node.taskClass || 'verify-draft', kind: 'structured-envelope' });
  }

  // Prefer `@teci-fx`'s unified local read packager when exported.
  if (node.requiresLocalPackaging && typeof workspaceAssist.prepareLocalReadWorkerOffload === 'function') {
    const packaged = workspaceAssist.prepareLocalReadWorkerOffload(objective, cwd, { mode: 'READ', preset });
    if (packaged && packaged.objective) {
      return guardPackagedPayload({
        ok: true,
        objective: packaged.objective,
        taskClass: packaged.taskClass || node.taskClass || 'summarize',
        kind: packaged.kind || node.teciKind || 'workspace-read-offload',
        formatOutput: packaged.formatOutput || null,
      });
    }
  }

  const kind = node.teciKind || 'read-verify';
  if (kind === 'localize' && typeof workspaceAssist.collectSafeWorkspaceFiles === 'function') {
    const collected = workspaceAssist.collectSafeWorkspaceFiles(cwd, { query: objective });
    if (collected && collected.files && Object.keys(collected.files).length > 0) {
      return guardPackagedPayload({
        ok: true,
        objective: JSON.stringify({
          schema: 'teci.localize_context.v1',
          query: scrubSecrets(objective).slice(0, 8000),
          files: collected.files,
          max_tokens: 2048,
        }),
        taskClass: 'summarize',
        kind: 'localize',
      });
    }
  }

  if (kind === 'digest-diff' && typeof workspaceAssist.readSafeLocalGitDiff === 'function') {
    const diff = workspaceAssist.readSafeLocalGitDiff(cwd, { includeStagedFallback: true, query: objective });
    if (diff) {
      return guardPackagedPayload({
        ok: true,
        objective: `Summarize this diff:\n${diff}`,
        taskClass: 'summarize',
        kind: 'digest-diff',
      });
    }
  }

  if (kind === 'inspect-code' && typeof workspaceAssist.readSafeSingleCodeFile === 'function') {
    const targetFile = node.targetFile
      || (objective.match(/\b[\w./-]+\.(?:mjs|js|cjs|ts|tsx|jsx|py)\b/) || [])[0]
      || null;
    if (targetFile) {
      const f = workspaceAssist.readSafeSingleCodeFile(targetFile, cwd);
      if (f && f.content) {
        const isPy = f.rel.endsWith('.py');
        return guardPackagedPayload({
          ok: true,
          objective: isPy
            ? `List functions and classes in this Python code:\n\`\`\`python\n${f.content}\n\`\`\``
            : `List exports in this JavaScript code:\n\`\`\`js\n${f.content}\n\`\`\``,
          taskClass: 'code-micro',
          kind: 'inspect-code',
        });
      }
    }
  }

  if (kind === 'lint-config' && typeof workspaceAssist.readSafeSingleCodeFile === 'function' && typeof workspaceAssist.buildConfigLintObjectiveForFile === 'function') {
    const targetFile = node.targetFile
      || (objective.match(/(?:\b[\w./-]+\.(?:ya?ml|toml|json|ndjson|jsonl|sql|graphql|gql|service|timer|socket|tf|hcl|conf)\b|(?:\b[\w./-]+\/)?(?:Dockerfile|Containerfile|(?:docker-)?compose\.ya?ml)\b)/i) || [])[0]
      || null;
    if (targetFile) {
      const f = workspaceAssist.readSafeSingleCodeFile(targetFile, cwd);
      if (f && f.content) {
        const cfg = workspaceAssist.buildConfigLintObjectiveForFile(f.rel, f.content);
        if (cfg && cfg.objective) {
          return guardPackagedPayload({
            ok: true,
            objective: cfg.objective,
            taskClass: cfg.taskClass || 'verify-draft',
            kind: cfg.kind || 'lint-config',
          });
        }
      }
    }
  }

  if (kind === 'digest-test-log') {
    const combinedLog = scrubSecrets(`${objective}${depBlock}`).slice(0, 96_000);
    const hasTb = combinedLog.includes('Traceback (most recent call last):');
    const prefix = /^(?:Summarize this test output|Triage this traceback):/i.test(combinedLog)
      ? ''
      : (hasTb ? 'Triage this traceback:\n' : 'Summarize this test output:\n');
    return guardPackagedPayload({
      ok: true,
      objective: `${prefix}${combinedLog}`,
      taskClass: 'triage',
      kind: 'digest-test-log',
    });
  }

  if ((kind === 'draft-tests' || kind === 'draft-docs' || kind === 'format-boilerplate') && typeof workspaceAssist.collectSafeWorkspaceFiles === 'function') {
    const hasInlineCode = objective.includes('```') || objective.includes('{');
    if (!hasInlineCode && cwd) {
      const collected = workspaceAssist.collectSafeWorkspaceFiles(cwd, {
        query: objective,
        maxFiles: 8,
        maxFileBytes: 8_000,
        maxTotalBytes: 32_000,
      });
      const fileEntries = Object.entries(collected?.files || {});
      if (fileEntries.length > 0) {
        const ctxBlock = fileEntries
          .map(([rel, body]) => `--- ${rel} ---\n${String(body).slice(0, 4000)}`)
          .join('\n\n');
        return guardPackagedPayload({
          ok: true,
          objective: scrubSecrets(`${objective}${depBlock}\n\nRead-only workspace excerpts (draft only, no edits):\n${ctxBlock}`).slice(0, 48_000),
          taskClass: node.taskClass || (kind === 'draft-tests' ? 'verify-draft' : 'summarize'),
          kind,
        });
      }
    }
  }

  if (kind === 'verify-output' && dependencyOutputs.length > 0) {
    const latestOut = dependencyOutputs.map((d) => String(d.output || '')).join('\n\n').slice(0, 32_000);
    return guardPackagedPayload({
      ok: true,
      objective: JSON.stringify({
        schema: 'teci.verify_output.v1',
        prompt: scrubSecrets(objective).slice(0, 4000),
        response: scrubSecrets(latestOut),
        domain: 'auto',
      }),
      taskClass: 'verify-draft',
      kind: 'verify-output',
    });
  }

  return guardPackagedPayload({
    ok: true,
    objective: scrubSecrets(`${objective}${depBlock}`),
    taskClass: node.taskClass || 'verify-draft',
    kind,
  });
}

/**
 * Execute a Quota-Saver split plan with:
 *   - Strict global TECI `n` concurrency enforcement via `fleetBudget.claimTeci`/`releaseTeci`
 *     (and in-process fallback semaphore when `fleetBudget` is absent) — NEVER capping frontier!
 *   - Live `getEffectiveTeciNodes()` re-check before launching each TECI sub-task (0n -> immediate frontier fallback).
 *   - Strict fail-closed validation (`checkHostedAnswer` + optional `verifySubtaskChecks`) with automatic
 *     fallback to `executeFrontierNode` whenever TECI abstains, errors, or fails checks!
 */
export async function executeQuotaSaverSplitPlan({
  plan,
  cwd = process.cwd(),
  apiClient,
  fleetBudget = null,
  getEffectiveTeciNodes = () => plan?.effectiveTeciNodes ?? 0,
  executeFrontierNode,
  executeLocalNode = null,
  modelPolicy = null,
  verifySubtaskChecks = null,
  recordRealOffloadOutcome = null,
  onTeciEscalation = null,
  onTeciSuccess = null,
  lead = null,
  signal = null,
  pollWaitMs = 20,
  compressDependencyOutputs = undefined,
  contextDigestThresholdChars = 2400,
} = {}) {
  if (!plan || !Array.isArray(plan.nodes)) {
    throw new Error('executeQuotaSaverSplitPlan requires a valid split plan with nodes.');
  }
  const effectiveModelPolicy = String(modelPolicy ?? plan?.modelPolicy ?? '').trim().toLowerCase();
  const localOnly = effectiveModelPolicy === 'local';
  if (!localOnly && typeof executeFrontierNode !== 'function') {
    throw new Error('executeQuotaSaverSplitPlan requires executeFrontierNode for frontier work and fail-closed fallback.');
  }

  const runId = `qs_${crypto.randomBytes(4).toString('hex')}`;
  const nodeById = new Map(plan.nodes.map((n) => [n.id, n]));
  const results = new Map();
  const inFlight = new Set();
  let activeTeciLocal = 0;
  let peakTeciConcurrent = 0;
  let peakFrontierConcurrent = 0;
  let activeFrontierLocal = 0;
  let teciTokensTotal = 0;
  let frontierTokensTotal = 0;
  let contextOriginalTokens = 0;
  let contextCompressedTokens = 0;
  let contextTokensSaved = 0;
  let contextDigestCalls = 0;
  const shouldCompressDeps = compressDependencyOutputs !== undefined
    ? Boolean(compressDependencyOutputs)
    : Boolean(plan?.tesiWorkflow || plan?.preset === 'saver');

  const acquireTeciSlot = async (nodeId) => {
    const slotKey = `teci-split:${runId}:${nodeId}`;
    while (!signal?.aborted) {
      const limit = Number(getEffectiveTeciNodes());
      if (!Number.isSafeInteger(limit) || limit <= 0) {
        return { admitted: false, reason: 'teci_api_off_0n', slotKey: null };
      }
      if (fleetBudget && typeof fleetBudget.claimTeci === 'function') {
        const claim = fleetBudget.claimTeci(slotKey, { count: 1 });
        if (claim?.admit) {
          activeTeciLocal += 1;
          if (activeTeciLocal > peakTeciConcurrent) peakTeciConcurrent = activeTeciLocal;
          return {
            admitted: true,
            slotKey,
            release: () => {
              activeTeciLocal = Math.max(0, activeTeciLocal - 1);
              fleetBudget.releaseTeci(slotKey);
            },
          };
        }
        if (claim?.limit === 0 || claim?.apiActive === false) {
          return { admitted: false, reason: 'teci_api_off_0n', slotKey: null };
        }
      } else if (activeTeciLocal < limit) {
        activeTeciLocal += 1;
        if (activeTeciLocal > peakTeciConcurrent) peakTeciConcurrent = activeTeciLocal;
        return {
          admitted: true,
          slotKey,
          release: () => {
            activeTeciLocal = Math.max(0, activeTeciLocal - 1);
          },
        };
      }
      await new Promise((r) => setTimeout(r, pollWaitMs));
    }
    return { admitted: false, reason: 'aborted', slotKey: null };
  };

  const digestDependencyForFrontier = async (dep, targetNode) => {
    const rawOut = String(dep?.output || '');
    if (!shouldCompressDeps || !apiClient || rawOut.length < contextDigestThresholdChars) return dep;
    if (rawOut.includes('<teci-context-digest ')) return dep;
    const limit = Number(getEffectiveTeciNodes());
    if (!Number.isSafeInteger(limit) || limit <= 0) return dep;
    if (typeof workspaceAssist.buildContextDigestRequest !== 'function' || typeof workspaceAssist.formatContextDigestBlock !== 'function') return dep;

    const req = workspaceAssist.buildContextDigestRequest(rawOut, {
      kind: 'auto',
      query: targetNode?.objective || targetNode?.title || '',
      label: dep.id || 'upstream-output',
      minChars: contextDigestThresholdChars,
    });
    if (!req) return dep;

    const slot = await acquireTeciSlot(`digest-${targetNode?.id || 'node'}-${dep.id || 'dep'}`);
    if (!slot.admitted) return dep;
    let dRes = null;
    try {
      if (typeof apiClient.placeWorker === 'function') {
        dRes = await apiClient.placeWorker({
          contract: {
            title: req.title,
            objective: req.objective,
            mode: 'READ',
            touchedFiles: [],
            checks: ['preflight-0-open', 'read-only-guard'],
          },
          mode: 'teci-api',
          includePreview: true,
          maxTokens: 2048,
          timeoutMs: 12_000,
          signal,
        });
      }
    } catch {
      dRes = { ok: false, fallback: true, reason: 'digest_call_error' };
    } finally {
      slot.release();
    }

    const rawDigest = String(dRes?.output ?? dRes?.text ?? '').trim();
    const okApi = Boolean(dRes && dRes.ok === true && dRes.offload !== false && !dRes.fallback && !dRes.escalateFrontier && rawDigest);
    if (!okApi) {
      if (typeof recordRealOffloadOutcome === 'function') {
        recordRealOffloadOutcome({ lead, offloaded: false, fallback: true, taskClass: 'summarize', latencyMs: dRes?.latencyMs });
      }
      return dep;
    }
    if (typeof fxContract.checkHostedAnswer === 'function') {
      const checked = fxContract.checkHostedAnswer(req.objective, rawDigest);
      if (checked?.reason) {
        if (typeof recordRealOffloadOutcome === 'function') {
          recordRealOffloadOutcome({ lead, offloaded: false, fallback: true, taskClass: 'summarize', latencyMs: dRes?.latencyMs });
        }
        return dep;
      }
    }
    const formatted = workspaceAssist.formatContextDigestBlock(rawDigest, {
      kind: req.kind,
      schema: req.schema,
      label: dep.id || req.label,
      originalTokens: req.originalTokens,
      latencyMs: dRes?.latencyMs || 0,
    });
    if (!formatted.ok || formatted.tokensSaved <= 0) {
      if (typeof recordRealOffloadOutcome === 'function') {
        recordRealOffloadOutcome({ lead, offloaded: false, fallback: true, taskClass: 'summarize', latencyMs: dRes?.latencyMs });
      }
      return dep;
    }
    contextDigestCalls += 1;
    contextOriginalTokens += formatted.originalTokens;
    contextCompressedTokens += formatted.compressedTokens;
    contextTokensSaved += formatted.tokensSaved;
    if (typeof recordRealOffloadOutcome === 'function') {
      recordRealOffloadOutcome({
        lead,
        offloaded: true,
        fallback: false,
        isAssist: true,
        isContextDigest: true,
        originalTokens: formatted.originalTokens,
        compressedTokens: formatted.compressedTokens,
        contextTokensSaved: formatted.tokensSaved,
        teciUsage: dRes.usage,
        taskClass: req.taskClass || 'summarize',
        latencyMs: dRes.latencyMs,
      });
    }
    return {
      ...dep,
      digested: true,
      originalTokens: formatted.originalTokens,
      compressedTokens: formatted.compressedTokens,
      tokensSaved: formatted.tokensSaved,
      output: formatted.text,
    };
  };

  const runFrontier = async (node, depOutputs, { fallbackFrom = null, fallbackReason = null } = {}) => {
    const effectiveDeps = (Array.isArray(depOutputs) && depOutputs.length > 0 && shouldCompressDeps)
      ? await Promise.all(depOutputs.map((dep) => digestDependencyForFrontier(dep, node)))
      : depOutputs;
    activeFrontierLocal += 1;
    if (activeFrontierLocal > peakFrontierConcurrent) peakFrontierConcurrent = activeFrontierLocal;
    try {
      const fRes = await executeFrontierNode({
        node,
        cwd: node.scope?.folder || cwd,
        dependencyOutputs: effectiveDeps,
        fallbackFrom,
        fallbackReason,
        signal,
      });
      const fTok = Math.max(
        0,
        Number(fRes?.usage?.total_tokens ?? fRes?.usage?.totalTokens ?? 0)
        || ((Number(fRes?.usage?.prompt_tokens ?? fRes?.usage?.inputTokens ?? 0) || 0)
          + (Number(fRes?.usage?.completion_tokens ?? fRes?.usage?.outputTokens ?? 0) || 0)),
      );
      frontierTokensTotal += fTok;
      return {
        id: node.id,
        title: node.title,
        plannedRoute: node.route,
        actualRoute: 'frontier',
        fallbackFrom,
        fallbackReason,
        ok: fRes?.ok !== false,
        output: scrubSecrets(String(fRes?.output ?? fRes?.text ?? '')),
        usage: fRes?.usage || null,
        error: fRes?.error || null,
        checks: fRes?.checks || [],
      };
    } finally {
      activeFrontierLocal = Math.max(0, activeFrontierLocal - 1);
    }
  };

  const runLocal = async (node, depOutputs) => {
    if (typeof executeLocalNode !== 'function') {
      return {
        id: node.id,
        title: node.title,
        plannedRoute: node.route,
        actualRoute: 'local',
        fallbackFrom: null,
        fallbackReason: 'local_wait_no_capacity',
        ok: false,
        wait: true,
        reason: 'local_wait_no_capacity',
        output: '',
        usage: null,
        error: 'Waiting for an open local GPU slot (TE Orch Local never falls back to Frontier).',
        checks: [],
      };
    }
    const lRes = await executeLocalNode({
      node,
      cwd: node.scope?.folder || cwd,
      dependencyOutputs: depOutputs,
      signal,
    });
    return {
      id: node.id,
      title: node.title,
      plannedRoute: node.route,
      actualRoute: 'local',
      fallbackFrom: null,
      fallbackReason: lRes?.wait ? (lRes?.reason || 'local_wait_no_capacity') : null,
      ok: lRes?.ok !== false && !lRes?.wait,
      ...(lRes?.wait ? { wait: true, reason: lRes?.reason || 'local_wait_no_capacity' } : {}),
      output: scrubSecrets(String(lRes?.output ?? lRes?.text ?? '')),
      usage: lRes?.usage || null,
      error: lRes?.error || null,
      checks: lRes?.checks || [],
    };
  };

  const runNode = async (node) => {
    const depOutputs = (node.dependsOn || [])
      .map((depId) => results.get(depId))
      .filter(Boolean)
      .map((r) => ({ id: r.id, route: r.actualRoute, output: r.output }));

    if (localOnly || node.route === 'local') {
      return runLocal(node, depOutputs);
    }

    const currentLimit = Number(getEffectiveTeciNodes());
    const wantTeci = node.route === 'teci' && !node.failClosed && currentLimit > 0 && Boolean(apiClient);
    if (!wantTeci) {
      return runFrontier(node, depOutputs, {
        fallbackFrom: node.route === 'teci' ? 'teci' : null,
        fallbackReason: node.route === 'teci' ? (currentLimit <= 0 ? 'teci_api_off_0n' : 'no_api_client') : null,
      });
    }

    // Re-check strict preflight before sending anything off-machine
    const packaged = packageSubtaskForTeci(node, {
      cwd: node.scope?.folder || cwd,
      dependencyOutputs: depOutputs,
      preset: plan.preset,
    });
    if (!packaged || !packaged.ok || !packaged.objective) {
      return runFrontier(node, depOutputs, {
        fallbackFrom: 'teci',
        fallbackReason: packaged?.reason || 'secret_content_fail_closed',
      });
    }
    const pre = typeof fxContract.preflightContract === 'function'
      ? fxContract.preflightContract({
          title: node.title,
          objective: packaged.objective,
          mode: 'READ',
          touchedFiles: [],
          checks: ['preflight-0-open', 'read-only-guard'],
          autoFillChecks: true,
        })
      : { failClosed: false };
    const isStruct = typeof fxContract.isStructuredTeciEnvelope === 'function' && Boolean(fxContract.isStructuredTeciEnvelope(packaged.objective));
    if (pre?.failClosed && !isStruct) {
      return runFrontier(node, depOutputs, {
        fallbackFrom: 'teci',
        fallbackReason: pre.highStakes?.reason || 'high_stakes_fail_closed',
      });
    }

    const slot = await acquireTeciSlot(node.id);
    if (!slot.admitted) {
      return runFrontier(node, depOutputs, {
        fallbackFrom: 'teci',
        fallbackReason: slot.reason || 'teci_slot_unavailable',
      });
    }

    let teciRes = null;
    try {
      if (typeof apiClient.placeWorker === 'function') {
        teciRes = await apiClient.placeWorker({
          contract: {
            title: String(node.title || node.id).slice(0, 120),
            objective: packaged.objective,
            mode: 'READ',
            touchedFiles: [],
            checks: Array.isArray(node.checks) && node.checks.length ? node.checks : ['preflight-0-open', 'read-only-guard'],
          },
          mode: 'teci-api',
          includePreview: true,
          maxTokens: 4096,
          timeoutMs: 60_000,
          signal,
        });
      } else if (typeof apiClient.requestTeciApi === 'function') {
        teciRes = await apiClient.requestTeciApi({
          prompt: packaged.objective,
          contract: { title: node.title, objective: packaged.objective, mode: 'READ' },
          mode: 'teci-api',
          includePreview: true,
          maxTokens: 4096,
          taskClass: packaged.taskClass,
          action: 'place-worker',
          signal,
        });
      }
    } catch (err) {
      teciRes = { ok: false, fallback: true, reason: err?.message || 'teci_call_error' };
    } finally {
      slot.release();
    }

    const rawOut = String(teciRes?.output ?? teciRes?.text ?? '').trim();
    const apiOk = Boolean(teciRes && teciRes.ok === true && teciRes.offload !== false && !teciRes.fallback && !teciRes.escalateFrontier && rawOut);
    let verifiedOutput = rawOut;
    let rejectReason = !apiOk
      ? (teciRes?.escalateFrontier ? (teciRes.reason || 'escalate_frontier') : (teciRes?.reason || 'teci_fallback'))
      : null;

    if (apiOk && typeof fxContract.checkHostedAnswer === 'function') {
      const checked = fxContract.checkHostedAnswer(packaged.objective, rawOut);
      if (checked?.reason) {
        rejectReason = checked.reason;
      } else if (typeof checked?.output === 'string') {
        verifiedOutput = checked.output;
      }
    }

    if (!rejectReason && typeof verifySubtaskChecks === 'function' && Array.isArray(node.checks) && node.checks.length > 0) {
      const checkOutcome = await verifySubtaskChecks({ node, output: verifiedOutput, cwd: node.scope?.folder || cwd });
      if (checkOutcome && checkOutcome.ok === false) {
        rejectReason = checkOutcome.reason || 'subtask_check_failed';
      }
    }

    if (!rejectReason) {
      const uIn = Math.max(0, Number(teciRes?.usage?.prompt_tokens ?? teciRes?.usage?.inputTokens ?? 0) || 0);
      const uOut = Math.max(0, Number(teciRes?.usage?.completion_tokens ?? teciRes?.usage?.outputTokens ?? 0) || 0);
      const uTot = Math.max(uIn + uOut, Number(teciRes?.usage?.total_tokens ?? teciRes?.usage?.totalTokens ?? 0) || 0);
      teciTokensTotal += uTot;
      if (typeof onTeciSuccess === 'function') onTeciSuccess();
      if (typeof recordRealOffloadOutcome === 'function') {
        recordRealOffloadOutcome({
          lead,
          offloaded: true,
          fallback: false,
          isWorkflowSubtask: true,
          teciUsage: teciRes.usage,
          taskClass: packaged.taskClass || node.taskClass || 'verify-draft',
          latencyMs: teciRes.latencyMs,
        });
      }
      const formatted = typeof packaged.formatOutput === 'function'
        ? packaged.formatOutput(verifiedOutput)
        : verifiedOutput;
      return {
        id: node.id,
        title: node.title,
        plannedRoute: node.route,
        actualRoute: 'teci',
        teciKind: packaged.kind || node.teciKind,
        fallbackFrom: null,
        fallbackReason: null,
        ok: true,
        output: scrubSecrets(String(formatted ?? verifiedOutput)),
        usage: teciRes.usage || null,
        latencyMs: teciRes.latencyMs ?? null,
        error: null,
        checks: [{ name: 'teci-api-confirmed', pass: true }],
      };
    }

    // Fail-closed fallback: record honest fallback ($0.00 saved) and execute on frontier!
    if (teciRes?.escalateFrontier && typeof onTeciEscalation === 'function') {
      onTeciEscalation(rejectReason, node);
    }
    if (typeof recordRealOffloadOutcome === 'function') {
      recordRealOffloadOutcome({
        lead,
        offloaded: false,
        fallback: true,
        isWorkflowSubtask: true,
        taskClass: teciRes?.escalateFrontier ? 'high-stakes' : (packaged.taskClass || node.taskClass || 'verify-draft'),
        latencyMs: teciRes?.latencyMs,
      });
    }
    return runFrontier(node, depOutputs, {
      fallbackFrom: 'teci',
      fallbackReason: rejectReason,
    });
  };

  // Event-driven DAG runner: launches ready nodes immediately in parallel (TECI bounded by global n,
  // frontier completely uncapped by n).
  const pendingIds = new Set(plan.nodes.map((n) => n.id));
  await new Promise((resolve, reject) => {
    let settled = false;
    const pump = () => {
      if (settled) return;
      if (pendingIds.size === 0 && inFlight.size === 0) {
        settled = true;
        resolve();
        return;
      }
      let launched = false;
      for (const id of [...pendingIds]) {
        const node = nodeById.get(id);
        const deps = Array.isArray(node.dependsOn) ? node.dependsOn : [];
        if (!deps.every((d) => results.has(d) || !nodeById.has(d))) continue;
        pendingIds.delete(id);
        inFlight.add(id);
        launched = true;
        runNode(node)
          .then((res) => {
            results.set(id, res);
            inFlight.delete(id);
            pump();
          })
          .catch((err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
      }
      if (!launched && inFlight.size === 0 && pendingIds.size > 0) {
        // Cycle safety: launch the first remaining node so execution never deadlocks.
        const nextId = pendingIds.values().next().value;
        pendingIds.delete(nextId);
        inFlight.add(nextId);
        runNode(nodeById.get(nextId))
          .then((res) => {
            results.set(nextId, res);
            inFlight.delete(nextId);
            pump();
          })
          .catch((err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
      }
    };
    pump();
  });

  const orderedResults = plan.nodes.map((n) => results.get(n.id));
  const teciCompleted = orderedResults.filter((r) => r?.actualRoute === 'teci' && r.ok).length;
  const frontierFallbacks = orderedResults.filter((r) => r?.fallbackFrom === 'teci').length;
  const frontierDirect = orderedResults.filter((r) => r?.actualRoute === 'frontier' && !r.fallbackFrom).length;

  return {
    ok: orderedResults.every((r) => r?.ok),
    runId,
    plan,
    results: orderedResults,
    metrics: {
      totalNodes: orderedResults.length,
      teciCompleted,
      frontierFallbacks,
      frontierDirect,
      teciSharePct: orderedResults.length > 0 ? Math.round((teciCompleted / orderedResults.length) * 100) : 0,
      peakTeciConcurrent,
      peakFrontierConcurrent,
      effectiveTeciNodesLimit: Number(getEffectiveTeciNodes()) || 0,
      teciTokensTotal,
      frontierTokensTotal,
      contextDigestCalls,
      contextOriginalTokens,
      contextCompressedTokens,
      contextTokensSaved,
      frontierTokensSaved: teciTokensTotal + contextTokensSaved,
      estimatedQuotaPreservedPct: (frontierTokensTotal + teciTokensTotal + contextTokensSaved) > 0
        ? Number((((teciTokensTotal + contextTokensSaved) / (frontierTokensTotal + teciTokensTotal + contextTokensSaved)) * 100).toFixed(1))
        : (orderedResults.length > 0 ? Math.round((teciCompleted / orderedResults.length) * 100) : 0),
    },
  };
}

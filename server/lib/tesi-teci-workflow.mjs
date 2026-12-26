/**
 * tesi-teci-workflow.mjs — Full-Workflow TECI Offload & Context-Digest Optimizer
 * for the open-core TE orchestrator (`tesi-orchestrator.mjs`) + Hosted TECI API.
 *
 * Strictly public open-core HTTP API client orchestration (`https://toolsenabled.ai/api/v1/teci`):
 *   1. Enforces D275 (`0n` — zero TECI API calls) whenever TECI API is disabled or `teciNodes <= 0`.
 *   2. Reserves the user's frontier subscription tokens strictly for high-leverage planning,
 *      subtle multi-file reasoning, and final integration while routing bounded read/search/
 *      inspect/lint/digest/draft/verify sub-tasks across up to `n` concurrent TECI nodes.
 *   3. Compresses large file reads, diffs, logs, handoff summaries, and tool/worker outputs via
 *      hosted TECI API BEFORE feeding them into frontier lead context, measuring exact avoided
 *      frontier input tokens (`originalTokens - compressedTokens`).
 *   4. Fail-closed quality guarantee: every TECI-offloaded step and context digest is validated
 *      against `f(x)` contract/schema/compression/verification predicates; on any error, timeout,
 *      abstention, secret marker, or failed predicate, seamlessly falls back to frontier with
 *      zero user-visible failure and $0.00 saved recorded.
 */
import crypto from 'node:crypto';
import * as fxContract from './fx-contract.mjs';
import * as workspaceAssist from './teci-workspace-assist.mjs';
import {
  buildQuotaSaverSplitPlan,
  executeQuotaSaverSplitPlan,
} from './fleet-teci-router.mjs';
import {
  buildSavingsSnapshot,
  estimateTextTokens,
  extractUsageTokens,
} from './real-savings-meter.mjs';
import { scrubSecrets } from './safety-guard.mjs';

const BLOCKED_POLICY_MODES = new Set(['frontier-only', 'local-only', 'teci-local']);

function normalizePreset(raw) {
  const s = String(raw || 'auto').trim().toLowerCase();
  if (s === 'off' || s === 'disabled' || s === 'none') return 'off';
  if (s === 'quota-saver' || s === 'quota_saver' || s === 'saver') return 'saver';
  if (s === 'frontier' || s === 'max-frontier') return 'frontier';
  return 'auto';
}

function clampTeciNodes(raw, apiEnabled) {
  if (!apiEnabled) return 0;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return 0;
  return Math.min(256, n);
}

/**
 * Resolve whether workflow-level TECI optimization is active.
 * Strictly returns `active: false, effectiveTeciNodes: 0` (0n) whenever TECI API is off,
 * `teciNodes <= 0`, policy is frontier/local-only, preset is explicit frontier, or risk is high-stakes.
 */
export function resolveTesiTeciPolicy({
  teciApiEnabled = false,
  teciNodes = 0,
  activationPreset = 'auto',
  preset = undefined,
  policyMode = 'auto',
  riskContext = 'standard',
  isTesiWorkflow = true,
} = {}) {
  const apiOn = Boolean(teciApiEnabled === true);
  const effNodes = clampTeciNodes(teciNodes, apiOn);
  const normPolicy = String(policyMode || 'auto').trim().toLowerCase();
  const normPreset = normalizePreset(preset ?? activationPreset);
  const highRisk = String(riskContext || 'standard').trim().toLowerCase() === 'high-stakes';

  if (!apiOn || effNodes <= 0) {
    return {
      active: false,
      effectiveTeciNodes: 0,
      effectivePreset: normPreset,
      workflowMode: 'frontier-only',
      reason: 'teci_api_off_0n',
      enableDirectOffload: false,
      enableContextDigest: false,
      enableMultiShardPreWork: false,
      enableEffortCascade: false,
      enablePostVerify: false,
    };
  }
  if (BLOCKED_POLICY_MODES.has(normPolicy)) {
    return {
      active: false,
      effectiveTeciNodes: 0,
      effectivePreset: normPreset,
      workflowMode: 'frontier-only',
      reason: `policy_${normPolicy}`,
      enableDirectOffload: false,
      enableContextDigest: false,
      enableMultiShardPreWork: false,
      enableEffortCascade: false,
      enablePostVerify: false,
    };
  }
  if (normPreset === 'off') {
    return {
      active: false,
      effectiveTeciNodes: 0,
      effectivePreset: 'off',
      workflowMode: 'tx-off',
      reason: 'tx_off',
      enableDirectOffload: false,
      enableContextDigest: false,
      enableMultiShardPreWork: false,
      enableEffortCascade: false,
      enablePostVerify: false,
    };
  }
  if (normPreset === 'frontier') {
    return {
      active: false,
      effectiveTeciNodes: effNodes,
      effectivePreset: 'frontier',
      workflowMode: 'frontier-preset',
      reason: 'frontier_preset',
      enableDirectOffload: false,
      enableContextDigest: false,
      enableMultiShardPreWork: false,
      enableEffortCascade: false,
      enablePostVerify: false,
    };
  }
  if (highRisk) {
    return {
      active: false,
      effectiveTeciNodes: effNodes,
      effectivePreset: normPreset,
      workflowMode: 'high-stakes-fail-closed',
      reason: 'high_stakes_risk_context',
      enableDirectOffload: false,
      enableContextDigest: false,
      enableMultiShardPreWork: false,
      enableEffortCascade: false,
      enablePostVerify: false,
    };
  }

  const fullMode = Boolean(isTesiWorkflow || normPreset === 'saver');
  return {
    active: true,
    effectiveTeciNodes: effNodes,
    effectivePreset: fullMode ? 'saver' : 'auto',
    workflowMode: isTesiWorkflow ? 'te-orchestrator-teci-full' : 'quota-saver-full',
    reason: isTesiWorkflow ? 'te_orchestrator_teci_active' : 'teci_api_active',
    enableDirectOffload: fullMode,
    enableContextDigest: true,
    enableMultiShardPreWork: fullMode,
    enableEffortCascade: fullMode,
    enablePostVerify: fullMode,
  };
}

function createBoundedSlotGate({ fleetBudget = null, getLimit = () => 1, pollWaitMs = 15, signal = null } = {}) {
  const gateId = `tw_${crypto.randomBytes(4).toString('hex')}`;
  let activeLocal = 0;
  let peakConcurrent = 0;

  return {
    getPeakConcurrent: () => peakConcurrent,
    async acquire(tag = 'slot') {
      const slotKey = `teci-wf:${gateId}:${tag}`;
      while (!signal?.aborted) {
        const limit = Number(getLimit());
        if (!Number.isSafeInteger(limit) || limit <= 0) {
          return { admitted: false, reason: 'teci_api_off_0n', release: () => {} };
        }
        if (fleetBudget && typeof fleetBudget.claimTeci === 'function') {
          const claim = fleetBudget.claimTeci(slotKey, { count: 1 });
          if (claim?.admit) {
            activeLocal += 1;
            if (activeLocal > peakConcurrent) peakConcurrent = activeLocal;
            return {
              admitted: true,
              release: () => {
                activeLocal = Math.max(0, activeLocal - 1);
                fleetBudget.releaseTeci(slotKey);
              },
            };
          }
          if (claim?.limit === 0 || claim?.apiActive === false) {
            return { admitted: false, reason: 'teci_api_off_0n', release: () => {} };
          }
        } else if (activeLocal < limit) {
          activeLocal += 1;
          if (activeLocal > peakConcurrent) peakConcurrent = activeLocal;
          return {
            admitted: true,
            release: () => {
              activeLocal = Math.max(0, activeLocal - 1);
            },
          };
        }
        await new Promise((r) => setTimeout(r, pollWaitMs));
      }
      return { admitted: false, reason: 'aborted', release: () => {} };
    },
  };
}

/**
 * Context-digest offloading: compress a large file read, diff, log, traceback, handoff summary,
 * or tool/worker output via hosted TECI API BEFORE feeding it into frontier lead context.
 *
 * Strictly fail-closed:
 *   - 0n when TECI API is off (zero API calls).
 *   - Secret/auth/billing/private-key markers immediately fail closed with zero API calls.
 *   - Any TECI error, timeout, abstention, checkHostedAnswer failure, predicate failure, or
 *     non-compressing reply transparently returns the original content untouched ($0.00 saved).
 */
export async function digestContextWithTeci({
  content = '',
  files = null,
  kind = 'auto',
  query = '',
  label = 'context',
  pointer = '',
  minChars = 2400,
  maxTokens = 1600,
  teciApiEnabled = false,
  teciNodes = 0,
  activationPreset = 'auto',
  policyMode = 'auto',
  riskContext = 'standard',
  isTesiWorkflow = true,
  apiClient = null,
  fleetBudget = null,
  slotGate = null,
  verifyPredicate = null,
  recordRealOffloadOutcome = null,
  onTeciEscalation = null,
  lead = null,
  signal = null,
  timeoutMs = 12_000,
} = {}) {
  const originalContent = typeof content === 'string' ? content : '';
  const origTokens = files && typeof files === 'object'
    ? estimateTextTokens(Object.values(files).join('\n'))
    : estimateTextTokens(originalContent);

  const policy = resolveTesiTeciPolicy({
    teciApiEnabled,
    teciNodes,
    activationPreset,
    policyMode,
    riskContext,
    isTesiWorkflow,
  });

  if (!policy.active || !policy.enableContextDigest || !apiClient || typeof apiClient.placeWorker !== 'function') {
    return {
      digested: false,
      fallback: false,
      reason: !policy.active ? policy.reason : 'no_api_client',
      content: originalContent,
      digestBody: null,
      originalTokens: origTokens,
      compressedTokens: origTokens,
      tokensSaved: 0,
      compressionRatio: 1,
      latencyMs: 0,
      usage: null,
    };
  }

  // Strict fail-closed check on secrets/auth/billing/private keys BEFORE building payload
  const combinedCheck = files && typeof files === 'object'
    ? `${query || ''}\n${Object.keys(files).join('\n')}\n${Object.values(files).join('\n')}`
    : `${query || ''}\n${originalContent}`;
  if (fxContract.detectStrictSecretOrAuthRisk({ text: combinedCheck }).failClosed) {
    return {
      digested: false,
      fallback: false,
      failClosed: true,
      reason: 'strict_secret_fail_closed',
      content: originalContent,
      digestBody: null,
      originalTokens: origTokens,
      compressedTokens: origTokens,
      tokensSaved: 0,
      compressionRatio: 1,
      latencyMs: 0,
      usage: null,
    };
  }

  const req = workspaceAssist.buildContextDigestRequest(originalContent, {
    kind,
    query,
    label,
    files,
    minChars,
    maxTokens,
  });
  if (!req) {
    return {
      digested: false,
      fallback: false,
      reason: 'below_digest_threshold_or_ineligible',
      content: originalContent,
      digestBody: null,
      originalTokens: origTokens,
      compressedTokens: origTokens,
      tokensSaved: 0,
      compressionRatio: 1,
      latencyMs: 0,
      usage: null,
    };
  }

  const gate = slotGate || createBoundedSlotGate({
    fleetBudget,
    getLimit: () => policy.effectiveTeciNodes,
    signal,
  });
  const slot = await gate.acquire(`digest-${String(label || 'ctx').slice(0, 24)}`);
  if (!slot.admitted) {
    return {
      digested: false,
      fallback: false,
      reason: slot.reason || 'teci_slot_unavailable',
      content: originalContent,
      digestBody: null,
      originalTokens: req.originalTokens,
      compressedTokens: req.originalTokens,
      tokensSaved: 0,
      compressionRatio: 1,
      latencyMs: 0,
      usage: null,
    };
  }

  let apiRes = null;
  try {
    apiRes = await apiClient.placeWorker({
      contract: {
        title: req.title,
        objective: req.objective,
        mode: 'READ',
        touchedFiles: [],
        checks: ['preflight-0-open', 'read-only-guard'],
      },
      mode: 'teci-api',
      includePreview: true,
      maxTokens: Math.min(4096, Math.max(512, maxTokens * 2)),
      timeoutMs,
      signal,
    });
  } catch (err) {
    apiRes = { ok: false, fallback: true, reason: err?.message || 'teci_digest_error', latencyMs: 0 };
  } finally {
    slot.release();
  }

  const rawOut = String(apiRes?.output ?? apiRes?.text ?? '').trim();
  let rejectReason = null;
  if (!apiRes || apiRes.ok !== true || apiRes.offload === false || apiRes.fallback || apiRes.escalateFrontier || !rawOut) {
    rejectReason = apiRes?.escalateFrontier
      ? (apiRes.reason || 'escalate_frontier')
      : (apiRes?.reason || 'teci_digest_fallback');
  }

  let checkedOut = rawOut;
  if (!rejectReason && typeof fxContract.checkHostedAnswer === 'function') {
    const chk = fxContract.checkHostedAnswer(req.objective, rawOut);
    if (chk?.reason) rejectReason = chk.reason;
    else if (typeof chk?.output === 'string') checkedOut = chk.output;
  }

  let formatted = null;
  if (!rejectReason) {
    formatted = workspaceAssist.formatContextDigestBlock(checkedOut, {
      kind: req.kind,
      schema: req.schema,
      label: req.label,
      originalTokens: req.originalTokens,
      latencyMs: apiRes?.latencyMs || 0,
      pointer,
    });
    if (!formatted.ok || formatted.tokensSaved <= 0) {
      rejectReason = formatted.reason || 'no_compression_gain';
    }
  }

  if (!rejectReason && typeof verifyPredicate === 'function') {
    try {
      const pred = await verifyPredicate({
        digestBody: formatted.digestBody,
        formattedText: formatted.text,
        originalContent,
        originalTokens: formatted.originalTokens,
        compressedTokens: formatted.compressedTokens,
        kind: req.kind,
      });
      if (pred === false || (pred && pred.ok === false)) {
        rejectReason = (pred && pred.reason) || 'digest_predicate_failed';
      }
    } catch {
      rejectReason = 'digest_predicate_error';
    }
  }

  if (rejectReason) {
    if (apiRes?.escalateFrontier && typeof onTeciEscalation === 'function') {
      onTeciEscalation(rejectReason, { label, kind: req.kind });
    }
    if (typeof recordRealOffloadOutcome === 'function') {
      recordRealOffloadOutcome({
        lead,
        offloaded: false,
        fallback: true,
        isAssist: true,
        isContextDigest: true,
        taskClass: apiRes?.escalateFrontier ? 'high-stakes' : (req.taskClass || 'summarize'),
        latencyMs: apiRes?.latencyMs,
      });
    }
    return {
      digested: false,
      fallback: true,
      reason: rejectReason,
      content: originalContent,
      digestBody: null,
      originalTokens: req.originalTokens,
      compressedTokens: req.originalTokens,
      tokensSaved: 0,
      compressionRatio: 1,
      latencyMs: apiRes?.latencyMs || 0,
      usage: null,
    };
  }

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
      teciUsage: apiRes.usage || {
        prompt_tokens: formatted.originalTokens,
        completion_tokens: formatted.compressedTokens,
        total_tokens: formatted.originalTokens + formatted.compressedTokens,
      },
      taskClass: req.taskClass || 'summarize',
      latencyMs: apiRes.latencyMs,
    });
  }

  return {
    digested: true,
    fallback: false,
    reason: 'context_digested',
    content: formatted.text,
    digestBody: formatted.digestBody,
    originalTokens: formatted.originalTokens,
    compressedTokens: formatted.compressedTokens,
    tokensSaved: formatted.tokensSaved,
    compressionRatio: formatted.compressionRatio,
    latencyMs: apiRes.latencyMs || 0,
    usage: apiRes.usage || null,
  };
}

/**
 * Digest a batch of large files, logs, diffs, or tool/worker outputs in parallel,
 * bounded strictly by global `n` (`teciNodes`).
 */
export async function digestContextBatchWithTeci({
  items = [],
  teciApiEnabled = false,
  teciNodes = 0,
  activationPreset = 'auto',
  policyMode = 'auto',
  riskContext = 'standard',
  isTesiWorkflow = true,
  apiClient = null,
  fleetBudget = null,
  recordRealOffloadOutcome = null,
  onTeciEscalation = null,
  lead = null,
  signal = null,
  minChars = 2400,
  maxTokens = 1600,
  timeoutMs = 12_000,
} = {}) {
  const list = Array.isArray(items) ? items : [];
  const policy = resolveTesiTeciPolicy({
    teciApiEnabled,
    teciNodes,
    activationPreset,
    policyMode,
    riskContext,
    isTesiWorkflow,
  });

  if (!policy.active || list.length === 0) {
    return {
      active: false,
      reason: !policy.active ? policy.reason : 'empty_batch',
      items: list.map((it) => ({
        id: it?.id || it?.label || 'item',
        digested: false,
        fallback: false,
        reason: !policy.active ? policy.reason : 'empty_batch',
        content: typeof it?.content === 'string' ? it.content : '',
        originalTokens: estimateTextTokens(it?.content || ''),
        compressedTokens: estimateTextTokens(it?.content || ''),
        tokensSaved: 0,
      })),
      digestedCount: 0,
      fallbackCount: 0,
      skippedCount: list.length,
      peakConcurrent: 0,
      totalOriginalTokens: 0,
      totalCompressedTokens: 0,
      totalTokensSaved: 0,
    };
  }

  const sharedGate = createBoundedSlotGate({
    fleetBudget,
    getLimit: () => policy.effectiveTeciNodes,
    signal,
  });

  const results = await Promise.all(list.map(async (item, idx) => {
    const id = String(item?.id || item?.label || `artifact-${idx + 1}`);
    const res = await digestContextWithTeci({
      content: item?.content || '',
      files: item?.files || null,
      kind: item?.kind || 'auto',
      query: item?.query || '',
      label: item?.label || id,
      pointer: item?.pointer || '',
      minChars: item?.minChars ?? minChars,
      maxTokens: item?.maxTokens ?? maxTokens,
      teciApiEnabled,
      teciNodes,
      activationPreset,
      policyMode,
      riskContext,
      isTesiWorkflow,
      apiClient,
      fleetBudget,
      slotGate: sharedGate,
      verifyPredicate: item?.verifyPredicate || null,
      recordRealOffloadOutcome,
      onTeciEscalation,
      lead,
      signal,
      timeoutMs,
    });
    return { id, ...res };
  }));

  let digestedCount = 0;
  let fallbackCount = 0;
  let skippedCount = 0;
  let totalOriginalTokens = 0;
  let totalCompressedTokens = 0;
  let totalTokensSaved = 0;
  for (const r of results) {
    if (r.digested) {
      digestedCount += 1;
      totalOriginalTokens += r.originalTokens;
      totalCompressedTokens += r.compressedTokens;
      totalTokensSaved += r.tokensSaved;
    } else if (r.fallback) {
      fallbackCount += 1;
    } else {
      skippedCount += 1;
    }
  }

  return {
    active: true,
    reason: 'batch_complete',
    items: results,
    digestedCount,
    fallbackCount,
    skippedCount,
    peakConcurrent: sharedGate.getPeakConcurrent(),
    totalOriginalTokens,
    totalCompressedTokens,
    totalTokensSaved,
  };
}

/**
 * Plan a full TE-orchestrator + TECI workflow run.
 * Decides cleanly among:
 *   - `frontier-only` (0n when TECI API off, frontier preset, or high-stakes fail-closed)
 *   - `direct-teci` (100% zero-frontier read-only deterministic or workspace-assist answer)
 *   - `multi-shard` (parallel Wave-1 TECI localization/AST/lint/digest/draft shards +
 *                    compressed frontier core + Wave-3 TECI post-verification)
 */
export function planTesiTeciWorkflow(input = {}, opts = {}) {
  const objective = String(input?.objective || input?.promptText || input?.text || input?.title || '').trim();
  const mode = String(input?.mode || 'ACT').trim().toUpperCase() === 'READ' ? 'READ' : 'ACT';
  const cwd = input?.cwd || input?.scope?.folder || opts.workspaceDir || null;
  const artifacts = Array.isArray(input?.artifacts) ? input.artifacts : [];
  const hasExplicitStructure = Boolean(
    (Array.isArray(input?.nodes) && input.nodes.length > 0)
    || (Array.isArray(input?.subtasks) && input.subtasks.length > 0)
    || (Array.isArray(input?.compose) && input.compose.length > 0)
  );

  const policy = resolveTesiTeciPolicy({
    teciApiEnabled: opts.teciApiEnabled,
    teciNodes: opts.teciNodes,
    activationPreset: opts.activationPreset ?? opts.preset ?? 'auto',
    policyMode: opts.policyMode || 'auto',
    riskContext: opts.riskContext || 'standard',
    isTesiWorkflow: opts.isTesiWorkflow !== false,
  });

  if (!policy.active) {
    const offPlan = buildQuotaSaverSplitPlan(input, {
      ...opts,
      preset: policy.effectivePreset,
      teciApiEnabled: false,
      teciNodes: 0,
      tesiWorkflow: false,
      workspaceDir: cwd,
    });
    return {
      schema: 'teharness.tesi_teci_workflow.plan.v1',
      strategy: 'frontier-only',
      policy,
      zeroTeciCallsEnforced: true,
      failClosed: policy.workflowMode === 'high-stakes-fail-closed',
      failClosedReason: policy.workflowMode === 'high-stakes-fail-closed' ? policy.reason : null,
      directJob: null,
      splitPlan: offPlan,
      artifactCount: artifacts.length,
      effortRouting: false,
    };
  }

  // Fail-closed strict high-stakes check across workflow objective + tags
  const strictRisk = fxContract.detectStrictSecretOrAuthRisk({
    text: objective,
    tags: Array.isArray(input?.tags) ? input.tags : [],
  });
  const preflight = fxContract.preflightContract({
    title: input?.title || objective.slice(0, 72),
    objective,
    mode,
    touchedFiles: Array.isArray(input?.touchedFiles) ? input.touchedFiles : [],
    checks: Array.isArray(input?.checks) ? input.checks : [],
    tags: Array.isArray(input?.tags) ? input.tags : [],
    autoFillChecks: true,
  });

  if (strictRisk.failClosed || (preflight.failClosed && !fxContract.isStructuredTeciEnvelope(objective) && !hasExplicitStructure)) {
    const fcPlan = buildQuotaSaverSplitPlan(input, {
      ...opts,
      preset: 'frontier',
      teciApiEnabled: false,
      teciNodes: 0,
      tesiWorkflow: false,
      workspaceDir: cwd,
    });
    return {
      schema: 'teharness.tesi_teci_workflow.plan.v1',
      strategy: 'frontier-only',
      policy: { ...policy, active: false, reason: strictRisk.reason || preflight.highStakes.reason || 'high_stakes_fail_closed' },
      zeroTeciCallsEnforced: true,
      failClosed: true,
      failClosedReason: strictRisk.reason || preflight.highStakes.reason || 'HIGH_STAKES',
      directJob: null,
      splitPlan: fcPlan,
      artifactCount: artifacts.length,
      effortRouting: false,
    };
  }

  // Direct zero-frontier offload check for pure READ / self-contained tasks with no subtasks
  if (!hasExplicitStructure && artifacts.length === 0 && policy.enableDirectOffload) {
    const isStruct = fxContract.isStructuredTeciEnvelope(objective);
    const isSelfContained = mode === 'READ' && fxContract.isSelfContainedSaverTask(objective);
    if (isStruct || isSelfContained) {
      return {
        schema: 'teharness.tesi_teci_workflow.plan.v1',
        strategy: 'direct-teci',
        policy,
        zeroTeciCallsEnforced: false,
        failClosed: false,
        failClosedReason: null,
        directJob: {
          kind: isStruct ? 'structured-envelope' : 'self-contained',
          taskClass: isStruct ? (fxContract.STRUCTURED_TECI_ENVELOPE_SCHEMAS[isStruct] || 'verify-draft') : 'verify-draft',
          title: String(input?.title || objective.slice(0, 80)),
          objective,
          formatOutput: (out) => String(out || '').trim(),
        },
        splitPlan: null,
        artifactCount: 0,
        effortRouting: false,
      };
    }
    if (mode === 'READ' && cwd) {
      const wsDirect = workspaceAssist.buildDirectSaverWorkspaceOffload(objective, cwd);
      if (wsDirect) {
        return {
          schema: 'teharness.tesi_teci_workflow.plan.v1',
          strategy: 'direct-teci',
          policy,
          zeroTeciCallsEnforced: false,
          failClosed: false,
          failClosedReason: null,
          directJob: wsDirect,
          splitPlan: null,
          artifactCount: 0,
          effortRouting: false,
        };
      }
    }
  }

  const splitPlan = buildQuotaSaverSplitPlan(input, {
    ...opts,
    preset: policy.effectivePreset,
    teciApiEnabled: true,
    teciNodes: policy.effectiveTeciNodes,
    tesiWorkflow: true,
    workspaceDir: cwd,
  });

  return {
    schema: 'teharness.tesi_teci_workflow.plan.v1',
    strategy: 'multi-shard',
    policy,
    zeroTeciCallsEnforced: false,
    failClosed: false,
    failClosedReason: null,
    directJob: null,
    splitPlan,
    artifactCount: artifacts.length,
    effortRouting: Boolean(policy.enableEffortCascade && objective.length >= 10),
  };
}

/**
 * Execute a full TE-orchestrator + TECI workflow with:
 *   - Strict 0n enforcement when off
 *   - Direct zero-frontier execution (with fail-closed frontier fallback)
 *   - Parallel artifact context-digest offloading (bounded by n)
 *   - Effort cascade routing (`teci.route_effort.v1`)
 *   - Multi-shard Fleet Quota-Saver execution (bounded by n, automatic dep compression, fail-closed fallback)
 *   - Crisp measured telemetry proving real frontier tokens preserved
 */
export async function executeTesiTeciWorkflow({
  input = {},
  cwd = null,
  teciApiEnabled = false,
  teciNodes = 0,
  activationPreset = 'auto',
  policyMode = 'auto',
  riskContext = 'standard',
  isTesiWorkflow = true,
  apiClient = null,
  fleetBudget = null,
  getEffectiveTeciNodes = null,
  executeFrontierNode,
  verifySubtaskChecks = null,
  recordRealOffloadOutcome = null,
  onTeciEscalation = null,
  onTeciSuccess = null,
  lead = null,
  signal = null,
  contextDigestThresholdChars = 2400,
} = {}) {
  if (typeof executeFrontierNode !== 'function') {
    throw new Error('executeTesiTeciWorkflow requires executeFrontierNode.');
  }

  const resolvedCwd = cwd || input?.cwd || input?.scope?.folder || process.cwd();
  const resolveLiveNodes = typeof getEffectiveTeciNodes === 'function'
    ? () => clampTeciNodes(getEffectiveTeciNodes(), teciApiEnabled)
    : () => clampTeciNodes(teciNodes, teciApiEnabled);

  const plan = planTesiTeciWorkflow({ ...input, cwd: resolvedCwd }, {
    teciApiEnabled,
    teciNodes: resolveLiveNodes(),
    activationPreset,
    policyMode,
    riskContext,
    isTesiWorkflow,
    workspaceDir: resolvedCwd,
  });

  // 1. Frontier-only (0n / high-stakes fail-closed / frontier preset) -> ZERO TECI API calls!
  if (plan.strategy === 'frontier-only' || !apiClient) {
    const exec = await executeQuotaSaverSplitPlan({
      plan: plan.splitPlan,
      cwd: resolvedCwd,
      apiClient: null,
      fleetBudget: null,
      getEffectiveTeciNodes: () => 0,
      executeFrontierNode,
      verifySubtaskChecks,
      recordRealOffloadOutcome,
      lead,
      signal,
      compressDependencyOutputs: false,
    });
    return {
      ok: exec.ok,
      strategy: 'frontier-only',
      plan,
      results: exec.results,
      digestedArtifacts: [],
      suggestedCliEffort: null,
      telemetry: {
        teciActive: false,
        zeroTeciCallsEnforced: true,
        effectiveTeciNodes: 0,
        peakTeciConcurrent: 0,
        totalSubtasks: exec.metrics.totalNodes,
        teciCompleted: 0,
        frontierDirect: exec.metrics.frontierDirect,
        frontierFallbacks: 0,
        offloadPct: 0,
        teciTokensTotal: 0,
        contextDigestCalls: 0,
        contextOriginalTokens: 0,
        contextCompressedTokens: 0,
        contextTokensSaved: 0,
        frontierTokensUsed: exec.metrics.frontierTokensTotal,
        frontierTokensSaved: 0,
        estimatedQuotaPreservedPct: 0,
        suggestedCliEffort: null,
        fallbackReasons: [],
      },
    };
  }

  // 2. Direct zero-frontier TECI answer (with automatic fail-closed fallback to frontier!)
  if (plan.strategy === 'direct-teci' && plan.directJob) {
    const job = plan.directJob;
    const gate = createBoundedSlotGate({ fleetBudget, getLimit: resolveLiveNodes, signal });
    const slot = await gate.acquire('direct');
    let teciRes = null;
    if (slot.admitted) {
      try {
        teciRes = await apiClient.placeWorker({
          contract: {
            title: job.title,
            objective: job.objective,
            mode: 'READ',
            touchedFiles: [],
            checks: Array.isArray(input?.checks) && input.checks.length ? input.checks : ['preflight-0-open', 'read-only-guard'],
          },
          mode: 'teci-api',
          includePreview: true,
          maxTokens: 4096,
          timeoutMs: 15_000,
          signal,
        });
      } catch (err) {
        teciRes = { ok: false, fallback: true, reason: err?.message || 'teci_direct_error' };
      } finally {
        slot.release();
      }
    } else {
      teciRes = { ok: false, fallback: true, reason: slot.reason || 'teci_api_off_0n' };
    }

    const rawOut = String(teciRes?.output ?? teciRes?.text ?? '').trim();
    let rejectReason = null;
    if (!teciRes || teciRes.ok !== true || teciRes.offload === false || teciRes.fallback || teciRes.escalateFrontier || !rawOut) {
      rejectReason = teciRes?.escalateFrontier ? (teciRes.reason || 'escalate_frontier') : (teciRes?.reason || 'teci_fallback');
    }
    let verifiedOut = rawOut;
    if (!rejectReason && typeof fxContract.checkHostedAnswer === 'function') {
      const chk = fxContract.checkHostedAnswer(job.objective, rawOut);
      if (chk?.reason) rejectReason = chk.reason;
      else if (typeof chk?.output === 'string') verifiedOut = chk.output;
    }
    let formatted = '';
    if (!rejectReason) {
      formatted = typeof job.formatOutput === 'function' ? job.formatOutput(verifiedOut) : verifiedOut;
      if (!String(formatted || '').trim()) rejectReason = 'empty_formatted_output';
    }
    if (!rejectReason && typeof verifySubtaskChecks === 'function' && Array.isArray(input?.checks) && input.checks.length > 0) {
      const checkOutcome = await verifySubtaskChecks({
        node: { id: 'direct-1', title: job.title, checks: input.checks, route: 'teci' },
        output: formatted,
        cwd: resolvedCwd,
      });
      if (checkOutcome && checkOutcome.ok === false) {
        rejectReason = checkOutcome.reason || 'subtask_check_failed';
      }
    }

    if (!rejectReason) {
      const { totalTok } = extractUsageTokens(teciRes.usage);
      if (typeof onTeciSuccess === 'function') onTeciSuccess();
      if (typeof recordRealOffloadOutcome === 'function') {
        recordRealOffloadOutcome({
          lead,
          offloaded: true,
          fallback: false,
          isWorkflowSubtask: true,
          teciUsage: teciRes.usage,
          taskClass: job.taskClass || 'verify-draft',
          latencyMs: teciRes.latencyMs,
        });
      }
      return {
        ok: true,
        strategy: 'direct-teci',
        plan,
        results: [{
          id: 'direct-1',
          title: job.title,
          plannedRoute: 'teci',
          actualRoute: 'teci',
          teciKind: job.kind,
          fallbackFrom: null,
          fallbackReason: null,
          ok: true,
          output: scrubSecrets(String(formatted)),
          usage: teciRes.usage || null,
          latencyMs: teciRes.latencyMs ?? null,
        }],
        digestedArtifacts: [],
        suggestedCliEffort: null,
        telemetry: {
          teciActive: true,
          zeroTeciCallsEnforced: false,
          effectiveTeciNodes: resolveLiveNodes(),
          peakTeciConcurrent: Math.max(1, gate.getPeakConcurrent()),
          totalSubtasks: 1,
          teciCompleted: 1,
          frontierDirect: 0,
          frontierFallbacks: 0,
          offloadPct: 100,
          teciTokensTotal: totalTok,
          contextDigestCalls: 0,
          contextOriginalTokens: 0,
          contextCompressedTokens: 0,
          contextTokensSaved: 0,
          frontierTokensUsed: 0,
          frontierTokensSaved: totalTok,
          estimatedQuotaPreservedPct: 100,
          suggestedCliEffort: null,
          fallbackReasons: [],
        },
      };
    }

    // Direct TECI failed/abstained -> fail-closed frontier fallback ($0.00 saved)
    if (teciRes?.escalateFrontier && typeof onTeciEscalation === 'function') {
      onTeciEscalation(rejectReason, { id: 'direct-1', title: job.title });
    }
    if (typeof recordRealOffloadOutcome === 'function') {
      recordRealOffloadOutcome({
        lead,
        offloaded: false,
        fallback: true,
        isWorkflowSubtask: true,
        taskClass: teciRes?.escalateFrontier ? 'high-stakes' : (job.taskClass || 'verify-draft'),
        latencyMs: teciRes?.latencyMs,
      });
    }
    const fNode = {
      id: 'direct-1',
      title: job.title,
      objective: String(input?.objective || input?.promptText || job.objective),
      mode: input?.mode || 'READ',
      scope: input?.scope || { mode: 'folder', access: 'read-only', folder: resolvedCwd },
      checks: Array.isArray(input?.checks) ? input.checks : [],
      route: 'frontier',
    };
    const fRes = await executeFrontierNode({
      node: fNode,
      cwd: resolvedCwd,
      dependencyOutputs: [],
      fallbackFrom: 'teci',
      fallbackReason: rejectReason,
      signal,
    });
    const fTok = extractUsageTokens(fRes?.usage).totalTok;
    return {
      ok: fRes?.ok !== false,
      strategy: 'direct-teci',
      plan,
      results: [{
        id: 'direct-1',
        title: job.title,
        plannedRoute: 'teci',
        actualRoute: 'frontier',
        fallbackFrom: 'teci',
        fallbackReason: rejectReason,
        ok: fRes?.ok !== false,
        output: scrubSecrets(String(fRes?.output ?? fRes?.text ?? '')),
        usage: fRes?.usage || null,
        error: fRes?.error || null,
      }],
      digestedArtifacts: [],
      suggestedCliEffort: null,
      telemetry: {
        teciActive: true,
        zeroTeciCallsEnforced: false,
        effectiveTeciNodes: resolveLiveNodes(),
        peakTeciConcurrent: gate.getPeakConcurrent(),
        totalSubtasks: 1,
        teciCompleted: 0,
        frontierDirect: 0,
        frontierFallbacks: 1,
        offloadPct: 0,
        teciTokensTotal: 0,
        contextDigestCalls: 0,
        contextOriginalTokens: 0,
        contextCompressedTokens: 0,
        contextTokensSaved: 0,
        frontierTokensUsed: fTok,
        frontierTokensSaved: 0,
        estimatedQuotaPreservedPct: 0,
        suggestedCliEffort: null,
        fallbackReasons: [rejectReason],
      },
    };
  }

  // 3. Multi-shard full workflow: parallel artifact context-digest + effort cascade + Quota-Saver DAG
  const artifacts = Array.isArray(input?.artifacts) ? input.artifacts : [];
  let suggestedCliEffort = null;
  let effortHintText = '';
  let effortTokens = 0;

  const [artifactBatch] = await Promise.all([
    artifacts.length > 0
      ? digestContextBatchWithTeci({
          items: artifacts,
          teciApiEnabled,
          teciNodes: resolveLiveNodes(),
          activationPreset: plan.policy.effectivePreset,
          policyMode,
          riskContext,
          isTesiWorkflow,
          apiClient,
          fleetBudget,
          recordRealOffloadOutcome,
          onTeciEscalation,
          lead,
          signal,
          minChars: contextDigestThresholdChars,
        })
      : Promise.resolve({
          items: [],
          digestedCount: 0,
          fallbackCount: 0,
          peakConcurrent: 0,
          totalOriginalTokens: 0,
          totalCompressedTokens: 0,
          totalTokensSaved: 0,
        }),
    (async () => {
      if (!plan.effortRouting || resolveLiveNodes() <= 0) return;
      const env = workspaceAssist.buildPreTurnRouteEffortEnvelope(input?.objective || input?.promptText || '');
      if (!env) return;
      try {
        const effRes = await apiClient.placeWorker({
          contract: {
            title: 'TE Workflow Effort Cascade Router',
            objective: env,
            mode: 'READ',
            touchedFiles: [],
            checks: ['preflight-0-open', 'read-only-guard'],
          },
          mode: 'teci-api',
          includePreview: true,
          maxTokens: 1024,
          timeoutMs: 6000,
          signal,
        });
        if (effRes?.ok && effRes.offload !== false && !effRes.fallback && !effRes.escalateFrontier && effRes.output) {
          const parsed = workspaceAssist.parseRouteEffortHint(effRes.output);
          if (parsed) {
            suggestedCliEffort = parsed.suggestedCliEffort || null;
            effortHintText = parsed.hint || '';
            effortTokens = extractUsageTokens(effRes.usage).totalTok;
            if (typeof recordRealOffloadOutcome === 'function') {
              recordRealOffloadOutcome({
                lead,
                offloaded: true,
                fallback: false,
                isAssist: true,
                effortDowngraded: Boolean(suggestedCliEffort === 'low' || suggestedCliEffort === 'medium'),
                teciUsage: effRes.usage,
                taskClass: 'triage',
                latencyMs: effRes.latencyMs,
              });
            }
          }
        }
      } catch { /* fail-open cleanly */ }
    })(),
  ]);

  const artifactDeps = (artifactBatch.items || []).map((a) => ({
    id: `artifact:${a.id}`,
    route: a.digested ? 'teci' : 'raw',
    digested: Boolean(a.digested),
    output: a.content,
  }));

  const wrappedFrontier = async (fArgs) => executeFrontierNode({
    ...fArgs,
    dependencyOutputs: [...artifactDeps, ...(fArgs.dependencyOutputs || [])],
    suggestedCliEffort,
    effortHint: effortHintText,
  });

  const exec = await executeQuotaSaverSplitPlan({
    plan: plan.splitPlan,
    cwd: resolvedCwd,
    apiClient,
    fleetBudget,
    getEffectiveTeciNodes: resolveLiveNodes,
    executeFrontierNode: wrappedFrontier,
    verifySubtaskChecks,
    recordRealOffloadOutcome,
    onTeciEscalation,
    onTeciSuccess,
    lead,
    signal,
    compressDependencyOutputs: true,
    contextDigestThresholdChars,
  });

  const totalContextOriginal = (artifactBatch.totalOriginalTokens || 0) + (exec.metrics.contextOriginalTokens || 0);
  const totalContextCompressed = (artifactBatch.totalCompressedTokens || 0) + (exec.metrics.contextCompressedTokens || 0);
  const totalContextSaved = (artifactBatch.totalTokensSaved || 0) + (exec.metrics.contextTokensSaved || 0);
  const totalContextCalls = (artifactBatch.digestedCount || 0) + (exec.metrics.contextDigestCalls || 0);
  const teciTokensTotal = (exec.metrics.teciTokensTotal || 0) + effortTokens;
  const frontierTokensUsed = exec.metrics.frontierTokensTotal || 0;
  const frontierTokensSaved = teciTokensTotal + totalContextSaved;
  const denom = frontierTokensUsed + frontierTokensSaved;
  const estimatedQuotaPreservedPct = denom > 0
    ? Number(((frontierTokensSaved / denom) * 100).toFixed(1))
    : exec.metrics.teciSharePct;
  const fallbackReasons = exec.results
    .filter((r) => r?.fallbackFrom === 'teci' && r?.fallbackReason)
    .map((r) => `${r.id}:${r.fallbackReason}`);

  return {
    ok: exec.ok,
    strategy: 'multi-shard',
    plan,
    results: exec.results,
    digestedArtifacts: artifactBatch.items || [],
    suggestedCliEffort,
    telemetry: {
      teciActive: true,
      zeroTeciCallsEnforced: false,
      effectiveTeciNodes: resolveLiveNodes(),
      peakTeciConcurrent: Math.max(exec.metrics.peakTeciConcurrent || 0, artifactBatch.peakConcurrent || 0),
      totalSubtasks: exec.metrics.totalNodes,
      teciCompleted: exec.metrics.teciCompleted,
      frontierDirect: exec.metrics.frontierDirect,
      frontierFallbacks: exec.metrics.frontierFallbacks,
      offloadPct: exec.metrics.teciSharePct,
      teciTokensTotal,
      contextDigestCalls: totalContextCalls,
      contextOriginalTokens: totalContextOriginal,
      contextCompressedTokens: totalContextCompressed,
      contextTokensSaved: totalContextSaved,
      frontierTokensUsed,
      frontierTokensSaved,
      estimatedQuotaPreservedPct,
      suggestedCliEffort,
      fallbackReasons,
    },
  };
}

/**
 * Create the standardized hook bundle for `tesi-orchestrator.mjs`'s `registerTesiTeciHooks(hooks)`.
 * Every hook strictly respects D275 (0n no-op when TECI API is off) and fails closed cleanly.
 */
export function createTesiTeciHooks(defaults = {}) {
  return {
    async planWorkflowOffload(ctx = {}) {
      const merged = { ...defaults, ...ctx };
      const {
        lead = null,
        promptText = '',
        mode = 'ACT',
        teciApiEnabled = false,
        teciNodes = 0,
        activationPreset = 'auto',
        policyMode = 'auto',
        riskContext = 'standard',
        workspace = null,
        apiClient = null,
        fleetBudget = null,
        recordRealOffloadOutcome = null,
        signal = null,
      } = merged;

      const policy = resolveTesiTeciPolicy({
        teciApiEnabled,
        teciNodes,
        activationPreset,
        policyMode,
        riskContext,
        isTesiWorkflow: true,
      });

      if (!policy.active || !apiClient || typeof apiClient.placeWorker !== 'function') {
        return {
          active: false,
          directAnswer: null,
          directUsage: null,
          directTaskClass: null,
          directLatencyMs: 0,
          promptAddon: '',
          suggestedCliEffort: null,
          splitPlan: null,
          metrics: { effectiveTeciNodes: 0, teciCompleted: 0, contextTokensSaved: 0 },
          fallbackReason: !policy.active ? policy.reason : 'no_api_client',
        };
      }

      const plan = planTesiTeciWorkflow({
        objective: promptText,
        mode,
        cwd: workspace || lead?.workspace || null,
        scope: workspace ? { mode: 'folder', access: mode === 'READ' ? 'read-only' : 'read-write', folder: workspace } : null,
      }, {
        teciApiEnabled: true,
        teciNodes: policy.effectiveTeciNodes,
        activationPreset: policy.effectivePreset,
        policyMode,
        riskContext,
        isTesiWorkflow: true,
        workspaceDir: workspace || lead?.workspace || null,
      });

      if (plan.failClosed || !plan.policy.active) {
        return {
          active: false,
          directAnswer: null,
          directUsage: null,
          directTaskClass: null,
          directLatencyMs: 0,
          promptAddon: '',
          suggestedCliEffort: null,
          splitPlan: plan.splitPlan,
          metrics: { effectiveTeciNodes: 0, teciCompleted: 0, contextTokensSaved: 0 },
          fallbackReason: plan.failClosedReason || plan.policy.reason,
        };
      }

      // Direct zero-frontier answer path for pure READ / self-contained prompts
      if (plan.strategy === 'direct-teci' && plan.directJob) {
        const job = plan.directJob;
        try {
          const dRes = await apiClient.placeWorker({
            contract: {
              title: job.title,
              objective: job.objective,
              mode: 'READ',
              touchedFiles: [],
              checks: ['preflight-0-open', 'read-only-guard'],
            },
            mode: 'teci-api',
            includePreview: true,
            maxTokens: 4096,
            timeoutMs: 12_000,
            signal,
          });
          const rawOut = String(dRes?.output ?? dRes?.text ?? '').trim();
          const okApi = Boolean(dRes && dRes.ok === true && dRes.offload !== false && !dRes.fallback && !dRes.escalateFrontier && rawOut);
          const chk = okApi && typeof fxContract.checkHostedAnswer === 'function'
            ? fxContract.checkHostedAnswer(job.objective, rawOut)
            : { output: rawOut };
          const formatted = okApi && !chk?.reason
            ? (typeof job.formatOutput === 'function' ? job.formatOutput(chk?.output ?? rawOut) : (chk?.output ?? rawOut))
            : '';
          if (String(formatted || '').trim()) {
            return {
              active: true,
              directAnswer: scrubSecrets(String(formatted).trim()),
              directUsage: dRes.usage || null,
              directTaskClass: job.taskClass || 'verify-draft',
              directLatencyMs: dRes.latencyMs || 0,
              promptAddon: '',
              suggestedCliEffort: null,
              splitPlan: null,
              metrics: {
                effectiveTeciNodes: policy.effectiveTeciNodes,
                teciCompleted: 1,
                teciTokensTotal: extractUsageTokens(dRes.usage).totalTok,
                contextTokensSaved: 0,
              },
              fallbackReason: null,
            };
          }
          if (typeof recordRealOffloadOutcome === 'function') {
            recordRealOffloadOutcome({
              lead,
              offloaded: false,
              fallback: true,
              isWorkflowSubtask: true,
              taskClass: dRes?.escalateFrontier ? 'high-stakes' : (job.taskClass || 'verify-draft'),
              latencyMs: dRes?.latencyMs,
            });
          }
        } catch {
          if (typeof recordRealOffloadOutcome === 'function') {
            recordRealOffloadOutcome({ lead, offloaded: false, fallback: true, isWorkflowSubtask: true, taskClass: job.taskClass || 'verify-draft' });
          }
        }
      }

      // Parallel pre-frontier TECI assist wave (bounded by global n!)
      const gate = createBoundedSlotGate({ fleetBudget, getLimit: () => policy.effectiveTeciNodes, signal });
      const cwd = workspace || lead?.workspace || null;
      const addons = [];
      let suggestedCliEffort = null;
      let teciCompleted = 0;
      let teciTokensTotal = 0;

      const runAssist = async (tag, title, objective, taskClass, onOk, timeoutMs = 8000) => {
        const slot = await gate.acquire(tag);
        if (!slot.admitted) return;
        let res = null;
        try {
          res = await apiClient.placeWorker({
            contract: { title, objective, mode: 'READ', touchedFiles: [], checks: ['preflight-0-open', 'read-only-guard'] },
            mode: 'teci-api',
            includePreview: true,
            maxTokens: 2048,
            timeoutMs,
            signal,
          });
        } catch {
          res = { ok: false, fallback: true, reason: 'assist_error' };
        } finally {
          slot.release();
        }
        if (res?.ok && res.offload !== false && !res.fallback && !res.escalateFrontier && res.output) {
          const accepted = onOk(res);
          if (accepted) {
            teciCompleted += 1;
            teciTokensTotal += extractUsageTokens(res.usage).totalTok;
            if (typeof recordRealOffloadOutcome === 'function') {
              recordRealOffloadOutcome({
                lead,
                offloaded: true,
                fallback: false,
                isAssist: true,
                isWorkflowSubtask: true,
                effortDowngraded: tag === 'effort' && Boolean(suggestedCliEffort === 'low' || suggestedCliEffort === 'medium'),
                teciUsage: res.usage,
                taskClass,
                latencyMs: res.latencyMs,
              });
            }
          }
        }
      };

      const tasks = [];
      const locPkg = cwd ? workspaceAssist.buildPreTurnLocalizationEnvelope(promptText, cwd, { preset: 'saver' }) : null;
      if (locPkg) {
        tasks.push(runAssist('localize', 'TE Pre-Turn Localization', locPkg.envelope, 'summarize', (res) => {
          const hint = workspaceAssist.formatLocalizationHint(res.output, { scannedFiles: locPkg.scannedFiles, latencyMs: res.latencyMs });
          if (!hint) return false;
          addons.push(hint);
          return true;
        }));
      }
      const digReq = workspaceAssist.buildPreTurnDigestRequest(promptText, cwd, { includeDirtyGitDiff: Boolean(cwd), preset: 'saver' });
      if (digReq) {
        tasks.push(runAssist('digest', `TE Pre-Turn Digest (${digReq.kind})`, digReq.objective, digReq.taskClass || 'summarize', (res) => {
          const hint = workspaceAssist.formatPreDigestHint(res.output, { kind: digReq.kind, latencyMs: res.latencyMs });
          if (!hint) return false;
          addons.push(hint);
          return true;
        }));
      }
      const inspReqs = (cwd && typeof workspaceAssist.buildPreTurnInspectRequests === 'function')
        ? workspaceAssist.buildPreTurnInspectRequests(promptText, cwd, {
            maxFiles: Math.min(3, Math.max(1, policy.effectiveTeciNodes || 1)),
            knownFiles: locPkg?.files || null,
            preset: 'saver',
          })
        : (cwd && workspaceAssist.buildPreTurnInspectRequest(promptText, cwd) ? [workspaceAssist.buildPreTurnInspectRequest(promptText, cwd)] : []);
      for (const inspReq of inspReqs) {
        tasks.push(runAssist('inspect', `TE Pre-Turn Inspect (${inspReq.kind})`, inspReq.objective, inspReq.taskClass || 'code-micro', (res) => {
          const hint = workspaceAssist.formatPreInspectHint(res.output, { file: inspReq.file, kind: inspReq.kind, latencyMs: res.latencyMs });
          if (!hint) return false;
          addons.push(hint);
          return true;
        }));
      }
      const effEnv = workspaceAssist.buildPreTurnRouteEffortEnvelope(promptText);
      if (effEnv) {
        tasks.push(runAssist('effort', 'TE Effort Cascade Router', effEnv, 'triage', (res) => {
          const parsed = workspaceAssist.parseRouteEffortHint(res.output);
          if (!parsed) return false;
          suggestedCliEffort = parsed.suggestedCliEffort || null;
          addons.push(parsed.hint);
          return true;
        }, 6000));
      }

      await Promise.allSettled(tasks);

      return {
        active: true,
        directAnswer: null,
        directUsage: null,
        directTaskClass: null,
        directLatencyMs: 0,
        promptAddon: addons.join(''),
        suggestedCliEffort,
        splitPlan: plan.splitPlan,
        metrics: {
          effectiveTeciNodes: policy.effectiveTeciNodes,
          peakTeciConcurrent: gate.getPeakConcurrent(),
          teciCompleted,
          teciTokensTotal,
          contextTokensSaved: 0,
        },
        fallbackReason: null,
      };
    },

    async digestContextForLead(ctx = {}) {
      const merged = { ...defaults, ...ctx };
      const {
        lead = null,
        promptText = '',
        handoffContext = '',
        boardContext = '',
        workerResults = null,
        teciApiEnabled = false,
        teciNodes = 0,
        activationPreset = 'auto',
        policyMode = 'auto',
        riskContext = 'standard',
        apiClient = null,
        fleetBudget = null,
        recordRealOffloadOutcome = null,
        signal = null,
        minChars = 2400,
      } = merged;

      const policy = resolveTesiTeciPolicy({
        teciApiEnabled,
        teciNodes,
        activationPreset,
        policyMode,
        riskContext,
        isTesiWorkflow: true,
      });

      if (!policy.active || !apiClient) {
        return {
          digested: false,
          handoffContext,
          boardContext,
          workerResults,
          originalTokens: 0,
          compressedTokens: 0,
          tokensSaved: 0,
          latencyMs: 0,
          fallbackReason: !policy.active ? policy.reason : 'no_api_client',
        };
      }

      const items = [];
      if (typeof handoffContext === 'string' && handoffContext.length >= minChars) {
        items.push({ id: 'handoff', label: 'handoff-context', kind: 'auto', query: promptText, content: handoffContext, minChars });
      }
      if (typeof boardContext === 'string' && boardContext.length >= minChars) {
        items.push({ id: 'board', label: 'shared-board', kind: 'auto', query: promptText, content: boardContext, minChars });
      }
      if (Array.isArray(workerResults)) {
        workerResults.forEach((wr, idx) => {
          const body = typeof wr === 'string' ? wr : String(wr?.output || wr?.summary || '');
          if (body.length >= minChars) {
            items.push({
              id: `worker:${idx}`,
              label: typeof wr === 'object' && wr?.name ? wr.name : `worker-${idx + 1}`,
              kind: 'auto',
              query: promptText,
              content: body,
              pointer: typeof wr === 'object' && wr?.resultCommand ? wr.resultCommand : '',
              minChars,
            });
          }
        });
      }

      if (items.length === 0) {
        return {
          digested: false,
          handoffContext,
          boardContext,
          workerResults,
          originalTokens: 0,
          compressedTokens: 0,
          tokensSaved: 0,
          latencyMs: 0,
          fallbackReason: null,
        };
      }

      const started = Date.now();
      const batch = await digestContextBatchWithTeci({
        items,
        teciApiEnabled: true,
        teciNodes: policy.effectiveTeciNodes,
        activationPreset: policy.effectivePreset,
        policyMode,
        riskContext,
        isTesiWorkflow: true,
        apiClient,
        fleetBudget,
        recordRealOffloadOutcome,
        lead,
        signal,
        minChars,
      });

      const byId = new Map(batch.items.map((r) => [r.id, r]));
      const nextHandoff = byId.has('handoff') && byId.get('handoff').digested
        ? byId.get('handoff').content
        : handoffContext;
      const nextBoard = byId.has('board') && byId.get('board').digested
        ? byId.get('board').content
        : boardContext;
      const nextWorkerResults = Array.isArray(workerResults)
        ? workerResults.map((wr, idx) => {
            const hit = byId.get(`worker:${idx}`);
            if (!hit || !hit.digested) return wr;
            if (typeof wr === 'string') return hit.content;
            return { ...wr, output: hit.content, summary: hit.content, digestedByTeci: true, tokensSaved: hit.tokensSaved };
          })
        : workerResults;

      const firstFallback = batch.items.find((r) => r.fallback)?.reason || null;
      return {
        digested: batch.digestedCount > 0,
        handoffContext: nextHandoff,
        boardContext: nextBoard,
        workerResults: nextWorkerResults,
        originalTokens: batch.totalOriginalTokens,
        compressedTokens: batch.totalCompressedTokens,
        tokensSaved: batch.totalTokensSaved,
        latencyMs: Math.max(0, Date.now() - started),
        fallbackReason: batch.digestedCount > 0 ? null : firstFallback,
      };
    },

    async verifyTesiTurnOutput(ctx = {}) {
      const merged = { ...defaults, ...ctx };
      const {
        lead = null,
        promptText = '',
        replyText = '',
        teciApiEnabled = false,
        teciNodes = 0,
        activationPreset = 'auto',
        policyMode = 'auto',
        riskContext = 'standard',
        apiClient = null,
        recordRealOffloadOutcome = null,
        signal = null,
      } = merged;

      const policy = resolveTesiTeciPolicy({
        teciApiEnabled,
        teciNodes,
        activationPreset,
        policyMode,
        riskContext,
        isTesiWorkflow: true,
      });

      if (!policy.active || !policy.enablePostVerify || !apiClient || typeof apiClient.placeWorker !== 'function') {
        return { verified: false, flagged: false, action: 'SKIP', domain: null, errProb: null, repairedOutput: null, latencyMs: 0, usage: null };
      }

      const verifyEnv = workspaceAssist.buildPostTurnVerifyEnvelope(promptText, replyText, { preset: 'saver' });
      if (!verifyEnv) {
        return { verified: false, flagged: false, action: 'SKIP', domain: null, errProb: null, repairedOutput: null, latencyMs: 0, usage: null };
      }

      try {
        const vRes = await apiClient.placeWorker({
          contract: {
            title: 'TE Post-Turn Output Verification',
            objective: verifyEnv,
            mode: 'READ',
            touchedFiles: [],
            checks: ['preflight-0-open', 'read-only-guard'],
          },
          mode: 'teci-api',
          includePreview: true,
          maxTokens: 2048,
          timeoutMs: 6000,
          signal,
        });
        if (vRes?.ok && vRes.offload !== false && !vRes.fallback && !vRes.escalateFrontier && vRes.output) {
          const parsed = workspaceAssist.parseVerifyOutputResult(vRes.output);
          if (parsed) {
            if (typeof recordRealOffloadOutcome === 'function') {
              recordRealOffloadOutcome({
                lead,
                offloaded: true,
                fallback: false,
                isAssist: true,
                isWorkflowSubtask: true,
                teciUsage: vRes.usage,
                taskClass: 'verify-draft',
                latencyMs: vRes.latencyMs,
              });
            }
            let repairedOutput = null;
            if (parsed.flagged && ['json_schema', 'sql', 'traceback_diff'].includes(parsed.domain)) {
              const modalityMap = { json_schema: 'json_tool_call', sql: 'sqlite_sql', traceback_diff: 'unified_diff' };
              const repairEnv = JSON.stringify({
                schema: 'teci.repair_output.v1',
                prompt: scrubSecrets(String(promptText || '')).slice(0, 4000),
                response: scrubSecrets(String(replyText || '')).slice(0, 16000),
                modality_hint: modalityMap[parsed.domain],
              });
              try {
                const repRes = await apiClient.placeWorker({
                  contract: {
                    title: 'TE Post-Turn Structured Auto-Repair',
                    objective: repairEnv,
                    mode: 'READ',
                    touchedFiles: [],
                    checks: ['preflight-0-open', 'read-only-guard'],
                  },
                  mode: 'teci-api',
                  includePreview: true,
                  maxTokens: 2048,
                  timeoutMs: 6000,
                  signal,
                });
                const repRaw = String(repRes?.output ?? '').trim();
                if (repRes?.ok && repRes.offload !== false && !repRes.fallback && !repRes.escalateFrontier && repRaw) {
                  const chk = typeof fxContract.checkHostedAnswer === 'function'
                    ? fxContract.checkHostedAnswer(repairEnv, repRaw)
                    : { output: repRaw };
                  if (!chk?.reason) {
                    const checkedText = String(chk?.output ?? repRaw).trim();
                    let unwrapped = checkedText;
                    try {
                      const repObj = JSON.parse(checkedText);
                      if (repObj && repObj.ok === true && repObj.schema === 'teci.repair_output.v1') {
                        const inner = repObj.repaired_output ?? repObj.repaired_response ?? repObj.output ?? '';
                        unwrapped = typeof inner === 'string' ? inner : JSON.stringify(inner);
                      }
                    } catch { /* keep checkedText */ }
                    if (String(unwrapped || '').trim()) {
                      repairedOutput = scrubSecrets(String(unwrapped).trim());
                    }
                    if (typeof recordRealOffloadOutcome === 'function') {
                      recordRealOffloadOutcome({
                        lead,
                        offloaded: true,
                        fallback: false,
                        isAssist: true,
                        isWorkflowSubtask: true,
                        teciUsage: repRes.usage,
                        taskClass: 'receipt-draft',
                        latencyMs: repRes.latencyMs,
                      });
                    }
                  }
                }
              } catch { /* fail closed: repairedOutput stays null */ }
            }
            return {
              verified: true,
              flagged: parsed.flagged,
              action: parsed.action,
              domain: parsed.domain,
              errProb: parsed.errProb,
              repairedOutput,
              latencyMs: vRes.latencyMs || 0,
              usage: vRes.usage || null,
            };
          }
        }
      } catch { /* fail-open cleanly */ }
      return { verified: false, flagged: false, action: 'FALLBACK', domain: null, errProb: null, repairedOutput: null, latencyMs: 0, usage: null };
    },

    recordTesiTurnTelemetry(ctx = {}) {
      const merged = { ...defaults, ...ctx };
      const {
        lead = null,
        usage = null,
        offloaded = false,
        fallback = false,
        contextTokensSaved = 0,
        taskClass = null,
        latencyMs = null,
        recordRealOffloadOutcome = null,
        getState = null,
        getTeciPolicy = null,
        getActiveTeciNodes = null,
      } = merged;

      let recorded = false;
      if (typeof recordRealOffloadOutcome === 'function') {
        recordRealOffloadOutcome({
          lead,
          offloaded: Boolean(offloaded),
          fallback: Boolean(fallback),
          isWorkflowSubtask: true,
          isContextDigest: contextTokensSaved > 0 && !usage,
          contextTokensSaved: Math.max(0, Number(contextTokensSaved) || 0),
          teciUsage: offloaded ? usage : null,
          cliUsage: !offloaded && !fallback ? usage : null,
          taskClass: taskClass || (offloaded ? 'verify-draft' : 'frontier-general'),
          latencyMs,
        });
        recorded = true;
      }

      const snapshot = typeof getState === 'function'
        ? buildSavingsSnapshot({
            state: getState(),
            teciPolicy: typeof getTeciPolicy === 'function' ? getTeciPolicy() : null,
            activeTeciNodes: typeof getActiveTeciNodes === 'function' ? getActiveTeciNodes() : 0,
          })
        : null;
      return { recorded, snapshot };
    },
  };
}

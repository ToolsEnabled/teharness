/**
 * teci-mcp.mjs — Native stdio MCP server exposing Opt-In TECI API V3.11.0 zero-GPU
 * offload tools (`teci_*`) directly to active TEHarness leads ONLY when TECI API is enabled.
 *
 * Every call routes through the local TEHarness hub (`POST /api/teci/mcp-call`), which calls
 * https://toolsenabled.ai/api/v1/teci/place-worker, strictly verifies the response via
 * checkHostedAnswer(), and records real measured tokens & savings into harness-state.json.
 */
import path from 'node:path';
import readline from 'node:readline';

import { detectStrictSecretOrAuthRisk } from './fx-contract.mjs';
import {
  collectSafeWorkspaceFiles,
  readSafeLocalGitDiff,
  readSafeSingleCodeFile,
} from './teci-workspace-assist.mjs';
import { scrubSecrets } from './safety-guard.mjs';

export const TECI_MCP_TOOLS = Object.freeze([
  {
    name: 'teci_localize_context',
    description: 'Rank and compress workspace files for a query using zero-GPU ContextChunkRetrieverV32 ($0, ~60ms, 4-7.5x context savings). Call before broad repo greps.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Bug description, symbol, or question to localize.' },
        folder: { type: 'string', description: 'Optional local workspace subfolder (defaults to lead cwd).' },
        files: { type: 'object', description: 'Optional explicit {path: content} map.' },
        max_tokens: { type: 'integer', minimum: 256, maximum: 32768 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'teci_digest_diff',
    description: 'Produce a grounded summary (files, hunks, +adds/-dels) of local git diff or supplied unified diff via TECI API ($0, ~40ms).',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Local git repo folder (defaults to lead cwd).' },
        diff_text: { type: 'string', description: 'Optional inline unified diff text.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'teci_digest_test_log',
    description: 'Extract grounded pass/fail counts, failing test names, and root exception frame from pytest/TAP/node-test/traceback output ($0, ~40ms).',
    inputSchema: {
      type: 'object',
      properties: {
        log_text: { type: 'string', description: 'Test runner output or stack trace text.' },
      },
      required: ['log_text'],
      additionalProperties: false,
    },
  },
  {
    name: 'teci_inspect_code',
    description: 'Zero-GPU static code inspection: extract symbols/exports, check Python/JS/TS syntax, or run Python AST lint ($0, ~15ms, zero execution).',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to non-secret .py/.js/.mjs/.cjs/.ts/.tsx file inside workspace.' },
        code: { type: 'string', description: 'Optional inline source code.' },
        language: { type: 'string', enum: ['python', 'javascript', 'typescript'] },
        action: { type: 'string', enum: ['symbols', 'syntax', 'lint'], description: 'Inspection kind (defaults to symbols).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'teci_lint_config',
    description: 'Zero-GPU deterministic DevOps/config linter & validator for Dockerfile, docker-compose, GitHub Actions, systemd unit, SQL migration, Kubernetes (K8s), YAML, TOML, JSON, NDJSON/JSONL, Nginx, OpenAPI, Terraform, GraphQL, RFC 9457, robots, or cgroup v2 ($0, ~15ms, fail-closed on secrets/RCE).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['dockerfile', 'docker_compose', 'github_actions', 'systemd', 'sql_migration', 'k8s', 'yaml', 'toml', 'json', 'ndjson', 'nginx', 'openapi', 'terraform', 'graphql', 'rfc9457', 'robots', 'cgroup'],
          description: 'Config/manifest kind to lint or validate (auto-inferred from file_path when omitted).',
        },
        file_path: { type: 'string', description: 'Optional path to non-secret config file inside workspace.' },
        content: { type: 'string', description: 'Optional inline config/manifest text.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'teci_route_effort',
    description: 'Classify a prompt or Fleet sub-task effort tier (TIER_0_ACCEL_OFFLOAD..TIER_3_EARLY_ESCALATE) and domain in <1ms CPU ($0) before assigning frontier quota.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task or sub-task objective to classify.' },
        domain: { type: 'string', description: 'Optional domain hint (defaults to auto).' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'teci_verify_output',
    description: 'Screen a draft response/patch/JSON/SQL with the C99 6-verifier suite + Unified Detector V3.4 before committing ($0, ~55ms).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        response: { type: 'string' },
        domain: { type: 'string', enum: ['auto', 'json_schema', 'sql', 'code_single', 'swe_multifile', 'traceback_diff', 'proof_chain'] },
      },
      required: ['prompt', 'response'],
      additionalProperties: false,
    },
  },
  {
    name: 'teci_repair_output',
    description: 'Deterministically auto-repair malformed JSON, SQLite SQL, unified diff, YAML/TOML/INI/Dockerfile, POSIX shell, regex, or cron (fail-closed on unsafe YAML/shell, $0, ~40ms).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        response: { type: 'string' },
        modality_hint: { type: 'string', enum: ['json_tool_call', 'sqlite_sql', 'unified_diff', 'config_structured', 'posix_shell', 'regex_pattern', 'cron_schedule'] },
      },
      required: ['prompt', 'response'],
      additionalProperties: false,
    },
  },
  {
    name: 'teci_rerank_candidates',
    description: 'Best-of-N zero-GPU reranker across swe_multifile, sql, traceback_diff, json_schema, code_single, or proof_chain ($0).',
    inputSchema: {
      type: 'object',
      properties: {
        modality: { type: 'string', enum: ['swe_multifile', 'sql', 'traceback_diff', 'json_schema', 'code_single', 'proof_chain'] },
        prompt: { type: 'string' },
        // Gemini (Antigravity) rejects an array schema without `items`; candidates are code, SQL, diff,
        // proof or JSON text, with structured candidates JSON-encoded.
        candidates: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          items: { type: 'string', description: 'One candidate (code, SQL, diff, proof or JSON text; JSON-encode structured candidates).' },
        },
        files_buggy: { type: 'object' },
      },
      required: ['modality', 'prompt', 'candidates'],
      additionalProperties: false,
    },
  },
  {
    name: 'teci_eval_exact',
    description: 'Run exact zero-GPU V3.24+ deterministic evaluation: 501 P1..P7 math/symbolic/graph ops, SemVer, CIDR, Cron, ReDoS-safe Regex, chmod, Epoch/TZ/RFC3339-5322/ISO-8601 duration, W3C traceparent, public JWK thumbprint (RFC 7638), HTTP headers (Permissions-Policy/CSP/CORS/Cache-Control/Accept-Encoding), Postgres autovacuum & SQL isolation, unverified JWT decode, CSV/TSV/KV/Markdown-table/YAML/TOML/JSONPath/JSON Pointer/Patch/Schema/diff, SPDX, CSS specificity, codecs & hashes ($0, ~15ms).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
]);

function inferConfigLintKind(filePath, content = '') {
  const low = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  const base = path.basename(low);
  if (base === 'dockerfile' || base === 'containerfile' || low.endsWith('.dockerfile')) return 'dockerfile';
  if (/^(?:docker-)?compose\.ya?ml$/.test(base)) return 'docker_compose';
  if (low.includes('.github/workflows/') && (low.endsWith('.yml') || low.endsWith('.yaml'))) return 'github_actions';
  if (low.endsWith('.service') || low.endsWith('.timer') || low.endsWith('.socket')) return 'systemd';
  if (low.endsWith('.sql')) return 'sql_migration';
  if (low.endsWith('.toml')) return 'toml';
  if (low.endsWith('.yaml') || low.endsWith('.yml')) {
    const body = String(content || '');
    if (/^\s*apiVersion:\s*\S+/m.test(body) && /^\s*kind:\s*(?:Deployment|Pod|Service|Ingress|StatefulSet|DaemonSet|Job|CronJob|ConfigMap)\b/m.test(body)) {
      return 'k8s';
    }
    return 'yaml';
  }
  if (low.endsWith('.json')) return 'json';
  if (low.endsWith('.ndjson') || low.endsWith('.jsonl')) return 'ndjson';
  if (low.endsWith('.graphql') || low.endsWith('.gql')) return 'graphql';
  if (low.endsWith('.tf') || low.endsWith('.hcl')) return 'terraform';
  if (base.includes('nginx') || low.endsWith('.conf')) return 'nginx';
  return '';
}

function buildConfigLintPrompt(kind, content) {
  switch (kind) {
    case 'dockerfile': return { taskClass: 'verify-draft', objective: `Lint this Dockerfile:\n${content}` };
    case 'docker_compose': return { taskClass: 'verify-draft', objective: `Lint this docker-compose.yml:\n${content}` };
    case 'github_actions': return { taskClass: 'verify-draft', objective: `Lint this GitHub Actions workflow:\n${content}` };
    case 'systemd': return { taskClass: 'verify-draft', objective: `Lint this systemd unit:\n${content}` };
    case 'sql_migration': return { taskClass: 'verify-draft', objective: `Lint this SQL migration:\n${content}` };
    case 'k8s': return { taskClass: 'verify-draft', objective: `Lint this Kubernetes manifest:\n${content}` };
    case 'yaml': return { taskClass: 'receipt-draft', objective: `Validate this YAML:\n${content}` };
    case 'toml': return { taskClass: 'receipt-draft', objective: `Validate this TOML:\n${content}` };
    case 'json': return { taskClass: 'receipt-draft', objective: `Validate this JSON:\n${content}` };
    case 'ndjson': return { taskClass: 'receipt-draft', objective: `Validate this NDJSON:\n${content}` };
    case 'nginx': return { taskClass: 'verify-draft', objective: `Lint this nginx config:\n${content}` };
    case 'openapi': return { taskClass: 'verify-draft', objective: `Lint this OpenAPI spec:\n${content}` };
    case 'terraform': return { taskClass: 'verify-draft', objective: `Lint this Terraform config:\n${content}` };
    case 'graphql': return { taskClass: 'verify-draft', objective: `Lint this GraphQL:\n${content}` };
    case 'rfc9457': return { taskClass: 'verify-draft', objective: `Lint this RFC 9457 problem details JSON:\n${content}` };
    case 'robots': return { taskClass: 'verify-draft', objective: `Check this robots.txt:\n${content}` };
    case 'cgroup': return { taskClass: 'verify-draft', objective: `Audit this cgroup v2 config:\n${content}` };
    default: return null;
  }
}

function buildObjectiveForTool(name, args, defaultCwd) {
  const cwd = path.resolve(String(args.folder || defaultCwd || process.cwd()));
  if (name === 'teci_localize_context') {
    let files = args.files && typeof args.files === 'object' ? args.files : null;
    if (!files || !Object.keys(files).length) {
      const isSaverEnv = String(process.env.TEHARNESS_ACTIVATION_PRESET || '').toLowerCase() === 'saver';
      files = collectSafeWorkspaceFiles(cwd, {
        query: String(args.query || ''),
        maxFiles: isSaverEnv ? 96 : 56,
        maxFileBytes: isSaverEnv ? 28_000 : 24_000,
        maxTotalBytes: isSaverEnv ? 320_000 : 180_000,
      }).files;
    }
    if (!Object.keys(files).length) return { error: 'No eligible non-secret source files found in workspace.' };
    const rawFileChars = Object.values(files).reduce((acc, v) => acc + String(v || '').length, 0);
    return {
      taskClass: 'summarize',
      isContextDigest: true,
      sourceTokens: Math.ceil(rawFileChars / 4),
      objective: JSON.stringify({
        schema: 'teci.localize_context.v1',
        query: scrubSecrets(String(args.query || '')).slice(0, 8000),
        files,
        max_tokens: Number.isInteger(args.max_tokens) ? args.max_tokens : 3200,
      }),
    };
  }
  if (name === 'teci_digest_diff') {
    const diff = args.diff_text ? scrubSecrets(String(args.diff_text)) : readSafeLocalGitDiff(cwd, { includeStagedFallback: true, query: String(args.folder || '') });
    if (!diff) return { error: 'No git diff or inline diff_text available.' };
    return { taskClass: 'summarize', isContextDigest: true, sourceTokens: Math.ceil(diff.length / 4), objective: `Summarize this diff:\n${diff}` };
  }
  if (name === 'teci_digest_test_log') {
    const log = scrubSecrets(String(args.log_text || '')).slice(0, 100_000);
    if (!log.trim()) return { error: 'log_text is empty.' };
    return { taskClass: 'triage', isContextDigest: true, sourceTokens: Math.ceil(log.length / 4), objective: `Summarize this test output:\n${log}` };
  }
  if (name === 'teci_inspect_code') {
    let code = args.code ? scrubSecrets(String(args.code)) : '';
    let lang = String(args.language || '').toLowerCase();
    const action = ['symbols', 'syntax', 'lint'].includes(String(args.action || '').toLowerCase())
      ? String(args.action).toLowerCase()
      : 'symbols';
    if (!code && args.file_path) {
      const f = readSafeSingleCodeFile(args.file_path, cwd);
      if (!f) return { error: 'File unreadable, secret-excluded, or outside workspace.' };
      code = f.content;
      if (!lang) lang = f.rel.endsWith('.py') ? 'python' : 'javascript';
    }
    if (!code.trim()) return { error: 'Provide file_path or code.' };
    const isPy = lang === 'python';
    if (action === 'syntax') {
      return {
        taskClass: 'verify-draft',
        objective: isPy
          ? `Check Python syntax:\n\`\`\`python\n${code}\n\`\`\``
          : `Check JavaScript syntax:\n\`\`\`js\n${code}\n\`\`\``,
      };
    }
    if (action === 'lint') {
      return {
        taskClass: 'verify-draft',
        objective: isPy
          ? `Lint this Python code:\n\`\`\`python\n${code}\n\`\`\``
          : `Check JavaScript syntax:\n\`\`\`js\n${code}\n\`\`\``,
      };
    }
    return {
      taskClass: 'code-micro',
      objective: isPy
        ? `List functions and classes in this Python code:\n\`\`\`python\n${code}\n\`\`\``
        : `List exports in this JavaScript code:\n\`\`\`js\n${code}\n\`\`\``,
    };
  }
  if (name === 'teci_lint_config') {
    let content = args.content ? scrubSecrets(String(args.content)) : '';
    let kind = String(args.kind || '').trim().toLowerCase();
    if (!content && args.file_path) {
      const f = readSafeSingleCodeFile(args.file_path, cwd);
      if (!f) return { error: 'Config file unreadable, secret-excluded, or outside workspace.' };
      content = f.content;
      if (!kind) kind = inferConfigLintKind(f.rel, content);
    }
    if (!content.trim()) return { error: 'Provide file_path or content.' };
    if (detectStrictSecretOrAuthRisk({ text: content }).failClosed) {
      return { error: 'Refused fail-closed: config content contains restricted secret/auth/billing markers.' };
    }
    const builtCfg = buildConfigLintPrompt(kind, content);
    if (!builtCfg) return { error: 'Unsupported or unspecified config lint kind.' };
    return builtCfg;
  }
  if (name === 'teci_route_effort') {
    const prompt = scrubSecrets(String(args.prompt || '')).trim().slice(0, 4000);
    if (!prompt) return { error: 'prompt is empty.' };
    if (detectStrictSecretOrAuthRisk({ text: prompt }).failClosed) {
      return { error: 'Refused fail-closed: prompt contains restricted secret/auth/billing markers.' };
    }
    return {
      taskClass: 'triage',
      objective: JSON.stringify({
        schema: 'teci.route_effort.v1',
        prompt,
        domain: String(args.domain || 'auto').trim() || 'auto',
      }),
    };
  }
  if (name === 'teci_verify_output') {
    return {
      taskClass: 'verify-draft',
      objective: JSON.stringify({
        schema: 'teci.verify_output.v1',
        prompt: scrubSecrets(String(args.prompt || '')),
        response: scrubSecrets(String(args.response || '')),
        domain: args.domain || 'auto',
      }),
    };
  }
  if (name === 'teci_repair_output') {
    return {
      taskClass: 'receipt-draft',
      objective: JSON.stringify({
        schema: 'teci.repair_output.v1',
        prompt: scrubSecrets(String(args.prompt || '')),
        response: scrubSecrets(String(args.response || '')),
        ...(args.modality_hint ? { modality_hint: args.modality_hint } : {}),
      }),
    };
  }
  if (name === 'teci_rerank_candidates') {
    return {
      taskClass: 'verify-draft',
      objective: JSON.stringify({
        schema: 'teci.rerank_candidates.v1',
        modality: args.modality,
        prompt: scrubSecrets(String(args.prompt || '')),
        candidates: args.candidates,
        ...(args.files_buggy ? { files_buggy: args.files_buggy } : {}),
      }),
    };
  }
  if (name === 'teci_eval_exact') {
    const q = scrubSecrets(String(args.query || '')).trim();
    if (!q) return { error: 'query is empty.' };
    if (detectStrictSecretOrAuthRisk({ text: q }).failClosed) {
      return { error: 'Refused fail-closed: query contains restricted secret/auth/billing/private-key markers.' };
    }
    return { taskClass: 'math-micro', objective: q };
  }
  return null;
}

export async function serveTeciMcp({
  hubUrl = process.env.TEHARNESS_HUB_URL || 'http://127.0.0.1:45280',
  leadId = process.env.TEHARNESS_LEAD_ID || '',
  teciToken = process.env.TEHARNESS_TECI_TOKEN || '',
  defaultCwd = process.env.TEHARNESS_TECI_CWD || process.cwd(),
  input = process.stdin,
  output = process.stdout,
} = {}) {
  // The lead's TECI capability (set by the hub in this server's MCP entry). Programs this server starts
  // (git, for diffs) do not need it.
  delete process.env.TEHARNESS_TECI_TOKEN;
  const send = (value) => output.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const pending = new Set();

  const callHub = async (toolName, built) => {
    const base = String(hubUrl || '').replace(/\/+$/, '');
    const resp = await fetch(`${base}/api/teci/mcp-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(teciToken ? { 'x-teharness-teci': String(teciToken) } : {}) },
      body: JSON.stringify({
        tool: toolName,
        leadId: leadId || undefined,
        objective: built.objective,
        taskClass: built.taskClass,
        ...(built.isContextDigest ? { isContextDigest: true, sourceTokens: Number(built.sourceTokens) || 0 } : {}),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await resp.json().catch(() => ({ ok: false, error: 'invalid_hub_json' }));
    if (!resp.ok || data.ok !== true) {
      return { ok: false, error: data.error || data.reason || `HTTP ${resp.status}`, escalateFrontier: Boolean(data.escalateFrontier) };
    }
    return data;
  };

  const handle = async (msg) => {
    if (msg.method === 'initialize') {
      return send({
        id: msg.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'teci', version: '3.11.0' },
        },
      });
    }
    if (msg.method === 'tools/list') {
      return send({ id: msg.id, result: { tools: TECI_MCP_TOOLS } });
    }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      const built = buildObjectiveForTool(name, args, defaultCwd);
      if (!built) return send({ id: msg.id, error: { code: -32602, message: 'Unknown TECI tool' } });
      if (built.error) {
        return send({
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: built.error }) }], isError: true },
        });
      }
      try {
        const res = await callHub(name, built);
        return send({
          id: msg.id,
          result: {
            content: [{ type: 'text', text: typeof res.output === 'string' && res.ok ? res.output : JSON.stringify(res) }],
            structuredContent: res,
            isError: res.ok !== true,
          },
        });
      } catch (err) {
        return send({
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(err?.message || 'teci_call_failed') }) }], isError: true },
        });
      }
    }
    if (msg.id != null && msg.method !== 'notifications/initialized') {
      send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
    }
  };

  const rl = readline.createInterface({ input });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
    const promise = handle(msg).finally(() => pending.delete(promise));
    pending.add(promise);
  });
  await new Promise((resolve) => rl.on('close', resolve));
  await Promise.allSettled([...pending]);
}

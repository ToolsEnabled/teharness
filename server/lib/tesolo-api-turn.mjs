// Node client for the Python TESolo API turn loop (tesolo/tesolo_api_turn_service.py).
// Replaces runTesoloTurn for in-server custom API leads and the Autonomous Doctor.
// Return contract matches runTesoloTurn: {ok, protocol, model, text, steps,
// toolCalls, usage, error, aborted, timedOut, refused, conversation}.
// Bidirectional: the Python loop asks this client to drain queued steer
// messages and to run saved tool hooks at step boundaries.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createToolHooks } from './hook-runner.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export function tesoloApiTurnServicePath(runtimeRoot) {
  if (typeof runtimeRoot === 'string' && runtimeRoot.trim()) {
    return join(runtimeRoot, 'tesolo', 'tesolo_api_turn_service.py');
  }
  return join(MODULE_DIR, '..', '..', 'tesolo', 'tesolo_api_turn_service.py');
}

function failureResult(opts, error, timedOut, aborted) {
  return {
    ok: false,
    protocol: opts.protocol === 'anthropic' ? 'anthropic' : 'openai',
    url: opts.baseUrl || '',
    model: opts.model || '',
    text: '',
    refused: false,
    timedOut,
    stepTimedOut: false,
    stepTimeoutMs: opts.stepTimeoutMs || null,
    stepSilent: false,
    stepMaxMs: opts.stepMaxMs || null,
    conversation: null,
    aborted,
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 },
    httpStatus: null,
    steps: 0,
    toolCalls: [],
    toolsFallback: false,
    maxStepsReached: false,
    transientError: false,
    errorCauseCode: null,
    exhaustedInTurnRetries: false,
    hadProgress: false,
    error,
  };
}

export async function runTesoloApiTurn(opts = {}) {
  const servicePath = tesoloApiTurnServicePath(opts.runtimeRoot);
  const python = opts.python || process.env.TESOLO_PYTHON || 'python3';
  const child = spawn(python, [servicePath], {
    cwd: opts.cwd || process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  let stdoutBuf = '';
  let stderrBuf = '';
  let timedOut = false;
  let aborted = false;
  let settled = false;
  let hookRunner;
  let hookRunnerBuilt = false;
  let timer = null;
  // A steer grants the turn a fresh deadline (the original loop's grantFullTurn
  // restarted the turn timer), so the overall timer is reset whenever a steer
  // is announced or lands.
  const resetTimer = () => {
    if (!(Number(opts.timeoutMs) > 0)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, Number(opts.timeoutMs));
    timer.unref?.();
  };
  // The turn timer starts on the first provider request, not at spawn:
  // MCP setup can take a while, and the deadline must measure the turn
  // itself (a steer resets it via steerNow / drain, as before).
  let timerStarted = false;
  const onAbort = () => {
    aborted = true;
    child.kill('SIGTERM');
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  const finish = () => {
    if (timer) clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    try { child.stdin.end(); } catch {}
  };
  const writeLine = (obj) => {
    try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
  };
  // Mid-turn steer handle: steerNow() interrupts the in-flight provider step.
  // Called exactly once; loop-guard events go to onLoopEvent, never onLoop,
  // so the handle (and its steerNow) is never clobbered.
  opts.onLoop?.({ steerNow: () => { resetTimer(); writeLine({ method: 'steer_now' }); } });
  const getHookRunner = () => {
    if (!hookRunnerBuilt) {
      hookRunnerBuilt = true;
      hookRunner = opts.toolHooks?.hooks?.length
        ? createToolHooks(opts.toolHooks.hooks, {
            cwd: opts.cwd || process.cwd(),
            env: opts.env || process.env,
            session: opts.toolHooks.session || null,
          })
        : null;
    }
    return hookRunner;
  };
  const handleLine = (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === 'drain_steers') {
      const raw = opts.drainSteerMessages?.(msg.params || {}) || [];
      // Normalize caller items into {role, content, unsigned?} messages, as
      // the original loop's takeMidTurnMessages did: landed items keep their
      // text, typed steers get the steer prefix, results stay unsigned.
      const messages = (Array.isArray(raw) ? raw : []).flatMap((item) => {
        if (typeof item === 'string') {
          return item.trim() ? [{ role: 'user', content: `[Operator mid-turn steer] ${item.trim()}` }] : [];
        }
        if (item && typeof item === 'object' && typeof item.content === 'string' && item.role) {
          return [{ role: item.role, content: item.content, ...(item.unsigned ? { unsigned: true } : {}) }];
        }
        if (item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim()) {
          return [{
            role: 'user',
            content: item.landed ? item.text.trim() : `[Operator mid-turn steer] ${item.text.trim()}`,
            ...(item.result ? { unsigned: true } : {}),
          }];
        }
        return [];
      });
      if (messages.length) resetTimer();
      writeLine({ id: msg.id, result: { messages } });
      return;
    }
    if (msg.method === 'tool_hook') {
      const p = msg.params || {};
      const runner = getHookRunner();
      (async () => {
        let result = {};
        if (runner) {
          try {
            if (p.event === 'before') {
              const refusal = await runner.before([p.name], p.args || {});
              if (refusal) result = { refusal: String(refusal) };
            } else if (p.event === 'after') {
              const note = await runner.after([p.name], p.args || {},
                { ok: Boolean(p.result?.ok), output: String(p.result?.output || '') });
              if (note) result = { note: String(note) };
            }
          } catch {}
        }
        writeLine({ id: msg.id, result });
      })();
      return;
    }
    if (msg.event === 'tool' && msg.value && typeof msg.value.name === 'string') {
      opts.onToolCall?.({ name: msg.value.name, toolName: msg.value.name, input: null, callId: msg.value.id || msg.value.name });
    } else if (msg.event === 'tool_result' && msg.value && typeof msg.value.name === 'string') {
      opts.onToolResult?.({ name: msg.value.name, callId: msg.value.id || msg.value.name, output: typeof msg.value.output === 'string' ? msg.value.output : '' });
    } else if (msg.event === 'step' && msg.value) {
      opts.onActivity?.();
    } else if (msg.event === 'request' && msg.value) {
      if (!timerStarted) { timerStarted = true; resetTimer(); }
      opts.onRequest?.(msg.value);
    } else if (msg.event === 'delta' && msg.value && typeof msg.value.text === 'string') {
      opts.onDelta?.(msg.value.text);
    } else if (msg.event === 'thinking' && msg.value && typeof msg.value.text === 'string') {
      opts.onThinking?.(msg.value.text);
    } else if (msg.event === 'step_answered') {
      opts.onStepAnswered?.();
    } else if (msg.event === 'loop' && msg.value) {
      opts.onLoopEvent?.(msg.value);
    } else if (msg.event === 'status' && typeof msg.value === 'string') {
      opts.onStatus?.(msg.value);
    } else if (msg.id === 1 && msg.result && !settled) {
      settled = true;
      finish();
      const r = msg.result;
      resolvePromise({
        ok: Boolean(r.ok),
        protocol: opts.protocol === 'anthropic' ? 'anthropic' : 'openai',
        url: opts.baseUrl || '',
        model: opts.model || '',
        text: String(r.text || ''),
        refused: false,
        timedOut,
        stepTimedOut: Boolean(r.step_timed_out),
        stepTimeoutMs: opts.stepTimeoutMs || null,
        stepSilent: false,
        stepMaxMs: opts.stepMaxMs || null,
        conversation: r.conversation || null,
        aborted,
        usage: r.usage || { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 },
        httpStatus: null,
        steps: Number(r.steps) || 0,
        toolCalls: Array.isArray(r.tool_calls) ? r.tool_calls : [],
        toolsFallback: false,
        maxStepsReached: Boolean(r.max_steps_reached),
        transientError: /fetch failed \((ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE)\)/.test(r.error || ''),
        errorCauseCode: (String(r.error || '').match(/fetch failed \((ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE)\)/) || [])[1] || null,
        exhaustedInTurnRetries: false,
        hadProgress: Boolean(r.text || (Array.isArray(r.tool_calls) && r.tool_calls.length > 0)),
        error: r.error || (timedOut ? 'tesolo_api_turn_timeout' : (aborted ? 'request_aborted_or_timed_out' : null)),
      });
    } else if (msg.id === 1 && msg.error && !settled) {
      settled = true;
      finish();
      resolvePromise(failureResult(opts, String(msg.error.message || 'tesolo_api_turn_failed'), timedOut, aborted));
    }
  };
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('close', () => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      finish();
      if (!settled) {
        settled = true;
        resolvePromise(failureResult(opts,
          timedOut ? 'tesolo_api_turn_timeout'
            : (aborted ? 'request_aborted_or_timed_out' : (stderrBuf.trim() ? 'tesolo_api_turn_crashed' : 'tesolo_api_turn_failed')),
          timedOut, aborted));
      }
    });
  });
  let messages;
  if (Array.isArray(opts.resumeConversation) && opts.resumeConversation.length) {
    messages = [...opts.resumeConversation];
    if (typeof opts.prompt === 'string' && opts.prompt.trim()) {
      messages.push({ role: 'user', content: opts.prompt });
    }
  } else {
    messages = Array.isArray(opts.historyMessages) ? [...opts.historyMessages] : [];
    if (typeof opts.prompt === 'string' && opts.prompt.trim()) {
      messages.push({ role: 'user', content: opts.prompt });
    }
  }
  const params = {
    provider: opts.protocol === 'anthropic' ? 'anthropic' : 'openai',
    base_url: opts.baseUrl || '',
    api_key: opts.apiKey || '',
    model: opts.model || '',
    system_prompt: opts.systemPrompt || '',
    messages,
    mcp_spec: opts.mcpSpec || null,
    mcp_config_file: opts.mcpConfigFile || null,
    exclude_mcp_servers: opts.excludeMcpServers || null,
    disable_mcp: Boolean(opts.disableMcp),
    allowed_tool_ids: opts.allowedToolIds || null,
    env: opts.env || null,
    cwd: opts.cwd || process.cwd(),
    context_window: opts.contextWindow || null,
    max_steps: opts.maxSteps || 160,
    max_tokens: opts.maxTokens || 8192,
    effort: opts.effort || null,
    tools_enabled: opts.toolsEnabled !== false,
    max_empty_reply_retries: opts.maxEmptyReplyRetries ?? 3,
    extra_headers: (() => {
      const headers = { ...(opts.extraHeaders || {}) };
      if (opts.depth !== undefined && opts.depth !== null) headers['x-te-depth'] = String(opts.depth);
      return headers;
    })(),
    priority: opts.priority || null,
    prompt_auth: Boolean(opts.promptAuth),
    prompt_auth_persist: Boolean(opts.promptAuthPersist),
    prompt_auth_registry_path: opts.promptAuthRegistryPath || null,
    step_timeout_ms: opts.stepTimeoutMs || null,
    step_activity_extends: Boolean(opts.stepActivityExtends),
    step_max_ms: opts.stepMaxMs || null,
    timeout_ms: opts.timeoutMs || null,
    transient_retry_delays_ms: (Array.isArray(opts.transientRetryDelaysMs) && opts.transientRetryDelaysMs.length ? opts.transientRetryDelaysMs : (Array.isArray(opts.transportRetryDelaysMs) && opts.transportRetryDelaysMs.length ? opts.transportRetryDelaysMs : null)),
    compact_threshold_chars: opts.compactThresholdChars || null,
    tool_grace_ms: (opts.midTurnTimes && Number(opts.midTurnTimes.toolGraceMs) > 0)
      ? Number(opts.midTurnTimes.toolGraceMs) : null,
  };
  writeLine({ id: 1, method: 'run_turn', params });
  return promise;
}

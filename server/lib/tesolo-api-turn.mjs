// Node client for the Python TESolo API turn loop (tesolo/tesolo_api_turn_service.py).
// Replaces runTesoloTurn for in-server custom API leads and the Autonomous Doctor.
// Return contract matches runTesoloTurn: {ok, protocol, model, text, steps,
// toolCalls, usage, error, aborted, timedOut, refused, conversation}.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export function tesoloApiTurnServicePath(runtimeRoot) {
  if (typeof runtimeRoot === 'string' && runtimeRoot.trim()) {
    return join(runtimeRoot, 'tesolo', 'tesolo_api_turn_service.py');
  }
  return join(MODULE_DIR, '..', '..', 'tesolo', 'tesolo_api_turn_service.py');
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
  const timer = Number(opts.timeoutMs) > 0
    ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, Number(opts.timeoutMs))
    : null;
  if (timer) timer.unref?.();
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
  };
  const promise = new Promise((resolve) => {
    const handleLine = (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.event === 'tool' && msg.value && typeof msg.value.name === 'string') {
        opts.onToolCall?.({ name: msg.value.name, callId: msg.value.id || msg.value.name });
      } else if (msg.event === 'tool_result' && msg.value && typeof msg.value.name === 'string') {
        opts.onToolResult?.({ name: msg.value.name, callId: msg.value.id || msg.value.name });
      } else if (msg.event === 'step' && msg.value) {
        opts.onActivity?.();
      } else if (msg.id === 1 && msg.result) {
        finish();
        const r = msg.result;
        resolve({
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
          maxStepsReached: false,
          transientError: false,
          errorCauseCode: null,
          exhaustedInTurnRetries: false,
          hadProgress: Boolean(r.text || (Array.isArray(r.tool_calls) && r.tool_calls.length > 0)),
          error: r.error || (timedOut ? 'tesolo_api_turn_timeout' : (aborted ? 'request_aborted_or_timed_out' : null)),
        });
      } else if (msg.id === 1 && msg.error) {
        finish();
        resolve({
          ok: false,
          protocol: opts.protocol === 'anthropic' ? 'anthropic' : 'openai',
          url: opts.baseUrl || '',
          model: opts.model || '',
          text: '',
          refused: false,
          timedOut,
          stepTimedOut: false,
          stepTimeoutMs: null,
          stepSilent: false,
          stepMaxMs: null,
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
          error: String(msg.error.message || 'tesolo_api_turn_failed'),
        });
      }
    };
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
      resolve({
        ok: false,
        protocol: opts.protocol === 'anthropic' ? 'anthropic' : 'openai',
        url: opts.baseUrl || '',
        model: opts.model || '',
        text: '',
        refused: false,
        timedOut,
        stepTimedOut: false,
        stepTimeoutMs: null,
        stepSilent: false,
        stepMaxMs: null,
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
        error: timedOut
          ? 'tesolo_api_turn_timeout'
          : (aborted ? 'request_aborted_or_timed_out' : (stderrBuf.trim() ? 'tesolo_api_turn_crashed' : 'tesolo_api_turn_failed')),
      });
    });
  });
  const historyMessages = Array.isArray(opts.historyMessages) ? opts.historyMessages : [];
  const messages = [...historyMessages];
  if (typeof opts.prompt === 'string' && opts.prompt.trim()) {
    messages.push({ role: 'user', content: opts.prompt });
  }
  const params = {
    provider: opts.protocol === 'anthropic' ? 'anthropic' : 'openai',
    base_url: opts.baseUrl || '',
    api_key: opts.apiKey || '',
    model: opts.model || '',
    system_prompt: opts.systemPrompt || '',
    messages,
    mcp_spec: opts.mcpSpec || null,
    cwd: opts.cwd || process.cwd(),
    context_window: opts.contextWindow || null,
    max_steps: opts.maxSteps || 160,
    max_tokens: opts.maxTokens || 8192,
    effort: opts.effort || null,
    tools_enabled: opts.toolsEnabled !== false,
    max_empty_reply_retries: opts.maxEmptyReplyRetries ?? 3,
    extra_headers: opts.extraHeaders || {},
    priority: opts.priority || null,
    prompt_auth: Boolean(opts.promptAuth),
    step_timeout_ms: opts.stepTimeoutMs || null,
    step_activity_extends: Boolean(opts.stepActivityExtends),
    step_max_ms: opts.stepMaxMs || null,
    timeout_ms: opts.timeoutMs || null,
  };
  child.stdin.write(JSON.stringify({ id: 1, method: 'run_turn', params }) + '\n');
  child.stdin.end();
  return promise;
}

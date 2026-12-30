/**
 * A played Antigravity program (agy) for tests of messages that come in while it works. It does what versions 1.6.1 and
 * 1.6.2 were seen to do: every step of a conversation is a row of its transcript file; before each model request the
 * PreInvocation hooks of the account run one after another, by name, and what they return becomes steps of the
 * conversation; a new process goes on with a saved conversation. The hook commands are really started, with the
 * environment that the hub gave to the program. Each model request waits in `requests` until the test answers it.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { createFixtureChild } from './fixture-cli-child.mjs';
import { leadApi, openHub, tempDir, until } from './fixture-local-lead.mjs';

const asUser = (text) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-22T03:51:37-08:00.\n</ADDITIONAL_METADATA>`;
const asSystem = (text) => 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important '
  + `information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n${text}\n</SYSTEM_MESSAGE>`;

export const transcriptOf = (home, id) => path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
export const readTranscript = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

function runHook({ command, timeout = 60 }, input, { cwd, env }) {
  return new Promise((resolve) => {
    const proc = spawn('sh', ['-c', command], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], timeout: timeout * 1000, killSignal: 'SIGKILL' });
    let out = '';
    proc.stdout.on('data', (chunk) => { out += chunk; });
    proc.stdin.on('error', () => {});
    proc.on('close', (code) => {
      let answer = null;
      try { if (code === 0) answer = JSON.parse(out); } catch { /* agy goes on without it */ }
      resolve(answer);
    });
    proc.stdin.end(JSON.stringify(input));
  });
}

// What agy accepts from a hook. Anything else is dropped, as agy does with a field it does not know.
function stepsOf(answer) {
  if (!answer || Object.keys(answer).some((key) => key !== 'injectSteps')) return [];
  return (answer.injectSteps || []).map((step) => {
    assert.equal(Object.keys(step).length, 1);
    if (typeof step.userMessage === 'string') return { source: 'SYSTEM_SDK', type: 'USER_INPUT', content: asUser(step.userMessage) };
    assert.equal(typeof step.systemMessage?.systemMessage, 'string', JSON.stringify(step).slice(0, 200));
    return { source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: asSystem(step.systemMessage.systemMessage) };
  });
}

export function agyProgram() {
  const requests = [];
  const processes = [];
  const program = {
    requests,
    processes,
    auto: null,
    // For tests of what can go wrong: a gate before the hooks of a request, a look at each answer of a hook before the
    // program takes it in, a program that no longer records what hooks add, and one that takes this long to stop.
    beforeHooks: null,
    afterHook: null,
    hidesInjected: false,
    exitMs: 0,
    request: (index) => until(() => requests[index], `model request ${index + 1}`),
    spawnImpl(command, args, options) {
      if (path.basename(command) !== 'agy') return spawn(command, args, options);
      const child = createFixtureChild();
      const { kill } = child;
      child.kill = () => { if (program.exitMs) setTimeout(kill, program.exitMs); else kill(); return true; };
      const { env, cwd } = options;
      const run = { args: [...args], env, cwd, child, prompt: null, vanished: false, answers: [] };
      processes.push(run);
      void play(run).catch((err) => { run.error = err; child.stderr.write(`${err.stack}\n`); });
      return child;
    },
  };

  async function play(run) {
    const { child, args, env, cwd } = run;
    const alive = () => child.exitCode === null && !run.vanished;
    const print = (line) => { if (alive()) child.stdout.write(`${JSON.stringify(line)}\n`); };
    const resumed = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null;
    const id = run.id = resumed || randomUUID();
    const file = run.transcript = transcriptOf(env.HOME, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows = fs.existsSync(file) ? readTranscript(file) : [];
    const step = (row, update) => {
      if (!alive()) return;
      const entry = { step_index: rows.length, status: 'DONE', created_at: new Date().toISOString(), ...row };
      rows.push(entry);
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
      print({ event: 'step_update', step_update: { conversation_id: id, step_index: entry.step_index, state: 'DONE', ...update } });
    };
    const finish = (code, result) => {
      if (!alive()) return;
      print({ event: 'result', result: { conversation_id: id, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 }, ...result } });
      setImmediate(() => {
        if (child.exitCode !== null) return;
        child.exitCode = code;
        child.emit('exit', code, null);
        child.emit('close', code, null);
      });
    };

    let typed = '';
    for await (const chunk of child.stdin) {
      typed += chunk;
      if (typed.includes('\n')) break;
    }
    if (!alive() || !typed.trim()) return;
    const line = JSON.parse(typed.slice(0, typed.indexOf('\n')));
    assert.equal(line.event, 'user');
    run.prompt = line.message.content.map((part) => part.text).join('');
    print({ event: 'init', conversation_id: id, init: { cwd, tools: ['run_command'] } });
    step({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: asUser(run.prompt) }, { step_type: 'user_input' });

    for (let invocationNum = 0; alive(); invocationNum += 1) {
      const hookInput = {
        artifactDirectoryPath: path.dirname(path.dirname(path.dirname(file))), conversationId: id, cwd, hookEventName: 'PreInvocation',
        initialNumSteps: rows.length, invocationNum, lastUserInput: run.prompt, modelName: 'gemini-4-neon-high', rootConversationId: id,
        transcriptPath: file, workspacePaths: [cwd],
      };
      const askHooks = async (changes = {}, onAnswer = () => {}) => {
        let hooks = {};
        try { hooks = JSON.parse(fs.readFileSync(path.join(env.HOME, '.gemini', 'config', 'hooks.json'), 'utf8')); } catch { /* no hooks */ }
        for (const name of Object.keys(hooks).sort()) {
          for (const hook of hooks[name].PreInvocation || []) {
            const answer = await runHook(hook, { ...hookInput, ...changes }, { cwd, env });
            await program.afterHook?.(answer);
            onAnswer(answer);
          }
        }
      };
      await program.beforeHooks?.(requests.length);
      await askHooks({}, (answer) => {
        for (const row of stepsOf(answer)) {
          if (program.hidesInjected) rows.push({ step_index: rows.length, ...row });
          else step(row, { step_type: row.type === 'USER_INPUT' ? 'user_input' : 'system_message' });
        }
      });
      if (!alive()) return;
      const next = await new Promise((resolve) => {
        const said = rows.filter((row) => row.source !== 'MODEL' && row.content);
        const request = {
          index: requests.length,
          at: performance.now(),
          process: run,
          conversationId: id,
          // What the model is told in this conversation, in order, and which part of it as somebody's words.
          texts: said.map((row) => row.content),
          users: said.filter((row) => row.type === 'USER_INPUT').map((row) => row.content),
          calls: (commands, text = '') => resolve({ commands, text }),
          runs: (command, text = '') => resolve({ commands: [command], text }),
          says: (text) => resolve({ commands: [], text }),
          // The program gives up on this request, as it does after its own retries, or dies.
          fails: (error) => resolve({ error }),
          dies: () => { child.exitCode = 1; child.emit('exit', 1, null); child.emit('close', 1, null); },
          askHooks: async (changes) => {
            const answers = [];
            await askHooks(changes, (answer) => answers.push(answer));
            return answers;
          },
        };
        requests.push(request);
        program.auto?.(request);
      });
      if (!alive()) return;
      if (next.error) {
        step({ source: 'SYSTEM', type: 'ERROR_MESSAGE', error: next.error }, { step_type: 'error_message' });
        return finish(1, { status: 'ERROR', response: '', error: next.error, finished_reason: 'error' });
      }
      if (next.text) run.answers.push(next.text);
      step({
        source: 'MODEL', type: 'PLANNER_RESPONSE', ...(next.text ? { content: next.text } : {}),
        ...(next.commands.length ? { tool_calls: next.commands.map((CommandLine) => ({ name: 'run_command', args: { CommandLine } })) } : {}),
      }, { step_type: 'agent_response', ...(next.text ? { text_delta: `${next.text}\n` } : {}) });
      for (const command of next.commands) {
        const tool = { step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: command } } };
        print({ event: 'step_update', step_update: { conversation_id: id, step_index: rows.length, state: 'ACTIVE', ...tool } });
        step({ source: 'MODEL', type: 'GENERIC', content: `ran ${command}` }, { ...tool, tool_info: { ...tool.tool_info, output: `ran ${command}` } });
      }
      if (!next.commands.length) return finish(0, { status: 'SUCCESS', response: run.answers.map((text) => `${text}\n`).join('') });
    }
  }

  return program;
}

// Options of a hub that has the played program and no other, so that no failover ever starts a real one.
export const onlyAgy = (program) => ({ spawnImpl: program.spawnImpl, detectCliOnPath: (name) => ({ installed: name === 'agy' }) });

async function useAccount(hub, id, profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const added = await hub.api('/api/telogins', { action: 'update', id, enabled: true, profileDir });
  assert.ok(added.status < 300, JSON.stringify(added.json));
}

// One hub with one Antigravity lead that has an account, and so a home folder with hooks, of its own.
export async function agyFixture(t, { options = {} } = {}) {
  const dir = tempDir(t, 'agy');
  const workspace = path.join(dir, 'work');
  const account = path.join(dir, 'agy-account');
  fs.mkdirSync(workspace);
  const program = agyProgram();
  const hub = await openHub(t, path.join(dir, 'state'), workspace, { ...onlyAgy(program), ...options });
  await useAccount(hub, 'acc-antigravity-local', account);
  const created = await hub.api('/api/leads', { name: 'Antigravity lead', provider: 'antigravity', model: 'gemini-4-neon-high', mode: 'ACT', workspace });
  assert.ok(created.status < 300, JSON.stringify(created.json));
  return { dir, workspace, account, program, hub, lead: leadApi(hub, created.json.lead.id) };
}

export const holds = (request, text) => request.texts.filter((entry) => entry.includes(text)).length;

// Starts a turn and brings it to its second model request, which is left open.
export async function busyAgyLead(t, { first = 'I start with the first wall.', ...extra } = {}) {
  const ctx = await agyFixture(t, extra);
  await ctx.lead.send('Paint the house.');
  (await ctx.program.request(0)).runs('echo one', first);
  return { ...ctx, second: await ctx.program.request(1) };
}

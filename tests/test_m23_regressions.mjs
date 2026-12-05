import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fixture, until } from './m23-delegation-fixture.mjs';
import { fixtureFolder, boot, configureAccounts, eventually, worker } from './m23-subscription-fixture.mjs';
import { matchesStateFile } from './fixture-state-path.mjs';

test('worker retry rechecks subscription eligibility before provider launch', async (t) => {
  const folder = fixtureFolder(t);
  const stateDir = path.join(folder, 'state');
  const attempts = [];
  const hub = await boot(stateDir, {
    attempts,
    response: (attempt) => attempt.profile === profiles.codex
      ? { limit: true, text: 'You have hit your usage limit', reset: Math.floor(Date.now() / 1000) + 3600 }
      : { text: 'Synthetic continuation completed' },
  });
  const profiles = await configureAccounts(hub, folder, { secondCodex: true });
  const { id } = await hub.addLead(folder, { accountId: 'acc-codex-local', parallelism: 'max' });
  const stateFile = path.join(stateDir, 'harness-state.json');
  const originalOpen = fs.promises.open;
  let releaseWrite;
  const release = new Promise((resolve) => { releaseWrite = resolve; });
  let held = false;
  fs.promises.open = async function (name, ...args) {
    const handle = await originalOpen.call(this, name, ...args);
    if (held || !matchesStateFile(name, stateFile, { temporary: true })) return handle;
    const write = handle.writeFile.bind(handle);
    handle.writeFile = async (payload, ...writeArgs) => {
      const saved = JSON.parse(payload).leads.find((lead) => lead.id === id);
      if (!held && saved?.workers.some((row) => row.restartDispatch?.body?.accountId === 'cx-backup')) {
        held = true;
        await release;
      }
      return write(payload, ...writeArgs);
    };
    return handle;
  };
  try {
    const sent = await hub.request(`/api/leads/${id}/dispatch-worker`, {
      objective: 'Synthetic account-transition review', provider: 'codex', folder,
    });
    assert.equal(sent.status, 201);
    await eventually(() => held, Boolean);
    assert.equal(attempts.some((attempt) => attempt.profile === profiles.codexBackup), false);
    await hub.mutate({ action: 'update', id: 'cx-backup', enabled: false });
    const accounts = (await hub.request('/api/telogins')).data.accounts;
    assert.equal(accounts.find((account) => account.id === 'cx-backup').enabled, false);
    assert.equal(accounts.find((account) => account.id === 'acc-claude-local').enabled, true);
    releaseWrite();
    const final = await eventually(() => hub.getLead(id), (lead) => worker(lead, sent.data.worker.id)?.status === 'done');
    assert.equal(attempts.some((attempt) => attempt.profile === profiles.codexBackup), false,
      'The disabled profile reached the synthetic CLI.');
    assert.equal(worker(final, sent.data.worker.id).failover.toAccountId, 'acc-claude-local');
    assert.deepEqual(attempts.filter(({ prompt }) => prompt?.includes('Synthetic account-transition review')).map(({ profile }) => profile),
      [profiles.codex, profiles.claude]);
  } finally {
    releaseWrite();
    fs.promises.open = originalOpen;
  }
});

test('worker restart recovers an admitted cross-vendor retry before its first turn', async (t) => {
  const folder = fixtureFolder(t);
  const stateDir = path.join(folder, 'state');
  const attempts = [];
  const hub = await boot(stateDir, {
    attempts,
    holdThread: () => true,
    response: (attempt) => attempt.provider === 'claude'
      ? { limit: true, reset: Math.floor(Date.now() / 1000) + 3600, text: 'You have hit your usage limit' }
      : { text: 'Synthetic fallback completed' },
  });
  const profiles = await configureAccounts(hub, folder);
  const { id } = await hub.addLead(folder, { accountId: 'acc-claude-local', provider: 'claude', parallelism: 'max' });
  const task = 'Synthetic cross-vendor worker restart';
  const accepted = await hub.request(`/api/leads/${id}/dispatch-worker`, { provider: 'claude', objective: task, folder });
  assert.equal(accepted.status, 201);
  const workerId = accepted.data.worker.id;
  const firstFallback = await eventually(() => attempts.find((attempt) => attempt.profile === profiles.codex),
    (attempt) => attempt?.opened === 'thread/start');
  assert.equal(firstFallback.prompt, null);
  const readWorker = () => worker(JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'))
    .leads.find((lead) => lead.id === id), workerId);
  const inFlight = readWorker();
  assert.equal(inFlight.restartDispatch.body.provider, 'codex');
  assert.equal(inFlight.restartDispatch.body.accountId, 'acc-codex-local');
  await hub.harness.close();
  assert.equal(readWorker().restartDispatch.pending, true);

  const after = [];
  const restored = await boot(stateDir, { attempts: after, response: () => ({ text: 'Recovered fixture worker' }) });
  const lead = await eventually(() => restored.getLead(id), (row) => row.workers.some(
    (entry) => entry.objective === task && entry.status === 'done',
  ) || worker(row, workerId)?.logs.some((line) => line.includes('saved_worker_session_unavailable'))
    || worker(row, workerId)?.statusLine?.includes('saved_worker_session_unavailable'));
  const result = lead.workers.find((entry) => entry.objective === task && entry.status === 'done');
  const original = worker(lead, workerId);
  assert.ok(result, original.statusLine || original.logs.at(-1));
  assert.equal(after.filter((attempt) => attempt.prompt?.includes(task)).length, 1);
  assert.equal(after.find((attempt) => attempt.prompt?.includes(task)).opened, 'thread/start');
  assert.equal(result.cliSession.provider, 'codex');
});

test('worker result is retained without running in a changed workspace', async (t) => {
  const f = await fixture(t);
  const from = path.join(f.folder, 'original');
  const to = path.join(f.folder, 'changed');
  fs.mkdirSync(from);
  fs.mkdirSync(to);
  const id = await f.addLead({ workspace: from });
  await f.chat(id, 'Fixture parent owns the original folder');
  const parent = await f.attemptFor('Fixture parent owns the original folder');
  const accepted = await f.command(id, '', { task: 'Evaluate the original fixture folder' }, parent.env.TEHARNESS_RUN_TOKEN);
  assert.equal(accepted.status, 201);
  const workerId = accepted.data.worker.id;
  const worker = await f.attemptFor('Evaluate the original fixture folder');
  assert.equal(worker.cwd, from);

  const ordinary = await f.request(`/api/leads/${id}/message`, { text: 'Bound ordinary queue item' });
  assert.equal(ordinary.status, 202);
  worker.finish('Verified synthetic observations from the original folder.');
  await until(async () => (await f.getLead(id)).pendingWorkerResults?.length === 1);
  const update = await f.request(`/api/leads/${id}`, { workspace: to }, {}, 'PATCH');
  assert.equal(update.status, 200);
  parent.finish();

  const followUp = () => f.attempts.find((attempt) => attempt.prompt?.includes(`(${workerId}) finished:`));
  const moved = await until(async () => {
    const lead = await f.getLead(id);
    const index = lead.messages.findIndex((message) => message.id === `worker_result_${workerId}`);
    return (followUp() || (index >= 0 && lead.messages[index + 1]?.text.includes('execution settings changed'))) && lead;
  });
  assert.equal(followUp()?.cwd, undefined, 'The worker-result follow-up started in the changed workspace.');
  const resultIndex = moved.messages.findIndex((message) => message.id === `worker_result_${workerId}`);
  assert.match(moved.messages[resultIndex + 1].text, /execution settings changed/);
  assert.equal(f.attempts.some((attempt) => attempt.prompt?.includes('Bound ordinary queue item')), false);
  assert.ok(moved.messages.some((message) => message.text.includes('execution settings changed')));
  assert.equal(moved.messages.filter((message) => message.workerResult?.workerId === workerId && message.kind === 'worker-result').length, 1);
  const archived = await f.request(`/api/leads/${id}/workers/${workerId}/result`);
  assert.equal(archived.status, 200);
  assert.equal(archived.data.worker.folder, from);
});

test('a stopped worker holds its hub CLI slot until its driver exits, and its lead keeps starting workers meanwhile', async (t) => {
  const f = await fixture(t);
  // The removed per-lead limit is ignored: it used to refuse every start below with worker_lead_limit.
  assert.equal((await f.request('/api/settings', { maxWorkersPerLead: 1 })).status, 200);
  const id = await f.addLead();
  await f.chat(id, 'Fixture parent stays active for the capacity check');
  const parent = await f.attemptFor('Fixture parent stays active for the capacity check');
  const start = (task) => f.command(id, '', { task }, parent.env.TEHARNESS_RUN_TOKEN);
  const slotsInUse = async () => (await f.request('/api/state')).data.launchStatus.used;

  const first = await start('Initial capacity fixture');
  assert.equal(first.status, 201);
  const exiting = await f.attemptFor('Initial capacity fixture');
  exiting.deferExit = true;
  const beside = await start('Concurrent worker beside the first');
  assert.equal(beside.status, 201, JSON.stringify(beside.data));
  const besideAttempt = await f.attemptFor('Concurrent worker beside the first');
  const withBoth = await slotsInUse();
  const stop = f.request(`/api/leads/${id}/workers/${first.data.worker.id}/stop`, {});
  let whileExiting;
  let slotsWhileExiting;
  try {
    await until(() => exiting.stopRequested);
    assert.equal(exiting.proc.exitCode, null);
    slotsWhileExiting = await slotsInUse();
    whileExiting = await start('Replacement before exit');
  } finally {
    exiting.deferExit = false;
    exiting.proc.kill();
    assert.equal((await stop).status, 200);
  }
  assert.equal(slotsWhileExiting, withBoth, 'The stopped worker released its CLI slot before its driver exited.');
  assert.equal(whileExiting.status, 201, JSON.stringify(whileExiting.data));
  const replacement = await f.attemptFor('Replacement before exit');
  assert.notEqual(replacement.proc, exiting.proc);
  // After the exit only the stopped worker's slot is returned; the replacement holds its own.
  await until(async () => (await slotsInUse()) === withBoth);
  besideAttempt.finish();
  replacement.finish();
});

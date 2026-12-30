import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseGoalCommand,
  parseLoopCommand,
  parseSchedulerCommand,
  parseHillclimbCommand,
  isProviderGoalLimitRejection,
  agyGoalDelivery,
} from '../server/lib/goal-loop.mjs';

const longObjective = 'Improve the paper. '.repeat(1692).slice(0, 32148).trim();

test('D414 parsers accept objectives longer than 4000 characters', () => {
  assert.ok(longObjective.length > 32000);
  const goal = parseGoalCommand(`/goal ${longObjective}`);
  assert.equal(goal.ok, true);
  assert.equal(goal.action, 'set');
  assert.equal(goal.objective, longObjective);
  const edited = parseGoalCommand(`/goal edit ${longObjective}`);
  assert.equal(edited.ok, true);
  assert.equal(edited.objective, longObjective);
  const loop = parseLoopCommand(`/loop ${longObjective}`);
  assert.equal(loop.ok, true);
  assert.equal(loop.prompt, longObjective);
  const sched = parseSchedulerCommand(`/scheduler ${longObjective}`);
  assert.equal(sched.ok, true);
  assert.equal(sched.objective, longObjective);
  const climb = parseHillclimbCommand(`/hillclimb ${longObjective}`);
  assert.equal(climb.ok, true);
  assert.equal(climb.objective, longObjective);
});

test('D414 agy native /goal drops overlay and over-cap conditions off the /goal parser', () => {
  const short = agyGoalDelivery({ slashLead: '/goal Ship the fix', trailingContext: '', objective: 'Ship the fix', turnNumber: 1 });
  assert.equal(short.kind, 'native');
  assert.equal(short.prompt, '/goal Ship the fix');
  const hinted = agyGoalDelivery({ slashLead: '/goal Ship the fix', trailingContext: 'Keep going.', objective: 'Ship the fix', turnNumber: 1 });
  assert.equal(hinted.kind, 'native');
  assert.equal(hinted.prompt.startsWith('/goal Ship the fix'), true);
  const covered = agyGoalDelivery({ slashLead: '/goal Ship the fix', trailingContext: 'note', objective: 'Ship the fix', turnNumber: 1, overlayAttached: true });
  assert.equal(covered.kind, 'harness');
  assert.equal(covered.prompt.startsWith('/goal'), false);
  const overlaid = agyGoalDelivery({ slashLead: '/goal Ship the fix', trailingContext: 'Assigned folder: work', objective: 'Ship the fix', turnNumber: 1 });
  assert.equal(overlaid.kind, 'harness');
  assert.equal(overlaid.prompt.startsWith('/goal'), false);
  assert.match(overlaid.prompt, /Ship the fix/);
  assert.match(overlaid.prompt, /Assigned folder: work/);
  const wide = agyGoalDelivery({ slashLead: `/goal ${longObjective}`, trailingContext: '', objective: longObjective, turnNumber: 2 });
  assert.equal(wide.kind, 'harness');
  assert.equal(wide.prompt.startsWith('/goal'), false);
  assert.match(wide.prompt, /Continuation/);
  assert.match(wide.prompt, /Improve the paper/);
});

test('D414 provider length rejection is not a completed goal', () => {
  assert.equal(isProviderGoalLimitRejection('Goal condition is limited to 4000 characters (got 32148)'), true);
  assert.equal(isProviderGoalLimitRejection('Goal marked achieved.'), false);
});

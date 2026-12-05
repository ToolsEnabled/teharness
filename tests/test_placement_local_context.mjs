import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyTaskPlacement, detectLocalContextNeeds, checkHostedAnswer } from '../server/lib/fx-contract.mjs';

const optedIn = { mode: 'ACT', policyMode: 'teci-api', teciApiEnabled: true };

test('A request that needs this machine or the conversation is never sent to the hosted API', () => {
  const local = [
    'Read package.json in this folder and tell me the package name and version in one line.',
    'Summarize the diff',
    'Why does the build fail?',
    'Run the tests and fix what breaks',
    'What does server/lib/doctrine.mjs export?',
    'continue',
    'Now do the same for the other one',
    'Is it safe?',
    'Which version did you just tell me? Answer with only the version.',
    'And what about Python?',
    'Give me another example',
  ];
  for (const prompt of local) {
    const placed = classifyTaskPlacement(prompt, optedIn);
    assert.equal(placed.eligibleForOffload, false, `must stay local: ${prompt}`);
    assert.equal(placed.offloaded, false);
    assert.equal(placed.savedTokensK, 0);
    assert.ok(Array.isArray(placed.localContext) && placed.localContext.length > 0, `reason given: ${prompt}`);
  }
});

test('A self-contained question may still go to the hosted API when the user opted in', () => {
  for (const prompt of ['What is 19 * 23?', 'Explain what a mutex is in two sentences.', 'Convert 72 degrees Fahrenheit to Celsius.']) {
    assert.equal(detectLocalContextNeeds(prompt).needsLocal, false, prompt);
    assert.equal(classifyTaskPlacement(prompt, optedIn).eligibleForOffload, true, prompt);
  }
  // Without the opt-in nothing is eligible, whatever the prompt says.
  assert.equal(classifyTaskPlacement('What is 19 * 23?', { mode: 'ACT', policyMode: 'local-only', teciApiEnabled: false }).eligibleForOffload, false);
});

test('Saver recognizes standalone requests while keeping workspace and follow-up turns on the lead', () => {
  const saver = { ...optedIn, preset: 'saver' };
  for (const prompt of ['Could you explain why ice floats?', 'Summarize this paragraph: Snow blankets the hill.',
    'Could you please add 19 and 23? Return only the number.', 'Convert this list to a JSON array of integers: 3, 8, 13. Output JSON only.']) {
    assert.equal(classifyTaskPlacement(prompt, optedIn).eligibleForOffload, false, prompt);
    assert.equal(classifyTaskPlacement(prompt, saver).eligibleForOffload, true, prompt);
  }
  for (const prompt of ['Could you explain that?', 'Can you summarize the diff?', 'Summarize this paragraph',
    'Can you add another example?', 'Please summarize this paragraph: use the earlier answer.']) {
    assert.equal(classifyTaskPlacement(prompt, saver).eligibleForOffload, false, prompt);
  }
  assert.equal(classifyTaskPlacement('What is 7 + 5?', { ...saver, touchedFiles: ['notes.md'] }).eligibleForOffload, false);
});

test('Hosted completion rejects observed non-answers and incorrect structured results', () => {
  assert.equal(checkHostedAnswer('What is 6 * 7?', '6 * 7 is 42.').output, '42');
  assert.equal(checkHostedAnswer('What is 6 * 7?', '41').reason, 'wrong_numeric_answer');
  const array = 'Convert this list to a JSON array of integers: 3, 8, 13. Output JSON only.';
  assert.equal(checkHostedAnswer(array, '[3, 8, 13]').output, '[3, 8, 13]');
  for (const wrong of ['{"length":12,"value":3,"is":true}', '[3,13,8]', 'invalid']) {
    assert.equal(checkHostedAnswer(array, wrong).reason, 'wrong_json_array');
  }
  const classify = 'Classify this sentence: The delivery was excellent. Answer positive or negative.';
  assert.equal(checkHostedAnswer(classify, 'Positive').output, 'Positive');
  assert.equal(checkHostedAnswer(classify, 'Let me look into that.').reason, 'expected_one_of_requested_options');
  assert.equal(checkHostedAnswer('Classify the message.', 'None of the available tools can do that, so I cannot answer it here.').reason, 'no_answer');
});

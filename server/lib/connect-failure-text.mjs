// Plain-language text for a failure reported by a connected computer.
//
// A connected computer answers a refused or failed turn with a short machine code such as
// `provider_model_unavailable`. Shown on its own in a chat that code tells the reader nothing: not
// which sign-in, which model, or what to do next. This module turns every bare code into a sentence
// that names the computer, the vendor and the model, and it keeps the code at the end so the exact
// cause stays searchable. Text that already reads as a sentence is returned unchanged.

const CODE_RE = /^[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+$/;

const EXPLANATIONS = new Map([
  ['provider_model_unavailable', ({ vendor, computer, model }) =>
    `the ${vendor} sign-in that ${computer} is using right now does not include ${model}. `
    + `Nothing was run on another model. Send again after ${computer} rotates to a sign-in that has ${model}, or change this lead's model yourself.`],
  ['provider_seat_unavailable', ({ vendor, computer }) =>
    `${computer} has no usable ${vendor} sign-in right now. Send again after its sign-in is refreshed.`],
  ['windows_provider_not_configured', ({ vendor, computer }) =>
    `${vendor} is not set up on ${computer}, so it cannot run this lead there.`],
  ['provider_quota_exhausted', ({ vendor, computer }) =>
    `the ${vendor} sign-in on ${computer} is at its usage limit. Send again after it resets or ${computer} rotates to another sign-in.`],
  ['provider_auth_required', ({ vendor, computer }) =>
    `the ${vendor} sign-in on ${computer} needs to be signed in again.`],
  ['cli_not_found', ({ vendor, computer }) =>
    `the ${vendor} agent program was not found on ${computer}.`],
  ['knowledge_unavailable', ({ computer }) =>
    `Knowledge could not be attached on ${computer}, so the turn was not started without it.`],
]);

export function isBareFailureCode(text) {
  return CODE_RE.test(String(text || '').trim());
}

// Returns text fit for a chat message. `raw` is whatever the connected computer reported.
export function describeConnectFailure(raw, { computer = 'the connected computer', vendor = 'the agent', model = 'the selected model' } = {}) {
  const text = String(raw || '').trim();
  if (!text) return `${computer} did not say why the turn failed.`;
  if (!isBareFailureCode(text)) return text;
  const explain = EXPLANATIONS.get(text.toLowerCase().replace(/-/g, '_'));
  const body = explain
    ? explain({ computer, vendor, model: model || 'the selected model' })
    : `${computer} refused the turn for ${vendor} and gave only a code.`;
  return `${body.charAt(0).toUpperCase()}${body.slice(1)} (code: ${text})`;
}

export function trackLeadTools(openTools, event) {
  // A missing ID cannot establish which of several outstanding calls completed.
  const id = event.callId == null || event.callId === '' ? null : String(event.callId);
  if (event.type === 'tool_call') openTools.add(id ?? Symbol());
  if (event.type === 'tool_result') {
    openTools.delete(id ?? [...openTools].find((key) => typeof key === 'symbol'));
  }
}

export function isLeadModelOutput(event) {
  return ['tool_call', 'tool_result', 'approval_request'].includes(event.type)
    || (['thinking', 'assistant_text', 'assistant_text_delta'].includes(event.type)
      && typeof event.text === 'string' && Boolean(event.text.trim()));
}

export function formatProviderWaitDuration(elapsedSec) {
  if (elapsedSec < 60) return `${elapsedSec} s`;
  const mins = Math.floor(elapsedSec / 60);
  const seconds = elapsedSec % 60;
  return seconds ? `${mins} min ${seconds} s` : `${mins} min`;
}

"use strict";
// A provider restore snapshot is a baseline, never an attributed live turn.
// Project only numeric counters; missing or inconsistent core counters stay unknown.
function codexUsageBaseline(threadId, turnId, total) {
  const id = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value);
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (!id(threadId) || !id(turnId) || !total || typeof total !== 'object' || Array.isArray(total)) return null;
  const keys = ['inputTokens','outputTokens','totalTokens','cachedInputTokens','cacheWriteInputTokens','reasoningOutputTokens'];
  const projected = Object.fromEntries(keys.filter(key => count(total[key])).map(key => [key,total[key]]));
  if (!keys.slice(0,3).every(key => count(projected[key]))
      || !count(projected.inputTokens + projected.outputTokens)
      || projected.inputTokens + projected.outputTokens !== projected.totalTokens
      || (projected.cachedInputTokens ?? 0) + (projected.cacheWriteInputTokens ?? 0) > projected.inputTokens
      || (projected.reasoningOutputTokens ?? 0) > projected.outputTokens) return null;
  return {threadId,turnId,total:projected};
}
module.exports = { codexUsageBaseline };

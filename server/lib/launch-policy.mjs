export const launchFields = {
  maxCpuPercent: value => Number.isInteger(value) && value >= 1 && value <= 100,
  maxLoadPerCore: value => Number.isFinite(value) && value > 0,
  maxConcurrentClis: value => Number.isSafeInteger(value) && value > 0,
  remoteFallbackSec: value => Number.isSafeInteger(value) && value > 0,
};

export function launchScopeMatches(scope, { workspaceId, computerId }) {
  return (!scope.workspaceId || scope.workspaceId === workspaceId)
    && (!scope.computerId || scope.computerId === computerId);
}

export function launchScopeEquals(a, b) {
  return a.workspaceId === b.workspaceId && a.computerId === b.computerId;
}

export function launchDefaults(state) {
  return Object.fromEntries(Object.keys(launchFields).map(key => [key, state[key]]));
}

export function launchOverridesFor(state, scope) {
  return (state.launchOverrides || []).filter(rule => launchScopeMatches(rule, scope))
    .sort((a, b) => Number(Boolean(a.workspaceId)) + 2 * Number(Boolean(a.computerId))
      - Number(Boolean(b.workspaceId)) - 2 * Number(Boolean(b.computerId)));
}

export function resolveLaunchLimits(state, scope) {
  return Object.assign(launchDefaults(state), ...launchOverridesFor(state, scope).map(rule => rule.limits));
}

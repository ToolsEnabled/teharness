// tesolo-constants.mjs — extracted verbatim from tesolo-agent.mjs

export const LOCAL_STEP_TIMEOUT_MS = 900_000;

export const LOCAL_STEP_MAX_MS = 3_600_000;

export const LOCAL_TRANSPORT_RETRY_DELAYS_MS = Object.freeze([3_000, 5_000, 8_000, 12_000, 15_000, 20_000, 30_000]);

export const FAST_LOCAL_TRANSPORT_RETRY_DELAYS_MS = Object.freeze([2_000, 4_000]);

export const CUSTOM_API_TRANSPORT_RETRY_DELAYS_MS = Object.freeze([2_000, 4_000, 8_000, 15_000, 25_000]);

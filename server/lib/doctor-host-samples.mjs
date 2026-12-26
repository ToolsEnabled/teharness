import { readFile } from 'node:fs/promises';

// Linux reports full memory and I/O stalls as a rolling percentage and a cumulative
// microsecond counter. The counter also covers stalls between Doctor checks.
export function parseMemoryPressure(text) {
  const line = String(text).split('\n').find(row => /^full\s/.test(row));
  const avg = Number(line?.match(/\savg10=(\d+(?:\.\d+)?)(?:\s|$)/)?.[1]);
  const total = Number(line?.match(/\stotal=(\d+)(?:\s|$)/)?.[1]);
  return {
    avg10: Number.isFinite(avg) && avg <= 100 ? avg : null,
    total: Number.isSafeInteger(total) ? total : null,
  };
}

const historyMs = 15 * 60_000;
const readPressure = () => process.platform === 'linux'
  ? readFile('/proc/pressure/memory', 'utf8') : null;

const readIoPressure = () => process.platform === 'linux'
  ? readFile('/proc/pressure/io', 'utf8') : null;

async function measure(probe) {
  try { return parseMemoryPressure(await probe()); }
  catch { return { avg10: null, total: null }; }
}

function summary(history, field, at) {
  const samples = history.map(row => ({ at: row.at, ...row[field] }));
  const { avg10, total } = samples.at(-1);
  const peak = samples.reduce((a, b) => b.avg10 != null && (a == null || a.avg10 <= b.avg10) ? b : a, null);
  let first = null;
  if (total != null) {
    let limit = total;
    for (let i = samples.length - 1; i >= 0; i--) {
      if (samples[i].total == null) continue;
      if (samples[i].total > limit) break;
      first = samples[i];
      limit = first.total;
    }
  }
  const spanMs = first && at - first.at;
  const stalledMs = first && (total - first.total) / 1000;
  const timed = spanMs > 0 && stalledMs <= spanMs;
  return {
    stallPct10s: avg10, peakStallPct10s: peak?.avg10 ?? null, peakAt: peak?.at ?? null,
    stallSeconds: timed ? Number((stalledMs / 1000).toFixed(2)) : null,
    stallSince: timed ? first.at : null,
  };
}

// Per engine. No new timers, alerts, log volume or remediation policy.
export function createHostSamples(probe = readPressure, ioProbe = probe === readPressure ? readIoPressure : () => null) {
  let samples = [];
  return async (at, freePct) => {
    if (!Number.isFinite(at) || !Number.isFinite(freePct) || freePct < 0 || freePct > 100) return null;
    const [memory, io] = await Promise.all([measure(probe), measure(ioProbe)]);
    const previous = samples.at(-1);
    if (previous && at < previous.at) samples = [];
    samples.push({ at, freePct, memory, io });
    // The regular 5 s minimum interval fits with room for manual checks.
    samples = samples.filter(s => at - s.at <= historyMs).slice(-256);
    const low = samples.reduce((a, b) => a.freePct < b.freePct ? a : b);
    return {
      at, count: samples.length, since: samples[0].at,
      lowFreePct: low.freePct, lowAt: low.at,
      ...summary(samples, 'memory', at),
      io: summary(samples, 'io', at),
    };
  };
}

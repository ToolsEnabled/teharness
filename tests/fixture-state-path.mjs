import fs from 'node:fs';
import path from 'node:path';

// Match the primary or its staging file, including writes through the hub's
// pinned directory descriptor. Keep faults scoped to this fixture's directory.
export function matchesStateFile(file, expected, { temporary = false } = {}) {
  if (typeof file !== 'string') return false;
  const basename = path.basename(file);
  const expectedName = path.basename(expected);
  if (temporary ? !basename.startsWith(expectedName + '.tmp.') : basename !== expectedName) return false;
  const directory = path.dirname(file);
  const expectedDir = path.dirname(expected);
  if (directory === expectedDir) return true;
  try {
    const actual = fs.statSync(directory, { bigint: true });
    const wanted = fs.statSync(expectedDir, { bigint: true });
    return actual.dev === wanted.dev && actual.ino === wanted.ino;
  } catch {
    return false;
  }
}

// Read the durable logical state regardless of whether it is a legacy C3
// monolith or the split-v1 layout used by current harnesses.
export function readHarnessState(stateDir) {
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
  if (state.historyFormat !== 'split-v1') return state;
  for (const lead of state.leads || []) {
    const safe = String(lead.id).replace(/[^A-Za-z0-9._-]/g, '_');
    const history = JSON.parse(fs.readFileSync(path.join(stateDir, 'lead-history', `${safe}.json`), 'utf8'));
    lead.messages = history.messages;
  }
  // Callers that write the hydrated object back are intentionally producing a
  // legacy monolith; do not leave a split-v1 marker on inline histories.
  delete state.historyFormat;
  return state;
}

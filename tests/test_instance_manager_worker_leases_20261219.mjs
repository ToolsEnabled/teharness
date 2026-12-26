import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  mergeBoundLeadsIntoPool,
  normalizeRunnerSlots,
} from '../server/lib/model-instances.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 1. parseBoundWindows preserves label, kind, owner, status, presetId from /internal/leases
const runnerStatus = {
  desktop: {
    slot: 0,
    target: 'desktop',
    active: true,
    healthy: true,
    port: 19100,
    endpoint_url: 'http://127.0.0.1:19100/v1',
    instance_slots: 8,
    bound_window_count: 2,
    bound_windows: [
      {
        window_id: 'im-worker-qwen-kv-signed-cuda',
        window_pid: 12345,
        owner: 'teharness-glimmer-swarm',
        kind: 'worker',
        label: 'qwen-kv-signed-cuda',
        status: 'working',
        preset_id: 'desktop-q4-i8-demo',
      },
      {
        window_id: 'lead-1',
        window_pid: 11111,
        owner: 'teharness-hub',
        kind: 'lead',
        label: 'Math Lead',
        status: 'idle',
      },
    ],
  },
  slots: {},
};

const pool = normalizeRunnerSlots(runnerStatus);
assert.equal(pool.desktop.boundWindows.length, 2);
assert.equal(pool.desktop.boundWindows[0].windowId, 'im-worker-qwen-kv-signed-cuda');
assert.equal(pool.desktop.boundWindows[0].label, 'qwen-kv-signed-cuda');
assert.equal(pool.desktop.boundWindows[0].kind, 'worker');
assert.equal(pool.desktop.boundWindows[0].owner, 'teharness-glimmer-swarm');
assert.equal(pool.desktop.boundWindows[0].status, 'working');
assert.equal(pool.desktop.boundWindows[0].presetId, 'desktop-q4-i8-demo');

// 2. mergeBoundLeadsIntoPool deduplicates boundLeads vs boundWindows and exposes extWindows
const leads = [
  {
    id: 'lead-1',
    name: 'Math Lead',
    provider: 'custom',
    customProviderId: 'local-gpu-instance',
    status: 'working',
    modelInstance: { target: 'desktop', slot: null, model: 'qwen-personal-1', instanceSlots: 8 },
  },
];
mergeBoundLeadsIntoPool(pool, leads);
assert.equal(pool.desktop.boundLeads.length, 1);
assert.equal(pool.desktop.extWindows.length, 1);
assert.equal(pool.desktop.extWindows[0].label, 'qwen-kv-signed-cuda');
assert.equal(pool.desktop.boundCount, 2, '1 TEHarness lead + 1 external worker lease = 2 slots');
assert.equal(pool.desktop.freeInstanceSlots, 6, '8 - 2 = 6 free slots');

// 3. The TUI renders named extWindows holders
const tuiSrc = fs.readFileSync(path.join(ROOT, 'tui/teharness-tui.mjs'), 'utf8');
assert.ok(tuiSrc.includes('Active leased slots'), 'TUI renders active leased slots section');
assert.ok(tuiSrc.includes('pool.extWindows'), 'TUI reads pool.extWindows');

console.log('TEST_INSTANCE_MANAGER_WORKER_LEASES_OK');

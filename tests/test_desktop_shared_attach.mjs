import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';
import {
  mergeBoundLeadsIntoPool,
  normalizeInstanceEndpointUrl,
  normalizeRunnerSlots,
} from '../server/lib/model-instances.mjs';

function makeTempDir(prefix = 'teharness-fork-inst-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeRunner(stateDir, { desktopSlots = 8, colabSlots = 2, colabActive = false } = {}) {
  const runnerPath = path.join(stateDir, 'fake-runner.mjs');
  const logPath = path.join(stateDir, 'runner-calls.jsonl');
  const code = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const cmd = args[0] || 'status';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cmd, args }) + '\\n');
if (cmd === 'status') {
  console.log(JSON.stringify({
    ok: true,
    desktop: {
      active: true,
      healthy: true,
      port: 18100,
      target: 'desktop',
      model: 'qwen4-35b-teq1',
      model_family: 'qwen4-35b-teq1',
      preset_id: 'desktop-q4-i8-teq1',
      quant: 'TEQ1-ACTIVE',
      ctx: 1048576,
      instance_slots: ${desktopSlots},
      bound_windows: [],
      bound_window_count: 0,
    },
    slots: ${colabActive ? `{
      '1': {
        active: true,
        healthy: true,
        target: 'g4',
        slot: 1,
        port: 18110,
        endpoint_url: 'http://127.0.0.1:18110/v1',
        allocation_id: 'alloc-colab-1',
        model: 'qwen4-35b-teq1',
        model_family: 'qwen4-35b-teq1',
        preset_id: 'g4-q4-i2',
        instance_slots: ${colabSlots},
        bound_windows: [],
        bound_window_count: 0,
      }
    }` : '{}'},
  }));
} else if (cmd === 'attach') {
  const slotIdx = args.indexOf('--slot');
  const slot = slotIdx >= 0 ? Number(args[slotIdx + 1]) : 1;
  const winIdx = args.indexOf('--window-id');
  const windowId = winIdx >= 0 ? args[winIdx + 1] : null;
  console.log(JSON.stringify({
    ok: true,
    attached: true,
    slot,
    target: 'g4',
    allocation_id: 'alloc-colab-1',
    attachment_id: 'att-' + (windowId || 'x'),
  }));
} else if (cmd === 'detach') {
  console.log(JSON.stringify({ ok: true, detached: true }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`;
  fs.writeFileSync(runnerPath, code, { mode: 0o755 });
  fs.writeFileSync(path.join(stateDir, 'instance-runner.json'), JSON.stringify({
    command: process.execPath,
    argsPrefix: [runnerPath],
    desktopBaseUrl: 'http://127.0.0.1:18100/v1',
    colabSlot1BaseUrl: 'http://127.0.0.1:18110/v1',
    colabSlot2BaseUrl: 'http://127.0.0.1:18111/v1',
  }, null, 2));
  return { runnerPath, logPath };
}

test('Desktop accepts waiting leads without evicting any existing lead or changing the preset', async () => {
  const stateDir=makeTempDir('desktop-queue-');
  writeFakeRunner(stateDir, {desktopSlots:8});
  const instance=createHarnessServer({port:0,stateDir,execMode:'preview'});
  try {
    const {url}=await instance.listen();
    const ids=[];
    for(let i=0;i<10;i++) {
      const res=await fetch(url+'/api/instances/attach',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({slot:0,target:'desktop',leadAction:'spawn',replace:i>=8})});
      const data=await res.json();
      assert.equal(res.status,200,data.code);
      ids.push(data.lead.id);
    }
    const {desktop}=await (await fetch(url+'/api/instances/pool?includeRentals=0')).json();
    assert.equal(desktop.instanceSlots,8);
    assert.equal(desktop.boundCount,10);
    assert.equal(desktop.freeInstanceSlots,0);
    assert.deepEqual(desktop.boundLeads.map(x=>x.id).sort(),ids.sort());
    const log=fs.readFileSync(path.join(stateDir,'runner-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(!log.some(x=>['stop','launch','detach','preset'].includes(x.cmd)));
  } finally { await instance.close(); fs.rmSync(stateDir,{recursive:true,force:true}); }
});

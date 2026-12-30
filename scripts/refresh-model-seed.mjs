#!/usr/bin/env node
// refresh-model-seed.mjs — Writes server/lib/model-seed.v1.json: the models that the vendors' programs on this
// computer offer now. Run it before a release, so that a new installation starts with a fresh list. It signs in
// nowhere and starts no turn. A vendor whose program is missing or does not answer keeps the list it has.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_SEED } from '../server/lib/model-catalog.mjs';
import { DISCOVERY_VENDORS, discoverModels, vendorBin } from '../server/lib/model-discovery.mjs';
import { createModelLists } from '../server/lib/model-lists.mjs';
import { resolveLocalCommand } from '../server/lib/local-command.mjs';
import { MODEL_SEED_FILE, seedChecksum } from './lib/catalog-parity-gate.mjs';

export async function currentSeed({ seed = MODEL_SEED, discover = discoverModels, program = (vendor) => resolveLocalCommand(vendorBin(vendor))?.executable } = {}) {
  const lists = createModelLists({ seed: seed.vendors, known: seed.known });
  const vendors = {};
  const known = {};
  const answered = [];
  for (const vendor of DISCOVERY_VENDORS) {
    const command = program(vendor);
    const found = command ? await discover(vendor, { command }).catch(() => null) : null;
    if (found && lists.learn(vendor, `${vendor}:this-computer`, found) !== null) answered.push(vendor);
    const { models, more } = lists.catalog(vendor);
    vendors[vendor] = models.map(({ isNew, credits, context, ...row }) => row);
    const shown = new Set(models.map((row) => row.id));
    const others = [...new Set([...(seed.known?.[vendor] || []), ...more.map((row) => row.id)])].filter((id) => !shown.has(id));
    if (others.length) known[vendor] = others.sort();
  }
  const next = { writtenBy: 'scripts/refresh-model-seed.mjs', at: new Date().toISOString(), sha256: '', known, vendors };
  next.sha256 = seedChecksum(next);
  return { seed: next, answered };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const { seed, answered } = await currentSeed();
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', MODEL_SEED_FILE);
  if (answered.length) fs.writeFileSync(file, `${JSON.stringify(seed, null, 1)}\n`);
  for (const vendor of DISCOVERY_VENDORS) {
    console.log(`${vendor}: ${seed.vendors[vendor].map((row) => row.id).join(', ')}${answered.includes(vendor) ? '' : '  (no answer; list kept)'}`);
  }
  if (!answered.length) process.exitCode = 1;
}

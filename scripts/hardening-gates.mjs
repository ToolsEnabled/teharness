#!/usr/bin/env node
// hardening-gates.mjs — Run all generic deterministic hardening check gates (global:D155).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGuiCompositorPerf } from './lib/gui-compositor-gate.mjs';
import { checkNoAutoFirefox } from './lib/d152-no-auto-firefox-gate.mjs';
import { checkNoVendorOverride } from './lib/no-vendor-override-gate.mjs';
import { checkEsmSymlinkEntrypoints } from './lib/esm-symlink-entrypoint-gate.mjs';
import { checkHygiene } from './lib/d74-d129-hygiene-gate.mjs';
import { checkCatalogParity } from './lib/catalog-parity-gate.mjs';

export function runAllHardeningGates(repoDir) {
  const absRepo = path.resolve(repoDir);
  const results = [
    checkNoAutoFirefox(absRepo),
    checkNoVendorOverride(absRepo),
    checkEsmSymlinkEntrypoints(absRepo),
    checkHygiene(absRepo),
    checkCatalogParity(absRepo),
    { name: 'gui-compositor-perf', ...checkGuiCompositorPerf(absRepo) },
  ];
  const ok = results.every((r) => r.ok);
  return { ok, results };
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMain()) {
  const jsonMode = process.argv.includes('--json');
  const repoArgIdx = process.argv.indexOf('--repo');
  const repoDir = repoArgIdx >= 0 && process.argv[repoArgIdx + 1]
    ? process.argv[repoArgIdx + 1]
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const report = runAllHardeningGates(repoDir);
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const r of report.results) {
      const status = r.ok ? 'PASS' : 'FAIL';
      console.log(`[${status}] ${r.name} (scanned ${r.scannedFiles} file(s), ${r.violations.length} violation(s))`);
      for (const v of r.violations.slice(0, 15)) console.log(`  - ${v}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { probeMicroVmHost, readIsolationRegistry } from '../server/lib/workspace-microvm.mjs';
import { probeComputerMicroVmHost } from '../server/lib/computer-card-microvm.mjs';
import { resolveHarnessStateDir } from '../server/teharness-server.mjs';
import { hubAuthHeaders } from '../server/lib/operator-auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILDER_SCRIPT = path.resolve(__dirname, '../server/vendor/microvm/build-microvm-image.sh');
const COMPUTER_BUILDER_SCRIPT = path.resolve(__dirname, '../server/vendor/microvm/build-computer-microvm-image.sh');

function printUsage() {
  console.log(`Usage:
  teharness microvm status [--url <http-url>] [--state-dir <dir>] [--json]
  teharness microvm build-image [--out <dir>] [--kernel <vmlinuz>] [--initrd <initrd>]
  teharness microvm build-computer-image [--out <dir>] [--kernel <vmlinuz>] [--browser <path>]

Manage TEHarness KVM MicroVM guest images (workspace LUKS2 + Computer Card browser) and check host readiness.`);
}

export async function runMicroVmCommand(argv = []) {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printUsage();
    return 0;
  }

  if (sub === 'status') {
    let asJson = false;
    let url = null;
    let stateDir = process.env.TEHARNESS_STATE_DIR || resolveHarnessStateDir();
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--json') asJson = true;
      else if (argv[i] === '--url' && argv[i + 1]) url = argv[++i];
      else if (argv[i] === '--state-dir' && argv[i + 1]) stateDir = path.resolve(argv[++i]);
      else if (argv[i] === '--help' || argv[i] === '-h') { printUsage(); return 0; }
    }

    let hubInfo = null;
    const envHubUrl = process.env.TEHARNESS_HUB_URL || process.env.TEHARNESS_URL || '';
    const probeUrls = url
      ? [url]
      : [envHubUrl ? envHubUrl.replace(/\/+$/, '') : (process.env.TEHARNESS_PORT ? `http://127.0.0.1:${process.env.TEHARNESS_PORT}` : 'http://127.0.0.1:45280')];
    for (const candidate of probeUrls) {
      try {
        const res = await fetch(`${candidate.replace(/\/+$/, '')}/api/workspaces/isolation-host`, {
          headers: await hubAuthHeaders(candidate, { stateDir }),
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const parsed = await res.json();
          if (parsed?.ok) {
            hubInfo = { url: candidate, ...parsed };
            break;
          }
        }
      } catch { /* hub not listening on this port */ }
    }

    const host = hubInfo?.host || probeMicroVmHost(process.env, stateDir);
    const computerCardHost = hubInfo?.computerCardHost || probeComputerMicroVmHost(process.env, stateDir, { verifyDigests: false });
    let registry = hubInfo?.registry || { version: 1, workspaces: {} };
    if (!hubInfo) {
      try { registry = readIsolationRegistry(stateDir); } catch {}
    }
    const runningVms = Array.isArray(hubInfo?.runningVms) ? hubInfo.runningVms : [];
    const payload = {
      ok: true,
      hubUrl: hubInfo?.url || null,
      microVmMode: hubInfo ? Boolean(hubInfo.microVmMode) : null,
      stateDir,
      host,
      computerCardHost,
      registry,
      runningVms,
    };

    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
      return 0;
    }

    console.log(`TEHarness MicroVM Host Status (${host.platform}/${host.arch})`);
    console.log(`  KVM:           ${host.kvmAccessible ? 'accessible (/dev/kvm)' : (host.kvmAvailable ? 'present but not accessible' : 'unavailable')}`);
    console.log(`  Hypervisor:    ${host.hypervisor || 'none'} (${host.binaries?.qemu || host.binaries?.firecracker || 'not found'})`);
    console.log(`  cryptsetup:    ${host.binaries?.cryptsetup || 'not found'}`);
    console.log(`  bwrap fence:   ${host.readyForBwrapPortalFence ? host.binaries.bwrap : 'unavailable'}`);
    console.log(`  Hardware AES:  ${host.hardwareAes ? 'yes' : 'no'} | Confidential RAM (SEV-SNP/TDX): ${host.confidentialRamSupported ? 'yes' : 'no'}`);
    console.log(`  Guest image:   ${host.guestImageReady ? `ready (${host.guestImage.kernelVersion || 'verified'} @ ${host.guestImage.dir})` : 'not built (run: teharness microvm build-image)'}`);
    console.log(`  MicroVM ready: ${host.readyForMicroVmLuks2 ? 'YES' : 'NO'}`);
    console.log(`  Computer Card MicroVM: ${computerCardHost.ready ? `YES (${computerCardHost.browser?.binary || 'browser'} + ${computerCardHost.vncServer || 'vnc'} @ ${computerCardHost.imageDir})` : 'NO (run: teharness microvm build-computer-image)'}`);
    if (hubInfo) {
      console.log(`  Live hub:      ${hubInfo.url} (microVmMode=${hubInfo.microVmMode ? 'on' : 'off'}, runningVms=${runningVms.length})`);
      for (const vm of runningVms) {
        console.log(`    - ${vm.workspaceId}: PID ${vm.pid}, LUKS2 unlocked=${vm.luksUnlocked}, kernel=${vm.kernel}, mount=${vm.mount}`);
      }
    }
    return 0;
  }

  if (sub === 'build-image') {
    if (!fs.existsSync(BUILDER_SCRIPT)) {
      throw new Error(`Bundled MicroVM image builder not found: ${BUILDER_SCRIPT}`);
    }
    const passArgs = argv.slice(1);
    const hasOut = passArgs.some((a) => a === '--out') || (passArgs[0] && !passArgs[0].startsWith('-'));
    const env = { ...process.env };
    if (!hasOut && !env.TEHARNESS_MICROVM_IMAGE_DIR) {
      env.TEHARNESS_MICROVM_IMAGE_DIR = path.join(resolveHarnessStateDir(), 'microvm-images');
    }
    const res = spawnSync('bash', [BUILDER_SCRIPT, ...passArgs], {
      stdio: 'inherit',
      env,
      windowsHide: true,
    });
    if (res.error) throw res.error;
    return res.status ?? 1;
  }

  if (sub === 'build-computer-image') {
    if (!fs.existsSync(COMPUTER_BUILDER_SCRIPT)) {
      throw new Error(`Bundled Computer Card MicroVM image builder not found: ${COMPUTER_BUILDER_SCRIPT}`);
    }
    const passArgs = argv.slice(1);
    const hasOut = passArgs.some((a) => a === '--out') || (passArgs[0] && !passArgs[0].startsWith('-'));
    const env = { ...process.env };
    if (!hasOut && !env.TEHARNESS_MICROVM_IMAGE_DIR) {
      env.TEHARNESS_MICROVM_IMAGE_DIR = path.join(resolveHarnessStateDir(), 'microvm-images');
    }
    const res = spawnSync('bash', [COMPUTER_BUILDER_SCRIPT, ...passArgs], {
      stdio: 'inherit',
      env,
      windowsHide: true,
    });
    if (res.error) throw res.error;
    return res.status ?? 1;
  }

  throw new Error(`Unknown microvm subcommand "${sub}". Use "status", "build-image", or "build-computer-image".`);
}

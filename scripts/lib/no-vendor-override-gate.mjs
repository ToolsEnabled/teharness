// no-vendor-override-gate.mjs — Generic deterministic gate enforcing anti-spurious-switch
// failover integrity, neutral/Alt+A provider ordering, and absence of retracted D483 fallback
// blockers (teharness-fleet-routing:D13, teharness-release:D14, teharness:D341).
import fs from 'node:fs';
import path from 'node:path';

function lineOf(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function checkNoVendorOverride(repoDir) {
  const absRoot = path.resolve(repoDir);
  const violations = [];
  let scannedFiles = 0;

  // 1. Check server/teharness-server.mjs Connect submit loop, D13 anti-spurious-switch, and zero retracted D483 blocks
  const srvPath = path.join(absRoot, 'server/teharness-server.mjs');
  if (fs.existsSync(srvPath)) {
    scannedFiles += 1;
    const srv = fs.readFileSync(srvPath, 'utf8');

    const retractedPatterns = [
      [/\bstopForVendorAvailability\b/g, 'stopForVendorAvailability() blocks cross-vendor fallback on Connect'],
      [/\bownVendorOnly\b/g, 'ownVendorOnly blocks cross-vendor parked wakeups'],
      [/\bkeepsOwnModel\b/g, 'keepsOwnModel blocks model-capacity failover'],
      [/connectProviderQueue\s*=\s*lead\.te\?\.kind\s*===\s*TE_ORCH_CHOICE_ID/g, 'connectProviderQueue gated on TE_ORCH_CHOICE_ID blocks exhausted-vendor fallback'],
      [/providers:\s*lead\.te\?\.kind\s*===\s*TE_ORCH_CHOICE_ID/g, 'pickContinuation providers gated on TE_ORCH_CHOICE_ID blocks exhausted-vendor fallback'],
    ];
    for (const [re, desc] of retractedPatterns) {
      let m;
      while ((m = re.exec(srv)) !== null) {
        violations.push(`server/teharness-server.mjs:${lineOf(srv, m.index)}: [retracted-d483-fallback-block] ${desc} (teharness-release:D14)`);
      }
    }

    const queueMatch = /(?:let|const)\s+connectProviderQueue\s*=/.exec(srv);
    if (queueMatch) {
      const queueIdx = queueMatch.index;
      const preSlice = srv.slice(Math.max(0, queueIdx - 400), queueIdx + 300);
      const endIdx = srv.indexOf('const pickContinuation =', queueIdx);
      const slice = srv.slice(queueIdx, endIdx > queueIdx ? endIdx : queueIdx + 65000);
      const submitErrThrowRe = /\bthrow\s+submitErr\s*;/g;
      let m;
      while ((m = submitErrThrowRe.exec(slice)) !== null) {
        violations.push(`server/teharness-server.mjs:${lineOf(srv, queueIdx + m.index)}: [connect-submit-escape] raw "throw submitErr;" escapes Connect provider attempt loop`);
      }
      if (!slice.includes('lastAttemptProvMeta') || !slice.includes('lastAttemptModel')) {
        violations.push(`server/teharness-server.mjs:${lineOf(srv, queueIdx)}: [connect-error-attribution] Connect dispatch loop must track lastAttemptProvMeta & lastAttemptModel to prevent outer-provider mislabeling`);
      }
      if (!slice.includes('d?.failure?.diagnostic')) {
        violations.push(`server/teharness-server.mjs:${lineOf(srv, queueIdx)}: [connect-d13-diagnostic] Connect failure errCodeRaw must include d?.failure?.diagnostic for same-vendor rotated-seat session recovery (teharness-fleet-routing:D13)`);
      }
      if (!preSlice.includes('vendorPriorityOrder()')) {
        violations.push(`server/teharness-server.mjs:${lineOf(srv, queueIdx)}: [connect-d13-priority] Connect fallbackPool must read live vendorPriorityOrder() (Alt+A priority) per teharness-fleet-routing:D13`);
      }
      const agyOnlyTransientRe = /activeProvider\s*===\s*['"]antigravity['"][^\n]*retriedTransientConnectError/;
      const agyMatch = agyOnlyTransientRe.exec(slice);
      if (agyMatch) {
        violations.push(`server/teharness-server.mjs:${lineOf(srv, queueIdx + agyMatch.index)}: [fair-session-recovery] connectTransientFail must not restrict transientProviderFailure to Antigravity only (teharness-fleet-routing:D13)`);
      }
    }
  }

  // 2. Check server/lib/ files for hardcoded non-neutral provider-first preference arrays
  const libDir = path.join(absRoot, 'server/lib');
  if (fs.existsSync(libDir)) {
    const biasedRe = /\[\s*['"]antigravity['"]\s*,\s*['"]codex['"]\s*,\s*['"]grok['"]\s*,\s*['"]claude['"]/g;
    for (const ent of fs.readdirSync(libDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.mjs')) continue;
      const full = path.join(libDir, ent.name);
      scannedFiles += 1;
      const src = fs.readFileSync(full, 'utf8');
      let m;
      while ((m = biasedRe.exec(src)) !== null) {
        violations.push(`server/lib/${ent.name}:${lineOf(src, m.index)}: [vendor-order-bias] hardcoded non-neutral vendor priority array found (teharness:D341)`);
      }
    }
  }

  // 3. Check fair same-vendor session & transient recovery across all 4 CLI vendors (teharness-fleet-routing:D13 & teharness:D341)
  const subContPath = path.join(absRoot, 'server/lib/subscription-continuation.mjs');
  if (fs.existsSync(subContPath)) {
    const subSrc = fs.readFileSync(subContPath, 'utf8');
    for (const fnName of ['corruptedSessionFailure', 'missingConversationFailure', 'transientProviderFailure']) {
      const fnIdx = subSrc.indexOf(`function ${fnName}`);
      if (fnIdx >= 0) {
        const fnSlice = subSrc.slice(fnIdx, fnIdx + 650);
        const requiredVendors = ['antigravity', 'claude', 'codex', 'grok'];
        const missingVendors = requiredVendors.filter((v) => !new RegExp(`['"]${v}['"]`).test(fnSlice));
        if (missingVendors.length > 0) {
          violations.push(`server/lib/subscription-continuation.mjs:${lineOf(subSrc, fnIdx)}: [fair-session-recovery] ${fnName} must support all 4 CLI vendors fairly (missing: ${missingVendors.join(', ')}) per teharness-fleet-routing:D13 & teharness:D341`);
        }
      }
    }
  }
  const wrkPath = path.join(absRoot, 'server/lib/worker-runner.mjs');
  if (fs.existsSync(wrkPath)) {
    const wrkSrc = fs.readFileSync(wrkPath, 'utf8');
    const retryIdx = wrkSrc.indexOf('function retryWorkerProviderError');
    if (retryIdx >= 0) {
      const retrySlice = wrkSrc.slice(retryIdx, retryIdx + 320);
      if (/provider\s*!==\s*['"]antigravity['"]/.test(retrySlice)) {
        violations.push(`server/lib/worker-runner.mjs:${lineOf(wrkSrc, retryIdx)}: [fair-session-recovery] retryWorkerProviderError must not restrict session/transient recovery to Antigravity only (teharness-fleet-routing:D13)`);
      }
    }
  }

  return {
    name: 'no-vendor-override',
    ok: violations.length === 0,
    scannedFiles,
    violations,
  };
}

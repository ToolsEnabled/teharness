'use strict';

/**
 * Guard against unbounded recursive filesystem / home / parent-workspace scans
 * (`find /`, `find /home`, `rg /Users/.../Work`, `grep -r ~`, etc.) that
 * saturate disk I/O and swap across unrelated workspaces.
 *
 * Vendor-neutral and host-neutral: inspects path structure and depth flags
 * without hardcoding any machine hostname or username.
 */

function stripQuoted(command) {
  let out = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        out += '  ';
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch === quote ? ch : 'x';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function unquoteToken(token) {
  const trimmed = String(token || '').trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function classifyBroadScanTarget(rawTarget, cwd = null) {
  const target = unquoteToken(rawTarget).replace(/[\\/]+$/, '') || (String(rawTarget || '').trim().startsWith('/') ? '/' : '');
  if (!target) return null;
  if (target === '/' || /^[A-Za-z]:$/.test(target) || /^[A-Za-z]:\\?$/.test(String(rawTarget || '').trim())) {
    return { kind: 'filesystem-root', target: String(rawTarget || '').trim() };
  }
  if (target === '~' || target === '$HOME' || target === '${HOME}' || /^%USERPROFILE%$/i.test(target)) {
    return { kind: 'user-home-root', target };
  }
  const posixParts = target.startsWith('/') ? target.split('/').filter(Boolean) : null;
  if (posixParts) {
    // /home, /Users, /home/<user>, /Users/<user>
    if ((posixParts[0] === 'home' || posixParts[0] === 'Users') && posixParts.length <= 2) {
      return { kind: 'user-home-root', target };
    }
    // Shared top-level workspace container directly under a user profile (e.g. /home/<user>/Work or /Users/<user>/Work)
    if ((posixParts[0] === 'home' || posixParts[0] === 'Users') && posixParts.length === 3
        && /^(?:work|workspace|workspaces|projects|repos|src)$/i.test(posixParts[2])) {
      if (!cwd || String(cwd).replace(/[\\/]+$/, '') === target || !String(cwd).startsWith(target + '/')) {
        return { kind: 'shared-workspace-root', target };
      }
      return { kind: 'shared-workspace-root', target };
    }
  }
  const winMatch = /^[A-Za-z]:[\\/](?:Users|Documents and Settings)(?:[\\/]([^\\/]+))?(?:[\\/]([^\\/]+))?$/i.exec(target);
  if (winMatch) {
    if (!winMatch[2]) return { kind: 'user-home-root', target };
    if (/^(?:work|workspace|workspaces|projects|repos|src)$/i.test(winMatch[2])) {
      return { kind: 'shared-workspace-root', target };
    }
  }
  return null;
}

function hasBoundedDepth(tokens, tool) {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tool === 'find' && tok === '-maxdepth' && /^[0-4]$/.test(tokens[i + 1] || '')) return true;
    if ((tool === 'rg' || tool === 'grep') && /^--max-depth=(?:[0-4])$/.test(tok)) return true;
    if ((tool === 'rg' || tool === 'grep') && (tok === '--max-depth' || tok === '-d') && /^[0-4]$/.test(tokens[i + 1] || '')) return true;
  }
  return false;
}

function splitCommandSegments(command) {
  const text = typeof command === 'string' ? command : '';
  if (!text.trim()) return [];
  const skeleton = stripQuoted(text);
  const segments = [];
  let start = 0;
  for (let i = 0; i < skeleton.length; i += 1) {
    const two = skeleton.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(text.slice(start, i));
      i += 1;
      start = i + 1;
    } else if ('|;\r\n'.includes(skeleton[i])) {
      segments.push(text.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(text.slice(start));
  return segments.map(seg => seg.trim()).filter(Boolean);
}

function tokenizeSegment(segment) {
  const tokens = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(segment)) !== null) {
    tokens.push(match[0]);
  }
  while (tokens.length && (/^(?:!|sudo|env|nice|ionice|command|time)$/.test(tokens[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) {
    tokens.shift();
  }
  return tokens;
}

function inspectCommandScanBounds(command, { cwd = null } = {}) {
  for (const segment of splitCommandSegments(command)) {
    const tokens = tokenizeSegment(segment);
    if (!tokens.length) continue;
    const head = unquoteToken(tokens[0]).replace(/^.*[/\\]/, '').toLowerCase();
    if (head === 'find') {
      if (hasBoundedDepth(tokens, 'find')) continue;
      const pathTokens = [];
      for (let i = 1; i < tokens.length; i += 1) {
        const raw = unquoteToken(tokens[i]);
        if (raw.startsWith('-') || raw === '(' || raw === '!') break;
        pathTokens.push(raw);
      }
      for (const candidate of pathTokens) {
        const hit = classifyBroadScanTarget(candidate, cwd);
        if (hit) {
          return {
            ok: false,
            code: 'UNBOUNDED_ROOT_SCAN_REFUSED',
            tool: 'find',
            target: hit.target,
            targetKind: hit.kind,
            message: `Refusing unbounded recursive find across ${hit.kind} (${hit.target}); scope find to a project subdirectory or pass -maxdepth <= 4.`,
          };
        }
      }
    } else if (head === 'rg' || head === 'ripgrep') {
      if (hasBoundedDepth(tokens, 'rg')) continue;
      if (tokens.some(t => unquoteToken(t) === '--files-with-matches' ? false : false)) { /*noop*/ }
      for (let i = 1; i < tokens.length; i += 1) {
        const raw = unquoteToken(tokens[i]);
        if (raw === '--') {
          for (let j = i + 1; j < tokens.length; j += 1) {
            const hit = classifyBroadScanTarget(tokens[j], cwd);
            if (hit) return { ok: false, code: 'UNBOUNDED_ROOT_SCAN_REFUSED', tool: 'rg', target: hit.target, targetKind: hit.kind,
              message: `Refusing unbounded recursive rg across ${hit.kind} (${hit.target}); scope rg to the assigned project folder or pass --max-depth <= 4.` };
          }
          break;
        }
        if (raw.startsWith('-')) {
          if (['-g', '--glob', '-t', '--type', '-T', '--type-not', '-e', '--regexp', '-f', '--file', '-m', '--max-count', '-A', '-B', '-C', '--max-filesize', '--iglob'].includes(raw)) i += 1;
          continue;
        }
        const hit = classifyBroadScanTarget(raw, cwd);
        if (hit) {
          return {
            ok: false,
            code: 'UNBOUNDED_ROOT_SCAN_REFUSED',
            tool: 'rg',
            target: hit.target,
            targetKind: hit.kind,
            message: `Refusing unbounded recursive rg across ${hit.kind} (${hit.target}); scope rg to the assigned project folder or pass --max-depth <= 4.`,
          };
        }
      }
    } else if (head === 'grep' || head === 'egrep' || head === 'fgrep') {
      const recursive = tokens.slice(1).some(tok => {
        const raw = unquoteToken(tok);
        return raw === '--recursive' || raw === '--dereference-recursive' || (/^-[A-Za-z]*[rR]/.test(raw) && !raw.startsWith('--'));
      });
      if (!recursive || hasBoundedDepth(tokens, 'grep')) continue;
      for (let i = 1; i < tokens.length; i += 1) {
        const raw = unquoteToken(tokens[i]);
        if (raw.startsWith('-')) {
          if (['-e', '-f', '--include', '--exclude', '--exclude-dir', '-m', '-A', '-B', '-C'].includes(raw)) i += 1;
          continue;
        }
        const hit = classifyBroadScanTarget(raw, cwd);
        if (hit) {
          return {
            ok: false,
            code: 'UNBOUNDED_ROOT_SCAN_REFUSED',
            tool: 'grep',
            target: hit.target,
            targetKind: hit.kind,
            message: `Refusing unbounded recursive grep across ${hit.kind} (${hit.target}); scope grep to the assigned project folder.`,
          };
        }
      }
    }
  }
  return { ok: true };
}

function reviewContractScanBounds(contract) {
  if (!contract || typeof contract !== 'object') return [];
  const findings = [];
  const checks = Array.isArray(contract.checks) ? [...contract.checks] : [];
  if (Array.isArray(contract.catalog)) {
    for (const row of contract.catalog) {
      if (row?.semantics?.kind === 'task' && Array.isArray(row.semantics?.completion?.checks)) {
        checks.push(...row.semantics.completion.checks);
      }
    }
  }
  const cwd = typeof contract.scope?.folder === 'string' ? contract.scope.folder : null;
  for (const check of checks) {
    if (!check || typeof check.command !== 'string') continue;
    const verdict = inspectCommandScanBounds(check.command, { cwd });
    if (!verdict.ok) {
      findings.push({
        code: 'unbounded-scan',
        calculus: 'unbounded-scan',
        ref: String(check.id || 'check'),
        tool: verdict.tool,
        target: verdict.target,
        message: `Check ${check.id || 'check'} runs an unbounded ${verdict.tool} scan across ${verdict.targetKind} (${verdict.target}). Scope the check to the project folder or add an explicit depth bound.`,
      });
    }
  }
  return findings;
}

module.exports = Object.freeze({
  inspectCommandScanBounds,
  reviewContractScanBounds,
  classifyBroadScanTarget,
});

// Verifies D1801 Windows packaging/install.ps1 safety invariants (F1-F4, n1, m4):
//   F1: post-commit cleanup of genuine program-only .prev.* / .new.* orphan folders
//   F2: ancestor junction/reparse-point guard before removing empty directories during legacy cleanup
//   F3: relative -Prefix rejected from non-FileSystem PSProvider locations (e.g. HKCU:\)
//   F4: HTTPS-only download URLs (plain HTTP accepted solely for exact loopback test servers, no '@' credentials)
//   n1: manifest path validation rejects components whose Trim() is empty/./.. or ending in whitespace/dot
//   m4: user PATH read via DoNotExpandEnvironmentNames, written preserving REG_EXPAND_SZ, with WM_SETTINGCHANGE
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INSTALL_PS1 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../packaging/install.ps1');
const src = fs.readFileSync(INSTALL_PS1, 'utf8');

test('F1: post-commit cleanup removes only verified program-only .prev.* and .new.* sibling folders', () => {
  assert.match(src, /foreach \(\$pattern in @\("\$prefixLeaf\.prev\.\*", "\$prefixLeaf\.new\.\*"\)\)/);
  assert.match(src, /if \(Test-TEHarnessIsLink \$sib\) \{ continue \}/);
  assert.match(src, /\$sibKind = Get-TEHarnessTargetKind \$sib\.FullName/);
  assert.match(src, /if \(\$sibKind -eq "program"\)/);
});

test('F2: legacy cleanup checks every ancestor directory for links/junctions before deleting empty folders', () => {
  const fnStart = src.indexOf('function Remove-TEHarnessLegacyProgram');
  assert.ok(fnStart >= 0, 'Remove-TEHarnessLegacyProgram present');
  const fnEnd = src.indexOf('Write-Host "Removed $removed earlier program file(s)', fnStart);
  const body = src.slice(fnStart, fnEnd);
  assert.match(body, /\$ancestorLink = \$false/);
  assert.match(body, /while \(\$check\)/);
  assert.match(body, /\$linkCache\[\$check\]/);
  assert.match(body, /if \(\$ancestorLink\) \{ continue \}/);
});

test('F3: relative -Prefix refuses non-FileSystem PSProvider locations and resolves from CurrentLocation.ProviderPath', () => {
  assert.match(src, /\[IO\.Path\]::IsPathRooted\(\$Prefix\)/);
  assert.match(src, /\$curLoc\.Provider\.Name -ne "FileSystem"/);
  assert.match(src, /Refusing relative -Prefix/);
  assert.match(src, /Join-Path \$curLoc\.ProviderPath \$Prefix/);
});

test('F4: download URL enforces HTTPS-only except exact loopback test servers and blocks embedded credentials', () => {
  assert.doesNotMatch(src, /\$baseUrl -notmatch "\^https\?:\/\/"/, 'must not allow arbitrary plain http://');
  assert.match(src, /\$isHttps = \$baseUrl -match "\^https:\/\/\[\^@\]\+\$"/);
  assert.match(src, /\$isLoopbackHttp = \$baseUrl -match "\^http:\/\/\(\?:127\\\.0\\\.0\\\.1\|localhost\|\\\[::1\\\]\)/);
  assert.match(src, /an https:\/\/ URL is required/);
});

test('n1: manifest validation rejects trimmed empty/./.. components and trailing space or dot', () => {
  assert.match(src, /\$t = \$_\.Trim\(\)/);
  assert.ok(src.includes("$_ -match \"[\\s.]$\""));
});

test('m4: user PATH preserves REG_EXPAND_SZ via DoNotExpandEnvironmentNames + ExpandString + WM_SETTINGCHANGE', () => {
  assert.match(src, /DoNotExpandEnvironmentNames/);
  assert.match(src, /RegistryValueKind\]::ExpandString/);
  assert.match(src, /SendMessageTimeoutW/);
  assert.match(src, /0x001A/);
  assert.doesNotMatch(src, /\[Environment\]::SetEnvironmentVariable\("Path"/, 'must not flatten REG_EXPAND_SZ to REG_SZ');
});

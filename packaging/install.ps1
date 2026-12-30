# TEHarness standalone installer for Windows (x64).
# Downloads the pinned standalone bundle (includes Node 24.22.1 + TEHarness.exe + TESolo + Agent Launcher),
# verifies SHA-256 against SHA256SUMS.txt, and installs into %LOCALAPPDATA%\Programs\TEHarness
# without Administrator privileges or pre-installed Node.js.
#
# TEHarness keeps your workspace in %LOCALAPPDATA%\teharness. This installer never moves or
# deletes that folder. It replaces an existing folder only when that folder holds a previous
# TEHarness program install, and refuses anything else. Earlier versions of this installer put
# the program inside the workspace folder; this one removes those program files (only the files
# their release-manifest.json lists, with matching SHA-256) and keeps everything else.
#
# Usage:
#   irm https://toolsenabled.ai/install.ps1 | iex
#   .\install.ps1 [-Version 0.4.3] [-Prefix "$env:LOCALAPPDATA\Programs\TEHarness"] [-NoModifyPath]
#
# Environment: TEHARNESS_VERSION, TEHARNESS_PREFIX, TEHARNESS_DOWNLOAD_BASE, and
#   TEHARNESS_NO_MODIFY_PATH=1 to leave your PATH unchanged (same as -NoModifyPath).

param(
  [string]$Version = $(if ($env:TEHARNESS_VERSION) { $env:TEHARNESS_VERSION } else { "0.4.3" }),
  [string]$Prefix = $(if ($env:TEHARNESS_PREFIX) { $env:TEHARNESS_PREFIX } else { "" }),
  [string]$DownloadBase = $(if ($env:TEHARNESS_DOWNLOAD_BASE) { $env:TEHARNESS_DOWNLOAD_BASE } else { "" }),
  [switch]$NoModifyPath,
  [switch]$SkipPythonBootstrap
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw "install.ps1 is for Windows. On macOS or Linux, run: curl -fsSL https://toolsenabled.ai/install.sh | sh"
}

if (-not [Environment]::Is64BitOperatingSystem) {
  throw "Unsupported Windows architecture (32-bit). Install via npm (Node 22.19+): npm install -g @toolsenabled/teharness"
}

$modifyPath = -not $NoModifyPath
if ($env:TEHARNESS_NO_MODIFY_PATH -and (@("1", "true", "yes") -contains $env:TEHARNESS_NO_MODIFY_PATH.Trim().ToLowerInvariant())) {
  $modifyPath = $false
}

function Test-TEHarnessIsLink($Item) {
  return ([int]($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Get-TEHarnessComparablePath([string]$Path) {
  $text = [Environment]::ExpandEnvironmentVariables($Path.Trim().Trim('"'))
  try { $text = [IO.Path]::GetFullPath($text) } catch { }
  return $text.TrimEnd("\").ToLowerInvariant()
}

# Returns PATH text with $NewDir in it and every $OldDirs entry removed. The first old entry is
# replaced in place, so the new folder keeps its position. With -Prepend (the current session),
# the new folder goes first; an unchanged PATH is returned as is.
function Get-TEHarnessPathUpdate {
  param([AllowNull()][string]$Current, [string]$NewDir, [string[]]$OldDirs = @(), [switch]$Prepend)
  $newKey = Get-TEHarnessComparablePath $NewDir
  $oldKeys = @($OldDirs | Where-Object { $_ } | ForEach-Object { Get-TEHarnessComparablePath $_ })
  $entries = @()
  if ($Current) { $entries = @($Current -split ";" | Where-Object { $_ -and $_.Trim() -ne "" }) }
  $result = New-Object System.Collections.Generic.List[string]
  $placed = $false
  $foundNew = $false
  $foundOld = $false
  foreach ($entry in $entries) {
    $key = Get-TEHarnessComparablePath $entry
    if ($key -eq $newKey) {
      $foundNew = $true
      if (-not $placed -and -not $Prepend) { $result.Add($entry); $placed = $true }
      continue
    }
    if ($oldKeys -contains $key) {
      $foundOld = $true
      if (-not $placed -and -not $Prepend) { $result.Add($NewDir); $placed = $true }
      continue
    }
    $result.Add($entry)
  }
  if ($Prepend) {
    if ($foundNew -and -not $foundOld) { return $Current }
    $result.Insert(0, $NewDir)
  } elseif (-not $placed) {
    $result.Add($NewDir)
  }
  return ($result -join ";")
}

# Reads a TEHarness release-manifest.json. Returns a case-insensitive table of relative file
# path -> SHA-256, or $null when the folder has no valid manifest naming TEHarness.exe.
function Get-TEHarnessManifestFiles([string]$Dir) {
  $manifestPath = Join-Path $Dir "release-manifest.json"
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { return $null }
  try {
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $manifest) { return $null }
    $props = $manifest.PSObject.Properties
    if (-not $props["product"] -or [string]$manifest.product -ne "TEHarness" -or -not $props["files"] -or -not $manifest.files) { return $null }
    $files = @{}
    foreach ($entry in $manifest.files.PSObject.Properties) {
      $rel = [string]$entry.Name
      $parts = @($rel -split "[\\/]")
      if (-not $rel -or $rel.Contains(":") -or [IO.Path]::IsPathRooted($rel) -or @($parts | Where-Object { $t = $_.Trim(); $t -eq "" -or $t -eq "." -or $t -eq ".." -or $_ -match "[\s.]$" }).Count -gt 0) { return $null }
      $files[$rel.Replace("/", "\")] = ([string]$entry.Value).ToLowerInvariant()
    }
  } catch {
    return $null
  }
  if (-not $files.ContainsKey("TEHarness.exe")) { return $null }
  return $files
}

# Lists every file under $Dir (relative paths) without following links. Throws on a link or junction.
function Get-TEHarnessFolderFiles([string]$Dir) {
  $root = New-Object IO.DirectoryInfo $Dir
  if (Test-TEHarnessIsLink $root) { throw "Refusing to install: $Dir is a link or junction. Choose a regular folder with -Prefix." }
  $rootLength = $root.FullName.TrimEnd("\").Length + 1
  $files = New-Object System.Collections.Generic.List[string]
  $pending = New-Object "System.Collections.Generic.Stack[System.IO.DirectoryInfo]"
  $pending.Push($root)
  while ($pending.Count -gt 0) {
    $current = $pending.Pop()
    foreach ($item in $current.EnumerateFileSystemInfos()) {
      if (Test-TEHarnessIsLink $item) { throw "Refusing to install: $($item.FullName) is a link or junction. Nothing was changed. Choose another folder with -Prefix." }
      if ($item -is [IO.DirectoryInfo]) { $pending.Push($item) } else { $files.Add($item.FullName.Substring($rootLength)) }
    }
  }
  return , $files
}

# Python writes __pycache__\<module>.<tag>.pyc next to a program .py file the first time it is
# imported (the bundled Knowledge connector runs python -I knowledge.py, which imports memory_layer).
# Such a cache belongs to the program and is rebuilt on demand; it does not make the folder foreign.
function Test-TEHarnessProgramCache([string]$Rel, $Listed) {
  if ($Rel -notmatch '^(?:(.+)\\)?__pycache__\\([^\\.]+)\.[^\\]+\.pyc$') { return $false }
  $source = if ($Matches[1]) { $Matches[1] + "\" + $Matches[2] + ".py" } else { $Matches[2] + ".py" }
  return $Listed.ContainsKey($source)
}

# What is at the install folder: "absent", "empty" (no files) or "program" (only the files of a
# previous TEHarness install, plus Python caches of its own .py files). Anything else is refused
# before anything changes.
function Get-TEHarnessTargetKind([string]$Dir) {
  if (-not (Test-Path -LiteralPath $Dir)) { return "absent" }
  if (-not (Test-Path -LiteralPath $Dir -PathType Container)) {
    throw "Refusing to install: $Dir exists and is not a folder. Nothing was changed. Choose another location with -Prefix."
  }
  $files = Get-TEHarnessFolderFiles $Dir
  if ($files.Count -eq 0) { return "empty" }
  $listed = Get-TEHarnessManifestFiles $Dir
  if ($null -eq $listed -or -not (Test-Path -LiteralPath (Join-Path $Dir "TEHarness.exe") -PathType Leaf)) {
    throw "Refusing to install into $($Dir): the folder is not empty and does not hold a previous TEHarness install (TEHarness.exe with a release-manifest.json naming it). Nothing was changed. Choose an empty or new folder with -Prefix."
  }
  $unlisted = @($files | Where-Object { $_ -ne "release-manifest.json" -and -not $listed.ContainsKey($_) -and -not (Test-TEHarnessProgramCache $_ $listed) })
  if ($unlisted.Count -gt 0) {
    throw "Refusing to replace $($Dir): it holds $($unlisted.Count) file(s) that are not part of the previous TEHarness install, for example $($unlisted[0]). Nothing was changed. Move those files elsewhere, or choose another folder with -Prefix."
  }
  return "program"
}

# Removes, from the workspace folder, the program files an earlier installer put there: only the
# files its manifest lists, only when their SHA-256 still matches, never through a link, then the
# folders those files used if they are now empty. Every other file stays.
function Remove-TEHarnessLegacyProgram([string]$WorkspaceDir) {
  $listed = Get-TEHarnessManifestFiles $WorkspaceDir
  if ($null -eq $listed) { return }
  if (Test-TEHarnessIsLink (Get-Item -LiteralPath $WorkspaceDir -Force)) {
    Write-Warning "$WorkspaceDir is a link or junction; the earlier program files in it were left in place."
    return
  }
  Write-Host "Removing the earlier installer's program files from $WorkspaceDir (your workspace files there are kept)..."
  $linkCache = @{}
  $removed = 0
  $changed = New-Object System.Collections.Generic.List[string]
  $inUse = New-Object System.Collections.Generic.List[string]
  foreach ($rel in @($listed.Keys)) {
    $path = Join-Path $WorkspaceDir $rel
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
    $throughLink = $false
    $dir = Split-Path -Parent $rel
    while ($dir) {
      if (-not $linkCache.ContainsKey($dir)) { $linkCache[$dir] = Test-TEHarnessIsLink (Get-Item -LiteralPath (Join-Path $WorkspaceDir $dir) -Force) }
      if ($linkCache[$dir]) { $throughLink = $true; break }
      $dir = Split-Path -Parent $dir
    }
    $item = Get-Item -LiteralPath $path -Force
    if ($throughLink -or (Test-TEHarnessIsLink $item)) { $changed.Add($rel); continue }
    try { $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $path -ErrorAction Stop).Hash.ToLowerInvariant() } catch { $inUse.Add($rel); continue }
    if ($hash -ne $listed[$rel]) { $changed.Add($rel); continue }
    try {
      Remove-Item -LiteralPath $path -Force
      $removed++
    } catch {
      $inUse.Add($rel)
    }
  }
  $dirs = @{}
  foreach ($rel in $listed.Keys) {
    $dir = Split-Path -Parent $rel
    while ($dir) { $dirs[$dir] = $true; $dir = Split-Path -Parent $dir }
  }
  foreach ($dir in @($dirs.Keys | Sort-Object { $_.Length } -Descending)) {
    $ancestorLink = $false
    $check = $dir
    while ($check) {
      if (-not $linkCache.ContainsKey($check)) {
        $checkPath = Join-Path $WorkspaceDir $check
        $linkCache[$check] = (Test-Path -LiteralPath $checkPath) -and (Test-TEHarnessIsLink (Get-Item -LiteralPath $checkPath -Force))
      }
      if ($linkCache[$check]) { $ancestorLink = $true; break }
      $check = Split-Path -Parent $check
    }
    if ($ancestorLink) { continue }
    $full = Join-Path $WorkspaceDir $dir
    if (-not (Test-Path -LiteralPath $full -PathType Container)) { continue }
    $info = Get-Item -LiteralPath $full -Force
    if ((Test-TEHarnessIsLink $info) -or ($info.EnumerateFileSystemInfos() | Select-Object -First 1)) { continue }
    Remove-Item -LiteralPath $full -Force
  }
  if ($inUse.Count -eq 0) {
    Remove-Item -LiteralPath (Join-Path $WorkspaceDir "release-manifest.json") -Force
  } else {
    Write-Warning "$($inUse.Count) earlier program file(s) in $WorkspaceDir are in use, for example $($inUse[0]). Close TEHarness and run the installer again to remove them."
  }
  if ($changed.Count -gt 0) {
    Write-Warning "Kept $($changed.Count) file(s) in $WorkspaceDir that differ from the earlier program, for example $($changed[0])."
  }
  Write-Host "Removed $removed earlier program file(s) from $WorkspaceDir."
}

# TEHarness finds its workspace from %LOCALAPPDATA% (server/lib/state-migration.mjs), so this
# installer resolves the folder the same way.
$localAppData = $env:LOCALAPPDATA
if (-not $localAppData -or -not [IO.Path]::IsPathRooted($localAppData)) {
  $localAppData = [Environment]::GetFolderPath("LocalApplicationData")
}
if (-not $localAppData) { throw "Could not resolve LOCALAPPDATA. Pass -Prefix <dir>." }
$stateDir = [IO.Path]::GetFullPath((Join-Path $localAppData "teharness")).TrimEnd("\")
$defaultPrefix = Join-Path $localAppData "Programs\TEHarness"
if (-not $Prefix) { $Prefix = $defaultPrefix }
if ([IO.Path]::IsPathRooted($Prefix)) {
  $Prefix = [IO.Path]::GetFullPath($Prefix).TrimEnd("\")
} else {
  $curLoc = $ExecutionContext.SessionState.Path.CurrentLocation
  if (-not $curLoc -or $curLoc.Provider.Name -ne "FileSystem") {
    throw "Refusing relative -Prefix '$Prefix' from non-filesystem location '$curLoc'. Pass an absolute path with -Prefix."
  }
  $Prefix = [IO.Path]::GetFullPath((Join-Path $curLoc.ProviderPath $Prefix)).TrimEnd("\")
}
if ($Prefix -eq ([IO.Path]::GetPathRoot($Prefix)).TrimEnd("\")) {
  throw "Refusing to install into a drive or share root: $Prefix. Choose a folder with -Prefix."
}
$prefixKey = $Prefix.ToLowerInvariant()
$stateKey = $stateDir.ToLowerInvariant()
if ($prefixKey -eq $stateKey -or $prefixKey.StartsWith($stateKey + "\") -or $stateKey.StartsWith($prefixKey + "\")) {
  throw "Refusing to install into $($Prefix): TEHarness keeps your workspace in $stateDir, so the program must live in a separate folder. Nothing was changed. The default is $defaultPrefix."
}
if (-not (Test-Path -LiteralPath $Prefix)) {
  $orphans = @(Get-ChildItem -LiteralPath (Split-Path -Parent $Prefix) -Directory -Force -Filter ((Split-Path -Leaf $Prefix) + ".prev.*") -ErrorAction SilentlyContinue)
  if ($orphans.Count -eq 1) {
    $orphanKind = $null
    try { $orphanKind = Get-TEHarnessTargetKind $orphans[0].FullName } catch { }
    if ($orphanKind -eq "program") {
      [IO.Directory]::Move($orphans[0].FullName, $Prefix)
      Write-Host "Restored the previous TEHarness install that an interrupted run left at $($orphans[0].FullName)."
    }
  } elseif ($orphans.Count -gt 1) {
    Write-Warning "Found $($orphans.Count) folders left by interrupted installs next to $Prefix, for example $($orphans[0].FullName). They were left in place."
  }
}
$targetKind = Get-TEHarnessTargetKind $Prefix

$baseUrl = if ($DownloadBase) { $DownloadBase.TrimEnd("/") } else { "https://toolsenabled.ai/download/teharness/$Version" }
$isHttps = $baseUrl -match "^https://[^@]+$"
$isLoopbackHttp = $baseUrl -match "^http://(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?(?:/.*)?$" -and (-not $baseUrl.Contains("@"))
if (-not ($isHttps -or $isLoopbackHttp)) {
  throw "Refusing to download from $($baseUrl): an https:// URL is required (plain http only for a loopback test server)."
}

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Modern .NET/PowerShell handles TLS negotiation natively.
}

$target = "windows-x64"
$stem = "TEHarness-$Version-$target"
$archive = "$stem.zip"

$tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ("teharness-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null

$prevProgress = $ProgressPreference
$ProgressPreference = "SilentlyContinue"

try {
  Write-Host "Downloading TEHarness $Version ($target)..."
  $sumsUrl = "$baseUrl/SHA256SUMS.txt"
  $sumsPath = Join-Path $tmpRoot "SHA256SUMS.txt"
  Invoke-WebRequest -UseBasicParsing -Uri $sumsUrl -OutFile $sumsPath

  $expected = $null
  foreach ($line in (Get-Content -LiteralPath $sumsPath -Encoding UTF8)) {
    if ($line -match "^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$") {
      if ($Matches[2] -eq $archive) {
        $expected = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $expected) {
    throw "Refusing to install: $archive not listed in SHA256SUMS.txt"
  }

  $zipPath = Join-Path $tmpRoot $archive
  Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/$archive" -OutFile $zipPath

  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    throw "Refusing to install: SHA-256 mismatch for $archive`n  expected: $expected`n  actual:   $actual"
  }
  Write-Host "Verified SHA-256: $actual"

  $stageDir = Join-Path $tmpRoot "stage"
  New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
  Expand-Archive -LiteralPath $zipPath -DestinationPath $stageDir -Force

  $extractedDir = Join-Path $stageDir $stem
  $exePath = Join-Path $extractedDir "TEHarness.exe"
  $nodePath = Join-Path $extractedDir "runtime\node.exe"
  if (-not (Test-Path -LiteralPath $exePath) -or -not (Test-Path -LiteralPath $nodePath)) {
    throw "Extracted archive is missing expected TEHarness.exe launcher or bundled Node runtime."
  }

  $parentDir = Split-Path -Parent $Prefix
  if ($parentDir -and -not (Test-Path -LiteralPath $parentDir)) {
    New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
  }

  # The new program is first moved next to the install folder (same volume, unique name), so each later
  # step is a single-folder rename with [IO.Directory]::Move, which happens whole or not at all. Move-Item
  # on a folder whose rename is blocked (a file held open) can move some entries and then stop.
  $newDir = "$Prefix.new." + [Guid]::NewGuid().ToString("N")
  $backupDir = $null
  $committed = $false
  try {
    Move-Item -LiteralPath $extractedDir -Destination $newDir
    # Check again just before changing anything: the folder may have changed during the download.
    $targetKind = Get-TEHarnessTargetKind $Prefix
    if ($targetKind -eq "empty") {
      # Holds no files and no links.
      Remove-Item -LiteralPath $Prefix -Recurse -Force
    } elseif ($targetKind -eq "program") {
      Write-Host "Replacing the previous TEHarness install at $Prefix..."
      $newBackup = "$Prefix.prev." + [Guid]::NewGuid().ToString("N")
      try {
        [IO.Directory]::Move($Prefix, $newBackup)
      } catch {
        throw "Could not replace existing install at $Prefix (close any running TEHarness processes and retry). Nothing was changed. $($_.Exception.Message)"
      }
      $backupDir = $newBackup
    }
    [IO.Directory]::Move($newDir, $Prefix)
    $installedExe = Join-Path $Prefix "TEHarness.exe"
    # Read all output before taking the first line: in Windows PowerShell, Select-Object -First
    # stops the native process early and $LASTEXITCODE becomes -1.
    $versionOutput = @(& $installedExe --version)
    $versionExit = $LASTEXITCODE
    if ($versionExit -ne 0) {
      throw "Installed binary failed --version check (exit $versionExit)."
    }
    $installedVer = "$($versionOutput | Select-Object -First 1)".Trim()
    $committed = $true
  } finally {
    # Runs on errors and on Ctrl+C. A killed run is handled by the restore at the start of the next run.
    if (-not $committed) {
      if ($backupDir -and (Test-Path -LiteralPath $backupDir)) {
        try {
          if (Test-Path -LiteralPath $Prefix) {
            $failedDir = "$Prefix.failed." + [Guid]::NewGuid().ToString("N")
            [IO.Directory]::Move($Prefix, $failedDir)
            # Holds only files from the verified archive.
            Remove-Item -LiteralPath $failedDir -Recurse -Force -ErrorAction SilentlyContinue
          }
          [IO.Directory]::Move($backupDir, $Prefix)
          Write-Warning "The previous TEHarness install at $Prefix was kept."
        } catch {
          Write-Warning "Could not put the previous TEHarness install back at $Prefix; it is in $backupDir. $($_.Exception.Message)"
        }
      }
      if (Test-Path -LiteralPath $newDir) {
        # Created by this run; holds only files from the verified archive.
        Remove-Item -LiteralPath $newDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }

  if ($backupDir -and (Test-Path -LiteralPath $backupDir)) {
    # Holds only the previous program's files (checked above).
    Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $backupDir) {
      Write-Warning "Could not remove all of the previous install at $backupDir (a file may be in use). It holds only program files; delete it after closing TEHarness."
    }
  }
  # F1: clean up any genuine program-only .prev.* or .new.* folders left behind by earlier interrupted/in-use runs.
  $prefixParent = Split-Path -Parent $Prefix
  $prefixLeaf = Split-Path -Leaf $Prefix
  if ($prefixParent -and (Test-Path -LiteralPath $prefixParent -PathType Container)) {
    foreach ($pattern in @("$prefixLeaf.prev.*", "$prefixLeaf.new.*")) {
      foreach ($sib in @(Get-ChildItem -LiteralPath $prefixParent -Directory -Force -Filter $pattern -ErrorAction SilentlyContinue)) {
        if ($backupDir -and $sib.FullName.Equals($backupDir, [StringComparison]::OrdinalIgnoreCase)) { continue }
        if (Test-TEHarnessIsLink $sib) { continue }
        $sibKind = $null
        try { $sibKind = Get-TEHarnessTargetKind $sib.FullName } catch { }
        if ($sibKind -eq "program") {
          Remove-Item -LiteralPath $sib.FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
      }
    }
  }
  Write-Host "Installed $installedVer to $installedExe"
  $bundledShims = @("tesolo.cmd", "toolsenabled.cmd", "instance-manager.cmd", "te-instance-manager.cmd") | Where-Object { Test-Path -LiteralPath (Join-Path $Prefix $_) -PathType Leaf }
  if ($bundledShims.Count -gt 0) {
    Write-Host "Included commands: toolsenabled, teharness, tesolo, instance-manager, te-instance-manager"
  }

  # Optional zero-prerequisite private Python 3.14.11 (stored in sibling TEHarness-Python folder so $Prefix remains 100% manifest-pure on upgrades).
  $skipPy = [bool]$SkipPythonBootstrap
  if ($env:TEHARNESS_SKIP_PYTHON_BOOTSTRAP -and (@("1", "true", "yes") -contains $env:TEHARNESS_SKIP_PYTHON_BOOTSTRAP.Trim().ToLowerInvariant())) {
    $skipPy = $true
  }
  if (-not $skipPy) {
    $pyVersion = "3.14.11"
    $pyExpected = "516a66eb4ac3e0ae7d3ec16ae637f7857b4e7e50bfd7655a66a3c483cfbc8c47"
    $pyBase = if ($env:TEHARNESS_PYTHON_URL) { $env:TEHARNESS_PYTHON_URL.TrimEnd("/") } else { "https://www.python.org/ftp/python" }
    $hasPy = $false
    $pyCandidates = @()
    if ($env:TEHARNESS_PYTHON) { $pyCandidates += $env:TEHARNESS_PYTHON }
    $pySibling = Join-Path (Split-Path -Parent $Prefix) "TEHarness-Python\python-$pyVersion-embed-amd64\python.exe"
    $pyCandidates += $pySibling
    $pyCandidates += @(Get-Command python.exe, python3.exe -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
    foreach ($cand in ($pyCandidates | Where-Object { $_ } | Select-Object -Unique)) {
      if ($cand -like "*\Microsoft\WindowsApps\*") { continue }
      if (-not (Test-Path -LiteralPath $cand -PathType Leaf)) { continue }
      try {
        & $cand -ISB -c "import sys, json, ssl, urllib.request; sys.exit(0 if (sys.version_info >= (3, 10) and sys.maxsize >= 2**32) else 1)" 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { $hasPy = $true; break }
      } catch { }
    }
    if (-not $hasPy -and ($pyBase -match "^https://[^@]+$" -or $pyBase -match "^http://(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?(?:/.*)?$")) {
      try {
        Write-Host "No 64-bit Python 3.10+ found; downloading private Python $pyVersion for TESolo & Agent Launcher..."
        $pyZip = Join-Path $tmpRoot "python-$pyVersion-embed-amd64.zip"
        Invoke-WebRequest -UseBasicParsing -Uri "$pyBase/$pyVersion/python-$pyVersion-embed-amd64.zip" -OutFile $pyZip
        $pyHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $pyZip).Hash.ToLowerInvariant()
        if ($pyHash -ne $pyExpected) {
          throw "SHA-256 mismatch for private Python runtime (expected $pyExpected, got $pyHash)"
        }
        $pyDestDir = Split-Path -Parent $pySibling
        $pyStage = Join-Path $tmpRoot "py-stage"
        Expand-Archive -LiteralPath $pyZip -DestinationPath $pyStage -Force
        $pyParent = Split-Path -Parent $pyDestDir
        if (-not (Test-Path -LiteralPath $pyParent)) { New-Item -ItemType Directory -Path $pyParent -Force | Out-Null }
        if (Test-Path -LiteralPath $pyDestDir) { Remove-Item -LiteralPath $pyDestDir -Recurse -Force }
        Move-Item -LiteralPath $pyStage -Destination $pyDestDir
        Write-Host "Verified private Python $pyVersion (SHA-256: $pyHash)"
      } catch {
        Write-Warning "Could not provision private Python runtime: $($_.Exception.Message) Install 64-bit Python 3.10+ from python.org to use TESolo and Agent Launcher."
      }
    }
  }

  try {
    Remove-TEHarnessLegacyProgram $stateDir
  } catch {
    Write-Warning "Could not finish removing the earlier program files from $($stateDir): $($_.Exception.Message) Your workspace files were not touched. Run the installer again later."
  }

  function Get-TEHarnessRawUserPath {
    $raw = $null
    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    try {
      $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false)
      if ($envKey) {
        try {
          $raw = $envKey.GetValue("Path", $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
          if ($null -ne $raw) {
            try { $kind = $envKey.GetValueKind("Path") } catch { }
          }
        } finally { $envKey.Dispose() }
      }
    } catch {
      $raw = [Environment]::GetEnvironmentVariable("Path", "User")
    }
    return [PSCustomObject]@{ Value = [string]$raw; Kind = $kind }
  }

  function Set-TEHarnessRawUserPath([string]$Value, [Microsoft.Win32.RegistryValueKind]$Kind) {
    $writeKind = if ($Kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString -or $Value.Contains("%")) {
      [Microsoft.Win32.RegistryValueKind]::ExpandString
    } else {
      $Kind
    }
    $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    if (-not $envKey) { $envKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment") }
    try {
      $envKey.SetValue("Path", $Value, $writeKind)
    } finally {
      $envKey.Dispose()
    }
    # Broadcast WM_SETTINGCHANGE so Explorer and newly launched shells pick up the updated user PATH.
    try {
      if (-not ("TEHarnessNativeNotify" -as [type])) {
        Add-Type -Namespace "" -Name "TEHarnessNativeNotify" -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeoutW(
  System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam,
  uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);
"@ -ErrorAction SilentlyContinue | Out-Null
      }
      if ("TEHarnessNativeNotify" -as [type]) {
        $broadcastResult = [UIntPtr]::Zero
        [void][TEHarnessNativeNotify]::SendMessageTimeoutW([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 0x0002, 5000, [ref]$broadcastResult)
      }
    } catch { }
  }

  if ($modifyPath) {
    $userPathInfo = Get-TEHarnessRawUserPath
    $userPath = $userPathInfo.Value
    $newUserPath = Get-TEHarnessPathUpdate -Current $userPath -NewDir $Prefix -OldDirs @($stateDir)
    if ($newUserPath -ne $userPath) {
      Set-TEHarnessRawUserPath -Value $newUserPath -Kind $userPathInfo.Kind
      Write-Host "Updated your user PATH to include $Prefix."
    }
    $env:Path = Get-TEHarnessPathUpdate -Current $env:Path -NewDir $Prefix -OldDirs @($stateDir) -Prepend
  } else {
    $userPath = (Get-TEHarnessRawUserPath).Value
    if ($userPath -and (Get-TEHarnessPathUpdate -Current $userPath -NewDir $Prefix -OldDirs @($stateDir)) -ne (Get-TEHarnessPathUpdate -Current $userPath -NewDir $Prefix)) {
      Write-Warning "Your user PATH still lists $stateDir, which no longer holds TEHarness. Replace that entry with $Prefix."
    }
    Write-Host "Left your PATH unchanged (-NoModifyPath or TEHARNESS_NO_MODIFY_PATH)."
    Write-Host "Run: & `"$installedExe`""
  }
  # The icon people click: desktop and Start menu. TEHARNESS_NO_ICON=1 leaves it out. A problem here never stops the install.
  $iconTarget = Join-Path $Prefix "toolsenabled.cmd"
  if ($env:OS -eq "Windows_NT" -and -not (@("1", "true", "yes") -contains "$env:TEHARNESS_NO_ICON".Trim().ToLowerInvariant()) -and (Test-Path -LiteralPath $iconTarget -PathType Leaf)) {
    try {
      $iconShell = New-Object -ComObject WScript.Shell
      foreach ($place in @("Desktop", "Programs")) {
        $placeDir = [Environment]::GetFolderPath($place)
        if (-not $placeDir -or -not (Test-Path -LiteralPath $placeDir -PathType Container)) { continue }
        $link = $iconShell.CreateShortcut((Join-Path $placeDir "ToolsEnabled Agent Launcher.lnk"))
        $link.TargetPath = $iconTarget
        $link.WorkingDirectory = [Environment]::GetFolderPath("UserProfile")
        $link.IconLocation = (Join-Path $Prefix "app\web\assets\agent-launcher.ico") + ",0"
        $link.Description = "Run AI agents on your own GPU, or on one you rent"
        $link.Save()
      }
      Write-Host "Added the icon: ToolsEnabled Agent Launcher"
    } catch {
      Write-Warning "Could not add the desktop icon: $($_.Exception.Message)"
    }
  }
  Write-Host "Quickstart:"
  Write-Host "  toolsenabled (Agent Launcher: start here)"
  Write-Host "  teharness (teams, TUI & window)        |  tesolo (single-folder agent)"
  Write-Host "  teharness connect (link a machine)"
} finally {
  $ProgressPreference = $prevProgress
  if (Test-Path -LiteralPath $tmpRoot) {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}

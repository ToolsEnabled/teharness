# TEHarness standalone installer for Windows (x64).
# Downloads the pinned standalone bundle (includes Node 24.22.1 + TEHarness.exe),
# verifies SHA-256 against SHA256SUMS.txt, and installs into %LOCALAPPDATA%\TEHarness
# without Administrator privileges or pre-installed Node.js.
#
# Usage:
#   irm https://toolsenabled.ai/install.ps1 | iex
#   .\install.ps1 [-Version 0.1.0] [-Prefix "$env:LOCALAPPDATA\TEHarness"]

param(
  [string]$Version = $(if ($env:TEHARNESS_VERSION) { $env:TEHARNESS_VERSION } else { "0.1.0" }),
  [string]$Prefix = $(if ($env:TEHARNESS_PREFIX) { $env:TEHARNESS_PREFIX } else { "" }),
  [string]$DownloadBase = $(if ($env:TEHARNESS_DOWNLOAD_BASE) { $env:TEHARNESS_DOWNLOAD_BASE } else { "" })
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw "install.ps1 is for Windows. On macOS or Linux, run: curl -fsSL https://toolsenabled.ai/install.sh | sh"
}

if (-not [Environment]::Is64BitOperatingSystem) {
  throw "Unsupported Windows architecture (32-bit). Install via npm (Node 22.19+): npm install -g @toolsenabled/teharness"
}

if (-not $Prefix) {
  $localAppData = [Environment]::GetFolderPath("LocalApplicationData")
  if (-not $localAppData) { $localAppData = $env:LOCALAPPDATA }
  if (-not $localAppData) { throw "Could not resolve LOCALAPPDATA. Pass -Prefix <dir>." }
  $Prefix = Join-Path $localAppData "TEHarness"
}

$baseUrl = if ($DownloadBase) { $DownloadBase.TrimEnd("/") } else { "https://toolsenabled.ai/download/teharness/$Version" }
if ($baseUrl -notmatch "^https?://") {
  throw "Refusing to download from non-HTTP(S) URL: $baseUrl"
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

  $backupDir = "$Prefix.prev.$PID"
  if (Test-Path -LiteralPath $backupDir) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force
  }

  $movedBackup = $false
  if (Test-Path -LiteralPath $Prefix) {
    try {
      Move-Item -LiteralPath $Prefix -Destination $backupDir
      $movedBackup = $true
    } catch {
      throw "Could not replace existing install at $Prefix (close any running TEHarness processes and retry): $($_.Exception.Message)"
    }
  }

  try {
    Move-Item -LiteralPath $extractedDir -Destination $Prefix
  } catch {
    if ($movedBackup -and (Test-Path -LiteralPath $backupDir) -and -not (Test-Path -LiteralPath $Prefix)) {
      Move-Item -LiteralPath $backupDir -Destination $Prefix
    }
    throw
  }

  if ($movedBackup -and (Test-Path -LiteralPath $backupDir)) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
  }

  $normPrefix = $Prefix.TrimEnd("\")
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $entries = @()
  if ($userPath) {
    $entries = $userPath -split ";" | Where-Object { $_ -and $_.Trim() -ne "" }
  }
  $alreadyInUserPath = $false
  foreach ($entry in $entries) {
    if ($entry.Trim().TrimEnd("\").Equals($normPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      $alreadyInUserPath = $true
      break
    }
  }
  if (-not $alreadyInUserPath) {
    $newUserPath = if ($entries.Count -gt 0) { ($entries + $normPrefix) -join ";" } else { $normPrefix }
    [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
    Write-Host "Added $normPrefix to your user PATH."
  }

  $sessionEntries = @()
  if ($env:Path) { $sessionEntries = ($env:Path -split ";") | Where-Object { $_ -and $_.Trim() -ne "" } }
  $alreadyInSession = $false
  foreach ($entry in $sessionEntries) {
    if ($entry.Trim().TrimEnd("\").Equals($normPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      $alreadyInSession = $true
      break
    }
  }
  if (-not $alreadyInSession) {
    $env:Path = if ($env:Path) { "$normPrefix;$env:Path" } else { $normPrefix }
  }

  $installedExe = Join-Path $Prefix "TEHarness.exe"
  $installedVer = ([string](& $installedExe --version | Select-Object -First 1)).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "Installed binary failed --version check (exit $LASTEXITCODE)."
  }
  Write-Host "Installed $installedVer to $installedExe"
  Write-Host "Run: teharness"
} finally {
  $ProgressPreference = $prevProgress
  if (Test-Path -LiteralPath $tmpRoot) {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}

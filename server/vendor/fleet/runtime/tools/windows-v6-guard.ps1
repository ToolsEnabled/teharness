param([switch]$Child,[string]$Spec)
$ErrorActionPreference = 'Stop'
try {
  Add-Type -Path @((Join-Path $PSScriptRoot 'windows-v6-custody.cs'), (Join-Path $PSScriptRoot 'windows-v6-guard.cs'), (Join-Path $PSScriptRoot 'windows-v6-psec.cs')) -ReferencedAssemblies System.Web.Extensions
  [FleetV6Guard]::BrokerScript = $PSCommandPath
  if ($Child) { [FleetV6Guard]::ChildDispatch($Spec); exit 24 }
  $result = [FleetV6Guard]::Dispatch([Console]::In.ReadToEnd())
  [Console]::Out.WriteLine($result)
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.ToString())
  exit 24
}

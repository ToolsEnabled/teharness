param()
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
    $inputText = [Console]::In.ReadToEnd()
    if ($inputText.Length -gt 24576) { throw 'FLEET_V6_NTFS_REQUEST' }
    $request = $inputText | ConvertFrom-Json
    if ($request.operation -cnotin @('read','fresh','write','directory','reserve','census','flush') -or $request.path -isnot [string] -or @($request.PSObject.Properties.Name | Where-Object { $_ -cnotin @('operation','path','root','limit','data') }).Count) { throw 'FLEET_V6_NTFS_REQUEST' }
    Add-Type -Path (Join-Path $PSScriptRoot 'windows-v6-custody.cs')
    switch -CaseSensitive ($request.operation) {
        'census' {
            $entries = [FleetV6Ntfs]::Census($request.path)
            [Console]::WriteLine((@{ok=$true;entries=@($entries);sid=[FleetV6Ntfs]::CurrentSid;fileSystem='NTFS';handleSecurity=$true} | ConvertTo-Json -Compress -Depth 5))
        }
        'flush' { [FleetV6Ntfs]::FlushTree($request.path); [Console]::WriteLine('{"ok":true}') }
        'reserve' { [FleetV6Ntfs]::ReserveDirectory($request.path); [Console]::WriteLine('{"ok":true}') }
        'read' {
            if ($request.root -isnot [string] -or $request.limit -lt 1 -or $request.limit -gt 8192) { throw 'FLEET_V6_NTFS_REQUEST' }
            $bytes = [FleetV6Ntfs]::Read($request.path,$request.root,[int]$request.limit)
            [Console]::WriteLine((@{ok=$true;data=[Convert]::ToBase64String($bytes);sid=[FleetV6Ntfs]::CurrentSid;fileSystem='NTFS';handleSecurity=$true} | ConvertTo-Json -Compress))
        }
        'fresh' { [FleetV6Ntfs]::Fresh($request.path,$true); [Console]::WriteLine('{"ok":true}') }
        'directory' { [FleetV6Ntfs]::EnsureDirectory($request.path); [Console]::WriteLine('{"ok":true}') }
        'write' {
            if ($request.data -isnot [string]) { throw 'FLEET_V6_NTFS_REQUEST' }
            [FleetV6Ntfs]::WriteNew($request.path,[Convert]::FromBase64String($request.data))
            [Console]::WriteLine('{"ok":true}')
        }
    }
} catch {
    # Never echo input, private bytes, paths, or exception provider diagnostics.
    $code='FLEET_V6_NTFS_UNKNOWN'
    $message=$_.Exception.ToString()
    if ($message -match 'FLEET_V6_NTFS_[A-Z_]+') { $code=$Matches[0] }
    [Console]::WriteLine((@{ok=$false;code=$code} | ConvertTo-Json -Compress))
    exit 23
}

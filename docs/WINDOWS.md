# TEHarness for Windows x64

## Recommended: Authenticode-Verified Standalone Installer

In PowerShell, verify the ToolsEnabled, Inc. Authenticode signature on `install.ps1` and install TEHarness `0.4.0` (bundles Node.js `24.22.1` and registers `teharness`, `tesolo`, `instance-manager`, and `te-instance-manager`):

```powershell
$p = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + ".ps1")
Invoke-WebRequest -UseBasicParsing https://toolsenabled.ai/install.ps1 -OutFile $p
if ((Get-AuthenticodeSignature $p).Status -ne "Valid") { throw "Invalid installer signature" }
& $p -Version 0.4.0
teharness
```

Bundled `tesolo` and `instance-manager` use Python 3.10+ (`bin/lib/resolve-python.mjs` probes `py -3`, `python`, and standard install paths while automatically skipping Microsoft Store app-execution-alias stubs).

## Install with npm

Install Node.js 24 LTS for Windows x64 with npm (plus Python 3.10+ if you use bundled `tesolo` or `instance-manager`). In PowerShell, install TEHarness `0.4.0` directly from GitHub Releases:

```powershell
node --version
npm.cmd install --global https://github.com/ToolsEnabled/teharness/releases/download/v0.4.0/toolsenabled-teharness-0.4.0.tgz
teharness.cmd --version
tesolo.cmd --help
instance-manager.cmd --help
teharness.cmd serve --live --host 127.0.0.1
```

Open the localhost URL printed by the server. Keep that terminal open while using TEHarness. The npm package runs JavaScript using your installed Node.js. The commands use npm's Windows command shims and work with the normal PowerShell execution policy. To update, finish active work, stop the server with Ctrl+C, and install the new version using the same npm prefix.

## Optional portable build

Extract the entire ZIP, then open **TEHarness.exe** (Authenticode-signed by ToolsEnabled, Inc.). It starts TEHarness on loopback and opens the modern 1:1 app window (`teharness app`). Keep the console open while using the server. Press Ctrl+C there to finish and save. Opening the launcher again uses the running GUI.

From PowerShell in the extracted folder:

```powershell
.\TEHarness.exe serve
.\TEHarness.exe tui
.\TEHarness.exe app
.\TEHarness.exe doctor --json
.\TEHarness.exe --version
```

The package includes its native Windows Node runtime. Git and provider CLIs are optional user installations. Doctor checks which programs it can actually launch. Native executables, npm Node launchers and direct executable forwarding shims work with argument arrays. A custom CLI in Program Files can be selected by absolute executable path. Enter its arguments separately. Use a native executable for a batch wrapper with custom setup logic.

New Windows installations store state in `%LOCALAPPDATA%\teharness`, independently of the ZIP. An existing package-local state folder takes precedence for compatibility. To continue with a particular existing state folder, set `TEHARNESS_STATE_DIR` to its full path before starting. Use a directory private to your Windows account. NTFS permissions come from the directory ACL. Extract updates next to the old version, stop the running server with Ctrl+C, and start the new launcher with the same state directory. The local REST and SSE API uses the same endpoints as other platforms.

## Build and verify

From the source tree, use Node 20 or newer with npm, Python 3.10 or newer, and Go 1.20 or newer. The build downloads the pinned official Windows Node distribution and verifies its SHA-256. Supply `--node-zip <file>` for an offline build. Output belongs outside the source tree.

```powershell
npm.cmd run check
npm.cmd test
npm.cmd run package:windows -- --out ..\release
```

Git for Windows supplies the POSIX dash interpreter for the remote-shell unit test. To provide another POSIX interpreter, set `TEHARNESS_TEST_SH` to its executable. The ZIP contains a per-file checksum manifest, the application license, and the licenses for the bundled runtimes.

On a Windows x64 qualification machine, install `pywinpty==3.1.2` in a Python test environment and run `python tests/windows_package.py <zip>`. This extracts the archive twice, verifies the manifest, runs Doctor, checks the GUI and API, exercises the native terminal and confirms saved work survives a replacement installation. To run the browser suite as well, set `TEHARNESS_PLAYWRIGHT` to the installed playwright-core module, `TEHARNESS_BROWSER` to a Chromium-family executable, and `TEHARNESS_SHOTS_DIR` to an output folder. Add `--gui-suite` to the package check. Each run uses isolated application state.

$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
npm run desktop:build -- --target x86_64-pc-windows-msvc --bundles nsis -- --locked
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$release = 'src-tauri/target/x86_64-pc-windows-msvc/release'
$installers = @(Get-ChildItem "$release/bundle/nsis/*-setup.exe")
if ($installers.Count -ne 1) { throw 'Expected one NSIS installer. Clean the previous bundle directory and retry.' }
New-Item -ItemType Directory -Force packages | Out-Null
Copy-Item $installers[0].FullName 'packages/1516MusicCreater-Windows-x64-Setup.exe'
Copy-Item "$release/music1516-desktop.exe" 'packages/1516MusicCreater-Windows-x64.exe'
Get-FileHash packages/1516MusicCreater-Windows-x64*.exe -Algorithm SHA256 | Format-List

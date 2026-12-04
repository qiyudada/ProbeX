# Build (and optionally sign) the portable probeX.exe for Windows x64.
#   powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1 [-Installer]
# Signing: set $env:PROBEX_SIGN_THUMBPRINT to a code-signing certificate
# thumbprint in the CurrentUser\My store. Optional: $env:PROBEX_TIMESTAMP_URL.
param([switch]$Installer)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root 'app\desktop-tauri'
$dist = Join-Path $root 'dist\windows'

Push-Location $app
try {
  if (-not (Test-Path 'node_modules')) { npm ci --no-audit --no-fund }
  # Static CRT: the exe must not depend on the VC++ redistributable.
  $env:RUSTFLAGS = '-C target-feature=+crt-static'
  if ($Installer) { npx tauri build --bundles nsis } else { npx tauri build --no-bundle }
} finally {
  Pop-Location
}

$exe = Join-Path $root 'target\release\probeX.exe'
if (-not (Test-Path $exe)) { throw "build did not produce $exe" }
New-Item -ItemType Directory -Force -Path $dist | Out-Null
Copy-Item $exe (Join-Path $dist 'probeX.exe') -Force
$artifacts = @(Join-Path $dist 'probeX.exe')
if ($Installer) {
  Get-ChildItem (Join-Path $root 'target\release\bundle\nsis\*.exe') | ForEach-Object {
    Copy-Item $_.FullName $dist -Force
    $artifacts += (Join-Path $dist $_.Name)
  }
}

if ($env:PROBEX_SIGN_THUMBPRINT) {
  $timestamp = if ($env:PROBEX_TIMESTAMP_URL) { $env:PROBEX_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }
  foreach ($file in $artifacts) {
    signtool sign /sha1 $env:PROBEX_SIGN_THUMBPRINT /fd SHA256 /tr $timestamp /td SHA256 $file
    signtool verify /pa /v $file
  }
} else {
  Write-Warning 'PROBEX_SIGN_THUMBPRINT not set: artifacts are unsigned (managed machines may block them).'
}

$sums = foreach ($file in $artifacts) {
  $hash = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
  "$hash  $(Split-Path -Leaf $file)"
}
$sums | Set-Content -Encoding ascii (Join-Path $dist 'SHA256SUMS')
Write-Host "Release artifacts in $dist"
$sums

param(
  [string]$Python = "python",
  [switch]$SkipInstall,
  [switch]$NoSsh,
  [switch]$Clean
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$appRoot = Resolve-Path (Join-Path $scriptDir "..")

Push-Location $appRoot
try {
  if ($Clean) {
    Remove-Item -LiteralPath "build\bin\win32-x64" -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "release" -Recurse -Force -ErrorAction SilentlyContinue
  }

  $cliArgs = @("--python", $Python)
  if ($SkipInstall) {
    $cliArgs += "--skip-install"
  }
  if ($NoSsh) {
    $cliArgs += "--no-ssh"
  }
  if ($Clean) {
    $cliArgs += "--clean"
  }

  node .\scripts\build-cli.mjs @cliArgs
  npm install
  npm run dist:win
} finally {
  Pop-Location
}

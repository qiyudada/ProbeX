param(
  [string]$Python = "python",
  [string]$Target = "",
  [switch]$SkipInstall,
  [switch]$NoSsh,
  [switch]$Clean
)

$ErrorActionPreference = "Stop"

function Get-CurrentTarget {
  $os = [System.Runtime.InteropServices.RuntimeInformation]::OSDescription
  if ($IsWindows -or $os -match "Windows") {
    $platform = "win32"
  } elseif ($IsMacOS -or $os -match "Darwin") {
    $platform = "darwin"
  } else {
    $platform = "linux"
  }

  $archValue = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
  switch ($archValue) {
    "x64" { $arch = "x64" }
    "arm64" { $arch = "arm64" }
    "x86" { $arch = "ia32" }
    default { throw "Unsupported architecture: $archValue" }
  }

  return "$platform-$arch"
}

function Resolve-PythonExecutable {
  param([string]$Value)

  if ($Value -eq "C:\Path\To\python.exe") {
    throw "The value 'C:\Path\To\python.exe' is only an example placeholder. Omit -Python to use the active virtual environment, or pass a real python.exe path."
  }

  if ($Value -eq "python" -and $env:VIRTUAL_ENV) {
    $venvCandidates = @(
      (Join-Path $env:VIRTUAL_ENV "Scripts\python.exe"),
      (Join-Path $env:VIRTUAL_ENV "bin\python")
    )
    foreach ($candidate in $venvCandidates) {
      if (Test-Path -LiteralPath $candidate) {
        return (Resolve-Path -LiteralPath $candidate).Path
      }
    }
  }

  if (Test-Path -LiteralPath $Value) {
    return (Resolve-Path -LiteralPath $Value).Path
  }

  $command = Get-Command $Value -ErrorAction SilentlyContinue
  if ($command) {
    return $command.Source
  }

  throw "Cannot find Python executable '$Value'. Activate your .venv and omit -Python, pass -Python python, or pass the real path to python.exe."
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$extensionRoot = Resolve-Path (Join-Path $scriptDir "..")
$repoRoot = Resolve-Path (Join-Path $extensionRoot "..")
$currentTarget = Get-CurrentTarget
$targetName = if ($Target) { $Target } else { $currentTarget }
$Python = Resolve-PythonExecutable $Python
Write-Host "Using Python: $Python"

if ($targetName -ne $currentTarget) {
  throw "PyInstaller cannot cross-compile. Current host is '$currentTarget', requested '$targetName'. Build each target on its matching OS/architecture."
}

$binDir = Join-Path $extensionRoot "bin\$targetName"
$buildRoot = Join-Path $repoRoot "build\pyinstaller"
$workDir = Join-Path $buildRoot "work\$targetName"
$specDir = Join-Path $buildRoot "spec\$targetName"
$launcherDir = Join-Path $buildRoot "launcher"
$launcher = Join-Path $launcherDir "probex_launcher.py"

if ($Clean) {
  Remove-Item -LiteralPath $binDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $specDir -Recurse -Force -ErrorAction SilentlyContinue
}

New-Item -ItemType Directory -Force -Path $binDir, $workDir, $specDir, $launcherDir | Out-Null

Push-Location $repoRoot
try {
  if (-not $SkipInstall) {
    $installTarget = if ($NoSsh) { ".[dev]" } else { ".[dev,ssh]" }
    & $Python -m pip install --upgrade pip
    & $Python -m pip install $installTarget
  }

  @'
from src.cli import app

if __name__ == "__main__":
    app()
'@ | Set-Content -Path $launcher -Encoding UTF8

  # Ship the read-only data directories — the knowledge corpus and the external-tool
  # manifests — inside the bundle, at the same path they have in the source tree, because
  # both searches resolve them relative to the package. PathSeparator keeps a Windows
  # drive letter unambiguous.
  $dataArgs = @("knowledge", "tools") | ForEach-Object {
    "--add-data", (@(
      (Join-Path $repoRoot "src\data\$_"),
      "src\data\$_"
    ) -join [IO.Path]::PathSeparator)
  }

  $pyInstallerArgs = @(
    "-m", "PyInstaller",
    "--noconfirm",
    "--clean",
    "--onefile",
    "--console",
    "--name", "probex",
    "--paths", $repoRoot,
    "--distpath", $binDir,
    "--workpath", $workDir,
    "--specpath", $specDir,
    "--hidden-import", "serial.tools.list_ports",
    "--hidden-import", "src.protocols"
  ) + $dataArgs + @(
    $launcher
  )

  if (-not $NoSsh) {
    $pyInstallerArgs = $pyInstallerArgs[0..($pyInstallerArgs.Length - 2)] + @(
      "--hidden-import", "paramiko",
      $launcher
    )
  }

  & $Python @pyInstallerArgs
} finally {
  Pop-Location
}

$exeName = if ($targetName.StartsWith("win32")) { "probex.exe" } else { "probex" }
$exePath = Join-Path $binDir $exeName
if (-not (Test-Path $exePath)) {
  throw "Expected CLI binary was not created: $exePath"
}

if (-not $targetName.StartsWith("win32")) {
  chmod +x $exePath
}

& $exePath --version
Write-Host "Built bundled CLI: $exePath"

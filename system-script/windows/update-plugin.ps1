<#
.SYNOPSIS
  Build, package, install, and verify the local probeX VS Code extension.

.DESCRIPTION
  Run this script after changing extension code. It syncs package-lock.json, removes stale VSIX packages
  unless -KeepOldPackages is passed, bumps the extension patch version by default, compiles the extension,
  packages the current version, uninstalls the previous local extension, installs the new VSIX into VS Code,
  and verifies the installed manifest/output.

.EXAMPLE
  .\update-plugin.ps1

.EXAMPLE
  .\update-plugin.ps1 -NoBumpPatch

.EXAMPLE
  .\update-plugin.ps1 -NoBumpPatch -InstallDeps -SkipCheck

.NOTES
  This script has been migrated to a cross-platform Node.js version:
  `app/vscode-extension/scripts/update-plugin.mjs`.
  This PowerShell version is kept for historical compatibility only and will no longer receive updates.
  Use `npm run update:local` from app/vscode-extension instead.
#>

param(
  [switch]$SkipCheck,
  [switch]$InstallDeps,
  [switch]$BumpPatch,
  [switch]$NoBumpPatch,
  [switch]$KeepOldPackages,
  [string]$CodeCli = $env:VSCODE_CLI
)

$ErrorActionPreference = 'Stop'

function Invoke-Step {
  param(
    [string]$Name,
    [scriptblock]$Action
  )

  Write-Host ""
  Write-Host "==> $Name" -ForegroundColor Cyan
  & $Action
}

function Invoke-CheckedCommand {
  param(
    [string]$Command,
    [string[]]$Arguments
  )

  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed: $Command $($Arguments -join ' ')"
  }
}

function Get-Manifest {
  param([string]$Path)

  return Get-Content $Path -Raw | ConvertFrom-Json
}

function Get-UserExtensionsRoot {
  param(
    [string]$CodeCli,
    [string]$ExtensionId
  )

  $located = (& $CodeCli --locate-extension $ExtensionId 2>$null | Select-Object -First 1)
  if ($LASTEXITCODE -eq 0 -and $located) {
    return Split-Path -Parent $located.Trim()
  }
  return Join-Path $env:USERPROFILE '.vscode\extensions'
}

function Remove-InstalledExtensionDirectories {
  param(
    [string]$ExtensionsRoot,
    [string]$ExtensionId,
    [string]$KeepVersion = ''
  )

  if (-not (Test-Path $ExtensionsRoot)) {
    return
  }

  $prefix = "$ExtensionId-"
  Get-ChildItem -LiteralPath $ExtensionsRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) } |
    Where-Object { -not $KeepVersion -or $_.Name -ne "$ExtensionId-$KeepVersion" } |
    ForEach-Object {
      Remove-Item -LiteralPath $_.FullName -Recurse -Force
      Write-Host "Removed installed extension directory $($_.Name)" -ForegroundColor DarkGray
    }
}

$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$extensionDir = Join-Path $repoRoot 'app\vscode-extension'
$manifestPath = Join-Path $extensionDir 'package.json'
$nodeModulesPath = Join-Path $extensionDir 'node_modules'

if (-not (Test-Path $manifestPath)) {
  throw "Cannot find VS Code extension manifest: $manifestPath"
}

if (-not $CodeCli) {
  $CodeCli = 'code'
}

$env:VSCODE_CLI = $CodeCli

Push-Location $extensionDir
try {
  Invoke-Step 'Checking toolchain' {
    Invoke-CheckedCommand 'node' @('--version')
    Invoke-CheckedCommand 'npm' @('--version')
    Invoke-CheckedCommand $CodeCli @('--version')
  }

  if ($InstallDeps -or -not (Test-Path $nodeModulesPath)) {
    Invoke-Step 'Installing npm dependencies' {
      Invoke-CheckedCommand 'npm' @('install')
    }
  }

  if ($BumpPatch -and $NoBumpPatch) {
    throw "Use either -BumpPatch or -NoBumpPatch, not both."
  }

  if (-not $NoBumpPatch) {
    Invoke-Step 'Bumping extension patch version' {
      Invoke-CheckedCommand 'npm' @('version', 'patch', '--no-git-tag-version')
    }
  }

  Invoke-Step 'Syncing npm lockfile' {
    Invoke-CheckedCommand 'npm' @('install', '--package-lock-only')
  }

  Invoke-Step 'Checking feature sources' {
    $smsCodecPath = Join-Path $repoRoot 'src\sms_pdu_codec.py'
    $cliSourcePath = Join-Path $repoRoot 'src\cli.py'
    $extensionSourcePath = Join-Path $extensionDir 'src\extension.ts'
    if (-not (Test-Path $smsCodecPath)) {
      throw "SMS PDU source is missing: $smsCodecPath"
    }
    if (-not (Select-String -Path $cliSourcePath -Pattern '--device-tree' -Quiet)) {
      throw "CLI source is missing serial device-tree listing support."
    }
    if (-not (Select-String -Path $cliSourcePath -Pattern '_build_device_tree_groups' -Quiet)) {
      throw "CLI source is missing serial device-tree grouping."
    }
    if (-not (Select-String -Path $extensionSourcePath -Pattern "--device-tree" -Quiet)) {
      throw "Extension source is missing serial device-tree list calls."
    }
    if (-not (Select-String -Path $extensionSourcePath -Pattern "webviewScrollback" -Quiet)) {
      throw "Extension source is missing configurable webview scrollback."
    }
    if (-not (Select-String -Path $extensionSourcePath -Pattern "requestOpenPanel" -Quiet)) {
      throw "Extension source is missing sidebar-to-panel terminal action."
    }
    if (-not (Select-String -Path $manifestPath -Pattern 'probex.smsPduCodec' -Quiet)) {
      throw "VS Code manifest is missing probex.smsPduCodec."
    }
    if (-not (Select-String -Path $extensionSourcePath -Pattern 'openSmsPduCodec' -Quiet)) {
      throw "Extension source is missing openSmsPduCodec."
    }
    if (Get-Command git -ErrorAction SilentlyContinue) {
      $trackedSms = & git -C $repoRoot ls-files -- 'src/sms_pdu_codec.py'
      if (-not $trackedSms) {
        Write-Warning 'src/sms_pdu_codec.py is not tracked by git. It can disappear from a published source/release unless you add it.'
      }
      $trackedSmsTest = & git -C $repoRoot ls-files -- 'tests/test_sms_pdu_codec.py'
      if (-not $trackedSmsTest) {
        Write-Warning 'tests/test_sms_pdu_codec.py is not tracked by git.'
      }
    }
  }

  $manifest = Get-Manifest $manifestPath
  $vsixName = "$($manifest.name)-$($manifest.version).vsix"
  $vsixPath = Join-Path $extensionDir $vsixName

  if (-not $KeepOldPackages) {
    Invoke-Step 'Cleaning old VSIX packages' {
      Get-ChildItem -Path $extensionDir -Filter "$($manifest.name)-*.vsix" -File |
        Where-Object { $_.FullName -ne $vsixPath } |
        ForEach-Object {
          Remove-Item -LiteralPath $_.FullName -Force
          Write-Host "Removed $($_.Name)" -ForegroundColor DarkGray
        }
    }
  }

  if (-not $SkipCheck) {
    Invoke-Step 'Type checking extension' {
      Invoke-CheckedCommand 'npm' @('run', 'check')
    }
  }

  Invoke-Step 'Compiling extension' {
    Invoke-CheckedCommand 'npm' @('run', 'compile')
  }

  Invoke-Step 'Packaging extension' {
    $previousNodeOptions = $env:NODE_OPTIONS
    try {
      $env:NODE_OPTIONS = '--require ./scripts/node18-file-polyfill.cjs'
      Invoke-CheckedCommand 'npx' @('--yes', '@vscode/vsce', 'package', '--allow-missing-repository')
    }
    finally {
      $env:NODE_OPTIONS = $previousNodeOptions
    }
    if (-not (Test-Path $vsixPath)) {
      throw "Expected VSIX was not created: $vsixPath"
    }
  }

  Invoke-Step 'Installing extension' {
    $extensionId = "$($manifest.publisher).$($manifest.name)"
    $extensionsRoot = Get-UserExtensionsRoot $CodeCli $extensionId
    & $CodeCli --uninstall-extension $extensionId | Out-Host
    $uninstallExit = $LASTEXITCODE
    if ($uninstallExit -ne 0) {
      Write-Warning "Uninstall returned exit code $uninstallExit. Continuing with force install."
    }
    Remove-InstalledExtensionDirectories -ExtensionsRoot $extensionsRoot -ExtensionId $extensionId
    Invoke-CheckedCommand $CodeCli @('--install-extension', $vsixPath, '--force')
  }

  $manifest = Get-Manifest $manifestPath
  $extensionId = "$($manifest.publisher).$($manifest.name)"
  $installedExtension = ''
  for ($attempt = 1; $attempt -le 10; $attempt++) {
    $located = (& $CodeCli --locate-extension $extensionId | Select-Object -First 1)
    if ($LASTEXITCODE -eq 0 -and $located) {
      $installedExtension = $located.Trim()
      break
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $installedExtension) {
    $fallback = Join-Path $env:USERPROFILE ".vscode\extensions\$extensionId-$($manifest.version)"
    if (Test-Path $fallback) {
      $installedExtension = $fallback
    }
  }
  if (-not $installedExtension) {
    throw "Cannot locate installed extension: $extensionId"
  }
  $installedMain = Join-Path $installedExtension 'out\extension.js'
  $installedManifestPath = Join-Path $installedExtension 'package.json'

  Invoke-Step 'Verifying installed extension' {
    if (-not (Test-Path $installedMain)) {
      throw "Installed extension output not found: $installedMain"
    }
    if (-not (Test-Path $installedManifestPath)) {
      throw "Installed extension manifest not found: $installedManifestPath"
    }
    $installedManifest = Get-Content $installedManifestPath -Raw | ConvertFrom-Json
    if ($installedManifest.version -ne $manifest.version) {
      throw "Installed version mismatch: expected $($manifest.version), got $($installedManifest.version)"
    }
    if (-not $manifest.icon) {
      throw "Source manifest is missing top-level icon."
    }
    if ($installedManifest.icon -ne $manifest.icon) {
      throw "Installed icon path mismatch: expected $($manifest.icon), got $($installedManifest.icon)"
    }
    if (-not $installedManifest.contributes.viewsContainers.activitybar) {
      throw "Installed extension is missing Activity Bar contribution."
    }
    $containerIds = @($installedManifest.contributes.viewsContainers.activitybar | ForEach-Object { $_.id })
    if ($containerIds -notcontains 'probexWorkbench') {
      throw "Installed Activity Bar contribution is stale. Found: $($containerIds -join ', ')"
    }
    $viewIds = @($installedManifest.contributes.views.probexWorkbench | ForEach-Object { $_.id })
    if ($viewIds -notcontains 'probex.sidebarTerminal') {
      throw "Installed sidebar terminal view is missing. Found: $($viewIds -join ', ')"
    }
    $commandIds = @($installedManifest.contributes.commands | ForEach-Object { $_.command })
    foreach ($requiredCommand in @('probex.smsPduCodec', 'probex.webviewTerminal', 'probex.quickCommands')) {
      if ($commandIds -notcontains $requiredCommand) {
        throw "Installed command is missing: $requiredCommand"
      }
    }
    foreach ($requiredPattern in @('webviewScrollback', 'requestOpenPanel', '--device-tree', 'Port list failed', 'Refreshing ports...', 'Sidebar JS ready', 'Clicked:', 'fallbackConnect', 'fallbackRecentPorts', 'fallbackQuickCommand', 'focusTerminal', 'HEX View', 'sidebarReady', 'probexSidebarPortBootstrap', 'resolve(stdout || stderr)', 'isCliProjectRoot(root)')) {
      if (-not (Select-String -Path $installedMain -Pattern $requiredPattern -SimpleMatch -Quiet)) {
        throw "Installed extension output is stale. Missing pattern: $requiredPattern"
      }
    }
    $activityIcon = ($installedManifest.contributes.viewsContainers.activitybar | Where-Object { $_.id -eq 'probexWorkbench' } | Select-Object -First 1).icon
    if (-not $activityIcon) {
      throw "Installed Activity Bar icon path is missing."
    }
    $iconPath = Join-Path $extensionDir $manifest.icon
    $installedIconPath = Join-Path $installedExtension $installedManifest.icon
    $activityIconPath = Join-Path $installedExtension $activityIcon
    if (-not (Test-Path $iconPath)) {
      throw "Source extension icon not found: $iconPath"
    }
    if (-not (Test-Path $installedIconPath)) {
      throw "Installed extension icon not found: $installedIconPath"
    }
    if (-not (Test-Path $activityIconPath)) {
      throw "Installed Activity Bar icon not found: $activityIconPath"
    }
    $sourceIconHash = (Get-FileHash $iconPath -Algorithm SHA256).Hash
    $installedIconHash = (Get-FileHash $installedIconPath -Algorithm SHA256).Hash
    if ($sourceIconHash -ne $installedIconHash) {
      throw "Installed icon hash mismatch. Source=$sourceIconHash Installed=$installedIconHash"
    }
    Write-Host "Installed: $installedExtension" -ForegroundColor Green
    Write-Host "Version: $($installedManifest.version)" -ForegroundColor Green
    Write-Host "Icon: $($installedManifest.icon)" -ForegroundColor Green
    Write-Host "Activity Bar: $($containerIds -join ', ') ($activityIcon)" -ForegroundColor Green
    Write-Host "Sidebar View: $($viewIds -join ', ')" -ForegroundColor Green
    Write-Host "Checked Commands: probex.smsPduCodec, probex.webviewTerminal, probex.quickCommands" -ForegroundColor Green
    Write-Host "Icon hash: $installedIconHash" -ForegroundColor Green
  }

  Write-Host ""
  Write-Host "Update complete." -ForegroundColor Green
  Write-Host "Important: run 'Developer: Reload Window' now, then close and reopen the probeX webview." -ForegroundColor Yellow
  Write-Host "If the UI still looks stale, fully exit all VS Code windows and reopen this workspace." -ForegroundColor Yellow
  Write-Host "If the probeX icon is hidden, right-click the Activity Bar and enable 'probeX'." -ForegroundColor Yellow
}
finally {
  Pop-Location
}

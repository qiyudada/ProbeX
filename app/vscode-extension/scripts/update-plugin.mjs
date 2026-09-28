#!/usr/bin/env node
// Cross-platform replacement for update-plugin.ps1.
// Build, package, install, and verify the local probeX VS Code extension.
//
// Usage (from the extension directory):
//   node scripts/update-plugin.mjs                 # bump patch, full flow
//   node scripts/update-plugin.mjs --no-bump       # keep current version
//   node scripts/update-plugin.mjs --no-bump --install-deps --skip-check
//   node scripts/update-plugin.mjs --code-cli /usr/bin/code
//   node scripts/update-plugin.mjs --no-install   # skip VS Code install (useful for remote SSH setups)
//
// Flags: --skip-check --install-deps --bump-patch --no-bump --keep-old-packages --no-install
//        --force-overwrite-installed --code-cli <path> --skip-cli-bin

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const extensionDir = path.resolve(__dirname, '..');
const manifestPath = path.join(extensionDir, 'package.json');
const nodeModulesPath = path.join(extensionDir, 'node_modules');

const isWindows = process.platform === 'win32';

// Auto-detect VS Code Remote SSH context.
// In a remote SSH session the `code` CLI forwards commands back to the
// Windows client, so running `code --install-extension` (or any `code`
// subcommand) from the Linux side will open new VS Code windows there.
// When detected, we bypass `code` entirely: the VSIX is extracted directly
// into ~/.vscode-server/extensions/ via unzip, so no new windows open.
function isRemoteSshContext() {
  // VSCODE_IPC_HOOK_CLI is the IPC socket the remote `code` uses to talk
  // back to the Windows client — the clearest remote-ssh signal.
  if (process.env.VSCODE_IPC_HOOK_CLI) return true;
  // SSH_CONNECTION / SSH_TTY are standard OpenSSH env vars.
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return true;
  // VSCODE_REMOTE is set during any VS Code remote session.
  if (process.env.VSCODE_REMOTE) return true;
  return false;
}

// --- arg parsing ----------------------------------------------------------
const args = process.argv.slice(2);
function flag(name) {
  return args.includes(name);
}
function flagValue(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const skipCheck = flag('--skip-check');
const installDeps = flag('--install-deps');
const bumpPatch = flag('--bump-patch');
const noBump = flag('--no-bump');
const keepOldPackages = flag('--keep-old-packages');
const forceOverwriteInstalled = flag('--force-overwrite-installed');
const skipCliBin = flag('--skip-cli-bin');
const remoteInstall = !flag('--no-install') && isRemoteSshContext();
const noInstall = flag('--no-install');
let codeCli = flagValue('--code-cli') || process.env.VSCODE_CLI || '';

if (bumpPatch && noBump) {
  fail('Use either --bump-patch or --no-bump, not both.');
}

// --- helpers --------------------------------------------------------------
function log(msg) {
  process.stdout.write(`${msg}\n`);
}
function step(name, action) {
  log(`\n==> ${name}`);
  action();
}
function fail(msg) {
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
}
function run(cmd, cmdArgs, options = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd || extensionDir,
    stdio: options.stdio || 'inherit',
    // On Windows npm/npx/code are .cmd wrappers, so a shell is required.
    // On Unix a shell is unnecessary; keep false to avoid quoting surprises.
    shell: isWindows ? true : false,
    env: { ...process.env, ...options.env },
  });
  if (result.error) {
    fail(`${result.error.message}`);
  }
  if (result.status !== 0 && !options.allowNonZero) {
    fail(`Command failed (${result.status}): ${cmd} ${cmdArgs.join(' ')}`);
  }
  return result;
}
function runCapture(cmd, cmdArgs, options = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd || extensionDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: isWindows ? true : false,
    env: { ...process.env, ...options.env },
  });
  if (result.error) {
    return { status: -1, stdout: '', stderr: result.error.message };
  }
  return {
    status: result.status ?? -1,
    stdout: (result.stdout || '').toString().trim(),
    stderr: (result.stderr || '').toString().trim(),
  };
}
function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}
function fileContains(p, pattern, simple = false) {
  if (!exists(p)) return false;
  const text = fs.readFileSync(p, 'utf8');
  return simple ? text.includes(pattern) : new RegExp(pattern).test(text);
}
function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function currentCliTarget() {
  const platform = process.platform === 'win32'
    ? 'win32'
    : process.platform === 'darwin'
      ? 'darwin'
      : 'linux';
  const arch = process.arch === 'x64'
    ? 'x64'
    : process.arch === 'arm64'
      ? 'arm64'
      : process.arch === 'ia32'
        ? 'ia32'
        : process.arch;
  return `${platform}-${arch}`;
}
function bundledCliRelativePath(target = currentCliTarget()) {
  const exeName = target.startsWith('win32') ? 'probex.exe' : 'probex';
  return path.join('bin', target, exeName);
}
function bundledCliPath(target = currentCliTarget()) {
  return path.join(extensionDir, bundledCliRelativePath(target));
}
function sleepSeconds(seconds) {
  const duration = Math.max(0, Number(seconds) || 0);
  if (duration === 0) return;
  spawnSync('sleep', [String(duration)], { stdio: 'ignore' });
}
function resolveCodeCli() {
  if (codeCli) return codeCli;
  // Look up `code` on PATH.
  const lookup = isWindows
    ? runCapture('where', ['code'], { cwd: repoRoot })
    : runCapture('which', ['code'], { cwd: repoRoot });
  if (lookup.status === 0 && lookup.stdout) {
    codeCli = lookup.stdout.split(/\r?\n/)[0].trim();
    return codeCli;
  }
  return 'code';
}

// --- preflight ------------------------------------------------------------
if (!exists(manifestPath)) {
  fail(`Cannot find VS Code extension manifest: ${manifestPath}`);
}

codeCli = resolveCodeCli();
process.env.VSCODE_CLI = codeCli;

const manifest0 = readJson(manifestPath);
const extensionId = `${manifest0.publisher}.${manifest0.name}`;

// Locate the remote VSCode extensions directory (bypasses `code` CLI entirely).
function findRemoteExtensionsDir() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) return null;
  const candidates = [
    path.join(home, '.vscode-server', 'extensions'),
    path.join(home, '.vscode-server-insiders', 'extensions'),
    path.join(home, '.vscode-oss-server', 'extensions'),
  ];
  for (const dir of candidates) {
    if (exists(dir)) return dir;
  }
  // If none exist yet, default to the standard vscode-server path
  return path.join(home, '.vscode-server', 'extensions');
}

function resolveExtractedExtensionRoot(destDir) {
  const directManifest = path.join(destDir, 'package.json');
  const directMain = path.join(destDir, 'out', 'extension.js');
  if (exists(directManifest) && exists(directMain)) {
    return destDir;
  }

  const nestedExtensionDir = path.join(destDir, 'extension');
  const nestedManifest = path.join(nestedExtensionDir, 'package.json');
  const nestedMain = path.join(nestedExtensionDir, 'out', 'extension.js');
  if (exists(nestedManifest) && exists(nestedMain)) {
    return nestedExtensionDir;
  }

  return destDir;
}

function normalizeExtractedExtensionDir(destDir) {
  const nestedExtensionDir = path.join(destDir, 'extension');
  const nestedManifest = path.join(nestedExtensionDir, 'package.json');
  const nestedMain = path.join(nestedExtensionDir, 'out', 'extension.js');
  if (!exists(nestedManifest) || !exists(nestedMain)) {
    return destDir;
  }

  for (const entry of fs.readdirSync(nestedExtensionDir)) {
    const src = path.join(nestedExtensionDir, entry);
    const dst = path.join(destDir, entry);
    fs.rmSync(dst, { recursive: true, force: true });
    fs.renameSync(src, dst);
  }
  fs.rmSync(nestedExtensionDir, { recursive: true, force: true });
  return destDir;
}

function removeObsoleteMarker(extDir, extFolderName) {
  const obsoletePath = path.join(extDir, '.obsolete');
  if (!exists(obsoletePath)) {
    return;
  }
  try {
    const raw = fs.readFileSync(obsoletePath, 'utf8').trim();
    if (!raw) {
      return;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    if (Object.prototype.hasOwnProperty.call(parsed, extFolderName)) {
      delete parsed[extFolderName];
      fs.writeFileSync(obsoletePath, JSON.stringify(parsed), 'utf8');
      log(`Removed ${extFolderName} from ${obsoletePath}`);
    }
  } catch (error) {
    log(`Warning: failed to update ${obsoletePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function refreshRemoteExtensionsRegistry(extDir, extId, manifest, installedDir) {
  const registryPath = path.join(extDir, 'extensions.json');
  const folderName = path.basename(installedDir);
  const installedTimestamp = Date.now();
  const baseLocation = {
    $mid: 1,
    fsPath: installedDir,
    external: `file://${installedDir}`,
    path: installedDir,
    scheme: 'file',
  };

  let entries = [];
  if (exists(registryPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      if (Array.isArray(parsed)) {
        entries = parsed;
      }
    } catch (error) {
      log(`Warning: failed to parse ${registryPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const existing = entries.find((entry) => entry?.identifier?.id === extId) || null;
  const preservedMetadata = existing?.metadata && typeof existing.metadata === 'object' ? existing.metadata : {};
  const nextEntry = {
    ...existing,
    identifier: {
      ...(existing?.identifier && typeof existing.identifier === 'object' ? existing.identifier : {}),
      id: extId,
    },
    version: manifest.version,
    location: baseLocation,
    relativeLocation: folderName,
    metadata: {
      ...preservedMetadata,
      installedTimestamp,
      pinned: true,
      source: 'vsix',
      isApplicationScoped: false,
      isMachineScoped: false,
      isBuiltin: false,
      private: false,
    },
  };

  entries = entries.filter((entry) => entry?.identifier?.id !== extId);
  entries.push(nextEntry);

  fs.writeFileSync(registryPath, `${JSON.stringify(entries)}\n`, 'utf8');
  log(`Refreshed remote extension registry: ${registryPath}`);
}

// Install VSIX directly by unzipping into the remote extensions directory.
// This avoids calling the `code` CLI which would open new VS Code windows on
// the Windows client in a remote SSH session.
function installExtensionRemotely(vsixPath, extId, manifest) {
  const extDir = findRemoteExtensionsDir();
  if (!extDir) fail('Cannot determine remote extensions directory.');

  log(`Remote extensions dir: ${extDir}`);

  if (!exists(extDir)) {
    fs.mkdirSync(extDir, { recursive: true });
  }

  // Extract VSIX (standard zip) directly into extensions dir
  const folderName = `${extId}-${manifest.version}`;
  const destDir = path.join(extDir, folderName);
  if (exists(destDir)) {
    if (!forceOverwriteInstalled) {
      fail(
        `Installed extension directory already exists: ${destDir}\n`
        + 'Refusing to overwrite it while VS Code may be running. Bump the extension version, '
        + 'or rerun with --force-overwrite-installed if you have closed/reloaded VS Code.',
      );
    }
    fs.rmSync(destDir, { recursive: true, force: true });
  }

  log(`Extracting VSIX to ${destDir} ...`);
  const unzipResult = spawnSync('unzip', ['-o', '-q', vsixPath, '-d', destDir], {
    cwd: extensionDir,
    stdio: 'inherit',
  });
  if (unzipResult.error || unzipResult.status !== 0) {
    // Fallback: try with python's zipfile
    log('unzip failed, trying python fallback...');
    const py = spawnSync('python3', ['-c', `
import sys, zipfile, os
zf = zipfile.ZipFile(sys.argv[1], 'r')
os.makedirs(sys.argv[2], exist_ok=True)
zf.extractall(sys.argv[2])
print('Extracted', len(zf.namelist()), 'files')
`], { cwd: extensionDir, stdio: 'inherit' });
    if (py.error || py.status !== 0) {
      fail('Failed to extract VSIX with both unzip and python.');
    }
  }

  normalizeExtractedExtensionDir(destDir);
  removeObsoleteMarker(extDir, folderName);
  refreshRemoteExtensionsRegistry(extDir, extId, manifest, destDir);
  return destDir;
}

// Shared verification logic (used by both local and remote install paths).
function verifyInstalledExtension(installedDir, srcManifest, manifestPath, installedMain) {
  const installedManifest = readJson(manifestPath);
  if (installedManifest.version !== srcManifest.version) {
    fail(`Installed version mismatch: expected ${srcManifest.version}, got ${installedManifest.version}`);
  }
  if (!srcManifest.icon) fail('Source manifest is missing top-level icon.');
  if (installedManifest.icon !== srcManifest.icon) {
    fail(`Installed icon path mismatch: expected ${srcManifest.icon}, got ${installedManifest.icon}`);
  }

  const containers = installedManifest.contributes?.viewsContainers?.activitybar || [];
  const containerIds = containers.map((c) => c.id);
  if (!containerIds.includes('probexWorkbench')) {
    fail(`Installed Activity Bar contribution is stale. Found: ${containerIds.join(', ')}`);
  }
  const views = installedManifest.contributes?.views?.probexWorkbench || [];
  const viewIds = views.map((v) => v.id);
  if (!viewIds.includes('probex.sidebarTerminal')) {
    fail(`Installed sidebar terminal view is missing. Found: ${viewIds.join(', ')}`);
  }

  const commandIds = (installedManifest.contributes?.commands || []).map((c) => c.command);
  for (const requiredCommand of ['probex.smsPduCodec', 'probex.webviewTerminal', 'probex.quickCommands']) {
    if (!commandIds.includes(requiredCommand)) {
      fail(`Installed command is missing: ${requiredCommand}`);
    }
  }

  for (const requiredPattern of [
    'webviewScrollback', 'requestOpenPanel', '--device-tree', 'Port list failed',
    'Refreshing ports...', 'Sidebar JS ready', 'Clicked:', 'fallbackConnect',
    'fallbackRecentPorts', 'fallbackQuickCommand', 'focusTerminal', 'HEX View',
    'sidebarReady', 'probexSidebarPortBootstrap', 'resolve(stdout || stderr)',
    'isCliProjectRoot(root)', 'resolveBundledSourceRoot',
  ]) {
    if (!fileContains(installedMain, requiredPattern, true)) {
      fail(`Installed extension output is stale. Missing pattern: ${requiredPattern}`);
    }
  }

  const activityIcon = containers.find((c) => c.id === 'probexWorkbench')?.icon;
  if (!activityIcon) fail('Installed Activity Bar icon path is missing.');

  const sourceIconPath = path.join(extensionDir, srcManifest.icon);
  const installedIconPath = path.join(installedDir, installedManifest.icon);
  const activityIconPath = path.join(installedDir, activityIcon);
  if (!exists(sourceIconPath)) fail(`Source extension icon not found: ${sourceIconPath}`);
  if (!exists(installedIconPath)) fail(`Installed extension icon not found: ${installedIconPath}`);
  if (!exists(activityIconPath)) fail(`Installed Activity Bar icon not found: ${activityIconPath}`);

  const sourceIconHash = sha256(sourceIconPath);
  const installedIconHash = sha256(installedIconPath);
  if (sourceIconHash !== installedIconHash) {
    fail(`Installed icon hash mismatch. Source=${sourceIconHash} Installed=${installedIconHash}`);
  }

  if (!skipCliBin) {
    const cliRel = bundledCliRelativePath();
    const sourceCliPath = path.join(extensionDir, cliRel);
    const installedCliPath = path.join(installedDir, cliRel);
    if (!exists(sourceCliPath)) fail(`Source bundled CLI not found: ${sourceCliPath}`);
    if (!exists(installedCliPath)) fail(`Installed bundled CLI not found: ${installedCliPath}`);
    log(`Bundled CLI: ${cliRel}`);
  } else {
    log('Bundled CLI: skipped (--skip-cli-bin).');
  }

  const pythonRel = path.join('python', 'src', 'cli.py');
  const installedPythonPath = path.join(installedDir, pythonRel);
  if (!exists(installedPythonPath)) fail(`Installed bundled Python source not found: ${installedPythonPath}`);
  log(`Bundled Python source: ${pythonRel}`);

  const vendorRel = path.join('python', 'vendor', 'serial', '__init__.py');
  const installedVendorPath = path.join(installedDir, vendorRel);
  if (!exists(installedVendorPath)) fail(`Installed vendored runtime dependency not found: ${installedVendorPath}`);
  log(`Vendored runtime deps: ${path.dirname(vendorRel)}`);

  log(`Installed: ${installedDir}`);
  log(`Version: ${installedManifest.version}`);
  log(`Icon: ${installedManifest.icon}`);
  log(`Activity Bar: ${containerIds.join(', ')} (${activityIcon})`);
  log(`Sidebar View: ${viewIds.join(', ')}`);
  log(`Checked Commands: probex.smsPduCodec, probex.webviewTerminal, probex.quickCommands`);
  log(`Icon hash: ${installedIconHash}`);
}

if (remoteInstall) {
  log('');
  log('Detected VS Code Remote SSH context — using direct VSIX extraction');
  log('(bypasses `code` CLI to avoid opening new VS Code windows).');
  log('');
}

try {
  step('Checking toolchain', () => {
    run('node', ['--version'], { cwd: repoRoot });
    run('npm', ['--version'], { cwd: repoRoot });
    if (noInstall) {
      log('Skipping code --version (--no-install: no install/verify will run).');
    } else if (remoteInstall) {
      log('Skipping code --version (remote SSH: direct extract will be used).');
    } else {
      run(codeCli, ['--version'], { cwd: repoRoot });
    }
  });

  if (installDeps || !exists(nodeModulesPath)) {
    step('Installing npm dependencies', () => {
      run('npm', ['install']);
    });
  }

  step('Bumping extension patch version', () => {
    if (noBump) {
      log('Skipped (--no-bump).');
      return;
    }
    run('npm', ['version', 'patch', '--no-git-tag-version']);
  });

  step('Syncing npm lockfile', () => {
    run('npm', ['install', '--package-lock-only']);
  });

  step('Checking feature sources', () => {
    const smsCodecPath = path.join(repoRoot, 'src', 'sms_pdu_codec.py');
    const cliSourcePath = path.join(repoRoot, 'src', 'cli.py');
    const extensionSourcePath = path.join(extensionDir, 'src', 'extension.ts');
    if (!exists(smsCodecPath)) fail(`SMS PDU source is missing: ${smsCodecPath}`);
    if (!fileContains(cliSourcePath, '--device-tree')) fail('CLI source is missing serial device-tree listing support.');
    if (!fileContains(cliSourcePath, '_build_device_tree_groups')) fail('CLI source is missing serial device-tree grouping.');
    if (!fileContains(extensionSourcePath, '--device-tree', true)) fail('Extension source is missing serial device-tree list calls.');
    if (!fileContains(extensionSourcePath, 'webviewScrollback', true)) fail('Extension source is missing configurable webview scrollback.');
    if (!fileContains(extensionSourcePath, 'requestOpenPanel', true)) fail('Extension source is missing sidebar-to-panel terminal action.');
    if (!fileContains(manifestPath, 'probex.smsPduCodec')) fail('VS Code manifest is missing probex.smsPduCodec.');
    if (!fileContains(extensionSourcePath, 'openSmsPduCodec', true)) fail('Extension source is missing openSmsPduCodec.');

    const gitCheck = runCapture('git', ['-C', repoRoot, 'ls-files', '--', 'src/sms_pdu_codec.py'], { cwd: repoRoot });
    if (gitCheck.status === 0 && !gitCheck.stdout) {
      log('WARN: src/sms_pdu_codec.py is not tracked by git.');
    }
    const gitCheckTest = runCapture('git', ['-C', repoRoot, 'ls-files', '--', 'tests/test_sms_pdu_codec.py'], { cwd: repoRoot });
    if (gitCheckTest.status === 0 && !gitCheckTest.stdout) {
      log('WARN: tests/test_sms_pdu_codec.py is not tracked by git.');
    }
  });

  const manifest = readJson(manifestPath);
  const vsixName = `${manifest.name}-${manifest.version}.vsix`;
  const vsixPath = path.join(extensionDir, vsixName);

  if (!keepOldPackages) {
    step('Cleaning old VSIX packages', () => {
      if (!exists(extensionDir)) return;
      for (const entry of fs.readdirSync(extensionDir)) {
        if (!entry.startsWith(`${manifest.name}-`) || !entry.endsWith('.vsix')) continue;
        if (entry === vsixName) continue;
        const full = path.join(extensionDir, entry);
        fs.rmSync(full, { force: true });
        log(`Removed ${entry}`);
      }
    });
  }

  if (!skipCheck) {
    step('Type checking extension', () => {
      run('npm', ['run', 'check']);
    });
  }

  step('Compiling extension', () => {
    run('npm', ['run', 'compile']);
  });

  step('Building bundled CLI', () => {
    if (skipCliBin) {
      log('Skipped (--skip-cli-bin: runtime uses the bundled Python source).');
      return;
    }
    run('npm', ['run', 'build:cli-bin']);
    const cliPath = bundledCliPath();
    if (!exists(cliPath)) fail(`Expected bundled CLI was not created: ${cliPath}`);
  });

  step('Packaging extension', () => {
    // package:vsix already wires NODE_OPTIONS=./scripts/node18-file-polyfill.cjs
    run('npm', ['run', 'package:vsix']);
    if (!exists(vsixPath)) fail(`Expected VSIX was not created: ${vsixPath}`);
    const packageCheck = runCapture('unzip', ['-l', vsixPath], { cwd: extensionDir });
    if (packageCheck.status !== 0) {
      fail(`Could not inspect VSIX contents: ${vsixPath}`);
    }
    const pythonSourceEntry = 'extension/python/src/cli.py';
    if (!packageCheck.stdout.includes(pythonSourceEntry)) {
      fail(`VSIX is missing bundled Python source: ${pythonSourceEntry}`);
    }
    const pythonVendorEntry = 'extension/python/vendor/serial/__init__.py';
    if (!packageCheck.stdout.includes(pythonVendorEntry)) {
      fail(`VSIX is missing vendored runtime dependency: ${pythonVendorEntry}`);
    }
    if (!skipCliBin) {
      const cliEntry = `extension/${bundledCliRelativePath().replace(/\\/g, '/')}`;
      if (!packageCheck.stdout.includes(cliEntry)) {
        fail(`VSIX is missing bundled CLI: ${cliEntry}`);
      }
    }
  });

  if (noInstall) {
    log('');
    log(`VSIX built: ${vsixPath}`);
    log('Skipped install/verify (--no-install).');
    log('To install from Windows VS Code: open Extensions panel, "..." menu -> Install from VSIX.');
    log(`Or run locally in VS Code terminal: code --install-extension "${vsixPath}" --force`);
  } else if (remoteInstall) {
    // Remote SSH: extract VSIX directly into ~/.vscode-server/extensions/.
    // No `code` CLI is called — zero risk of opening new VS Code windows.
    step('Installing extension (remote SSH — direct extract)', () => {
      installExtensionRemotely(vsixPath, extensionId, manifest);
    });

    // Verify by reading the extracted directory directly (no code CLI).
    step('Verifying installed extension', () => {
      const installedFolder = path.join(findRemoteExtensionsDir(), `${extensionId}-${manifest.version}`);

      // Retry: unzip may have returned but filesystem buffers may not be
      // fully flushed yet (especially on network/remote filesystems).
      let installedExtension = installedFolder;
      let installedMain = path.join(installedExtension, 'out', 'extension.js');
      let installedManifestPath = path.join(installedExtension, 'package.json');
      let mainOk = false;
      let manifestOk = false;
      for (let attempt = 0; attempt < 15; attempt++) {
        if (attempt > 0) {
          sleepSeconds(0.2);
        }
        installedExtension = resolveExtractedExtensionRoot(installedFolder);
        installedMain = path.join(installedExtension, 'out', 'extension.js');
        installedManifestPath = path.join(installedExtension, 'package.json');
        mainOk = exists(installedMain);
        manifestOk = exists(installedManifestPath);
        if (mainOk && manifestOk) break;
      }
      if (!mainOk) fail(`Installed extension output not found: ${installedMain}`);
      if (!manifestOk) fail(`Installed extension manifest not found: ${installedManifestPath}`);

      verifyInstalledExtension(installedExtension, manifest, installedManifestPath, installedMain);
    });

    log('');
    log('Update complete (remote install).');
    log("Important: run 'Developer: Reload Window' now, then close and reopen the probeX webview.");
    log('If the UI still looks stale, fully exit all VS Code windows and reconnect SSH.');
    log("If the probeX icon is hidden, right-click the Activity Bar and enable 'probeX'.");
  } else {
    step('Installing extension', () => {
      run(codeCli, ['--uninstall-extension', extensionId], { allowNonZero: true, cwd: repoRoot });
      // Reuse the cross-platform installer (handles shell + --force).
      run('node', [path.join(extensionDir, 'scripts', 'install-local-extension.cjs')], { cwd: extensionDir });
    });

    step('Verifying installed extension', () => {
      let installedExtension = '';
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const located = runCapture(codeCli, ['--locate-extension', 'saikia-project.probeX'], { cwd: repoRoot });
        if (located.status === 0 && located.stdout) {
          installedExtension = located.stdout.split(/\r?\n/)[0].trim();
          break;
        }
        spawnSync(isWindows ? 'timeout' : 'sleep', isWindows ? ['/T', '1'] : ['1'], { stdio: 'ignore' });
      }
      if (!installedExtension) {
        fail(`Cannot locate installed extension: ${extensionId}`);
      }

      const installedMain = path.join(installedExtension, 'out', 'extension.js');
      const installedManifestPath = path.join(installedExtension, 'package.json');

      if (!exists(installedMain)) fail(`Installed extension output not found: ${installedMain}`);
      if (!exists(installedManifestPath)) fail(`Installed extension manifest not found: ${installedManifestPath}`);

      verifyInstalledExtension(installedExtension, manifest, installedManifestPath, installedMain);
    });

    log('');
    log('Update complete.');
    log("Important: run 'Developer: Reload Window' now, then close and reopen the probeX webview.");
    log('If the UI still looks stale, fully exit all VS Code windows and reopen this workspace.');
    log("If the probeX icon is hidden, right-click the Activity Bar and enable 'probeX'.");
  }
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}

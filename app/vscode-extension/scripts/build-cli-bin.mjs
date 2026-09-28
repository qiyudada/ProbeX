#!/usr/bin/env node
// Cross-platform replacement for build-cli-bin.ps1.
// Builds a bundled CLI binary for the probeX extension.
//
// Usage:
//   node scripts/build-cli-bin.mjs                     # build for current platform
//   node scripts/build-cli-bin.mjs --python python3    # specify Python
//   node scripts/build-cli-bin.mjs --target win32-x64  # cross-platform (if PyInstaller supports it)
//   node scripts/build-cli-bin.mjs --clean            # remove build artifacts
//   node scripts/build-cli-bin.mjs --no-ssh           # omit ssh/paramiko hidden import

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(extensionRoot, '..', '..');

// --- arg parsing ----------------------------------------------------------
const args = process.argv.slice(2);
function flag(name) {
  return args.includes(name);
}
function flagValue(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const python = flagValue('--python') || 'python';
const target = flagValue('--target') || '';
const clean = flag('--clean');
const noSsh = flag('--no-ssh');

// --- helpers --------------------------------------------------------------
function log(msg) {
  process.stdout.write(`${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
}
function run(cmd, cmdArgs, options = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd || repoRoot,
    stdio: options.stdio || 'inherit',
    shell: process.platform === 'win32',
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
function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}
function resolvePythonExecutable(value) {
  // Try venv first if no explicit path given
  if (value === 'python' && process.env.VIRTUAL_ENV) {
    const venvCandidates = [
      path.join(process.env.VIRTUAL_ENV, 'Scripts', 'python.exe'),
      path.join(process.env.VIRTUAL_ENV, 'bin', 'python'),
    ];
    for (const candidate of venvCandidates) {
      if (exists(candidate)) {
        return candidate;
      }
    }
  }

  // Check if it's a real path
  if (exists(value)) {
    return value;
  }

  // Check if it's on PATH
  const lookup = run('which', [value], { allowNonZero: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (lookup.status === 0 && lookup.stdout) {
    return lookup.stdout.toString().trim();
  }

  fail(`Cannot find Python executable '${value}'. Activate your .venv and omit --python, pass --python python, or pass the real path to python.`);
}
function getPlatform() {
  if (process.platform === 'win32') return 'win32';
  if (process.platform === 'darwin') return 'darwin';
  return 'linux';
}
function getArch() {
  switch (process.arch) {
    case 'x64': return 'x64';
    case 'arm64': return 'arm64';
    case 'ia32': return 'ia32';
    default: fail(`Unsupported architecture: ${process.arch}`);
  }
}
function getTarget() {
  if (target) {
    const [platform, arch] = target.split('-');
    if (!platform || !arch) fail(`Invalid target format: ${target}`);
    return target;
  }
  return `${getPlatform()}-${getArch()}`;
}

// --- main logic -----------------------------------------------------------
const platform = getPlatform();
const arch = getArch();
const currentTarget = getTarget();
const binDir = path.join(extensionRoot, 'bin', currentTarget);
const buildRoot = path.join(repoRoot, 'build', 'pyinstaller');
const workDir = path.join(buildRoot, 'work', currentTarget);
const specDir = path.join(buildRoot, 'spec', currentTarget);
const launcherDir = path.join(buildRoot, 'launcher');
const launcher = path.join(launcherDir, 'probex_launcher.py');

// Clean if requested
if (clean) {
  [binDir, workDir, specDir, launcherDir].forEach((dir) => {
    if (exists(dir)) {
      run('rm', ['-rf', dir], { cwd: repoRoot });
    }
  });
}

// Create directories
[binDir, workDir, specDir, launcherDir].forEach((dir) => {
  if (!exists(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

// Resolve Python
const pythonExe = resolvePythonExecutable(python);
log(`Using Python: ${pythonExe}`);

// Install dependencies if needed
if (!flag('--skip-install')) {
  run(pythonExe, ['-m', 'pip', 'install', '--upgrade', 'pip']);
  const installTarget = noSsh ? '.[dev]' : '.[dev,ssh]';
  run(pythonExe, ['-m', 'pip', 'install', installTarget]);
}

// Create launcher
const launcherContent = `from src.cli import app

if __name__ == "__main__":
    app()`;
fs.writeFileSync(launcher, launcherContent, 'utf8');

// Ship the read-only data directories — the knowledge corpus and the external-tool
// manifests — inside the bundle. Each has to land at the same path it has in the source
// tree, because both searches resolve them relative to the package. The separator is
// os.pathsep, so a Windows drive letter stays unambiguous.
const dataArgs = ['knowledge', 'tools'].flatMap((name) => [
  '--add-data',
  [path.join(repoRoot, 'src', 'data', name), path.join('src', 'data', name)].join(path.delimiter),
]);

// PyInstaller arguments
const pyInstallerArgs = [
  '-m', 'PyInstaller',
  '--noconfirm',
  '--clean',
  '--onefile',
  '--console',
  '--name', 'probex',
  '--paths', repoRoot,
  '--distpath', binDir,
  '--workpath', workDir,
  '--specpath', specDir,
  '--hidden-import', 'serial.tools.list_ports',
  '--hidden-import', 'src.protocols',
  ...dataArgs,
  launcher,
];

// Add SSH hidden import if not skipped
if (!noSsh) {
  pyInstallerArgs.push('--hidden-import', 'paramiko');
}

// Run PyInstaller
run(pythonExe, pyInstallerArgs);

// Finalize
const exeName = platform === 'win32' ? 'probex.exe' : 'probex';
const exePath = path.join(binDir, exeName);
if (!exists(exePath)) {
  fail(`Expected CLI binary was not created: ${exePath}`);
}

// Make executable on non-Windows
if (platform !== 'win32') {
  run('chmod', ['+x', exePath]);
}

// Verify
run(exePath, ['--version']);
log(`Built bundled CLI: ${exePath}`);

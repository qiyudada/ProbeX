#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const args = process.argv.slice(2);

const python = flagValue('--python') || 'python';
const target = flagValue('--target') || currentTarget();
const skipInstall = flag('--skip-install');
const clean = flag('--clean');
const noSsh = flag('--no-ssh');

if (target !== currentTarget()) {
  fail(`PyInstaller cannot cross-compile. Current host is '${currentTarget()}', requested '${target}'. Build Windows exe on Windows.`);
}

const binDir = path.join(appRoot, 'build', 'bin', target);
const buildRoot = path.join(repoRoot, 'build', 'pyinstaller');
const workDir = path.join(buildRoot, 'desktop-work', target);
const specDir = path.join(buildRoot, 'desktop-spec', target);
const launcherDir = path.join(buildRoot, 'desktop-launcher');
const launcher = path.join(launcherDir, 'probex_launcher.py');

if (clean) {
  removeDir(binDir);
  removeDir(workDir);
  removeDir(specDir);
}

for (const dir of [binDir, workDir, specDir, launcherDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

const pythonExe = resolvePythonExecutable(python);
log(`Using Python: ${pythonExe}`);

if (!skipInstall) {
  run(pythonExe, ['-m', 'pip', 'install', '--upgrade', 'pip']);
  run(pythonExe, ['-m', 'pip', 'install', noSsh ? '.[dev]' : '.[dev,ssh]']);
}

fs.writeFileSync(launcher, [
  'from src.cli import app',
  '',
  'if __name__ == "__main__":',
  '    app()',
  '',
].join('\n'), 'utf8');

// Ship the read-only data directories — the knowledge corpus and the external-tool
// manifests — inside the bundle. Each has to land at the same path it has in the source
// tree, because both searches resolve them relative to the package. The separator is
// os.pathsep, so a Windows drive letter stays unambiguous.
const dataArgs = ['knowledge', 'tools'].flatMap((name) => [
  '--add-data',
  [path.join(repoRoot, 'src', 'data', name), path.join('src', 'data', name)].join(path.delimiter),
]);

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
];

if (!noSsh) {
  pyInstallerArgs.push('--hidden-import', 'paramiko');
}

pyInstallerArgs.push(launcher);
run(pythonExe, pyInstallerArgs);

const exeName = process.platform === 'win32' ? 'probex.exe' : 'probex';
const exePath = path.join(binDir, exeName);
if (!exists(exePath)) {
  fail(`Expected CLI binary was not created: ${exePath}`);
}
if (process.platform !== 'win32') {
  run('chmod', ['+x', exePath]);
}

run(exePath, ['--version']);
log(`Built desktop bundled CLI: ${exePath}`);

function flag(name) {
  return args.includes(name);
}

function flagValue(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function currentTarget() {
  return `${platformName()}-${archName()}`;
}

function platformName() {
  if (process.platform === 'win32') {
    return 'win32';
  }
  if (process.platform === 'darwin') {
    return 'darwin';
  }
  return 'linux';
}

function archName() {
  if (process.arch === 'x64' || process.arch === 'arm64' || process.arch === 'ia32') {
    return process.arch;
  }
  fail(`Unsupported architecture: ${process.arch}`);
}

function resolvePythonExecutable(value) {
  if (value === 'python' && process.env.VIRTUAL_ENV) {
    for (const candidate of [
      path.join(process.env.VIRTUAL_ENV, 'Scripts', 'python.exe'),
      path.join(process.env.VIRTUAL_ENV, 'bin', 'python'),
    ]) {
      if (exists(candidate)) {
        return candidate;
      }
    }
  }
  if (exists(value)) {
    return path.resolve(value);
  }
  const lookupCommand = process.platform === 'win32' ? 'where' : 'which';
  const lookup = spawnSync(lookupCommand, [value], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (lookup.status === 0 && lookup.stdout) {
    return lookup.stdout.split(/\r?\n/).find(Boolean).trim();
  }
  fail(`Cannot find Python executable '${value}'.`);
}

function exists(filePath) {
  try {
    fs.accessSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd || repoRoot,
    stdio: options.stdio || 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, ...options.env },
  });
  if (result.error) {
    fail(result.error.message);
  }
  if (result.status !== 0) {
    fail(`Command failed (${result.status}): ${command} ${commandArgs.join(' ')}`);
  }
  return result;
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(1);
}

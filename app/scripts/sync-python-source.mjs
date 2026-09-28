#!/usr/bin/env node
// Copies the Python package AND its third-party runtime
// dependencies into an app's `python/` tree so the app can run
// `python -m src.cli` without launching the bundled
// probex.exe binary (often blocked by Windows policy) or requiring the
// target machine to `pip install` anything. Run before packaging.
//
// Shared by app/desktop and app/vscode-extension. The target app is chosen
// with --app and defaults to the working directory, because npm runs package
// scripts with cwd set to the package directory:
//
//   node ../scripts/sync-python-source.mjs                  # cwd is the app
//   node app/scripts/sync-python-source.mjs --app app/desktop
//
// The bundled layout:
//   python/                            on PYTHONPATH
//     src/                             the tool's own source, imported as `src`
//     vendor/                          third-party deps (serial, typer, click,
//                                      rich, markdown_it, pygments, yaml, ...)
//
// Third-party deps are resolved by vendor-python-deps.py, which walks the real
// dependency graph of pyserial/typer/rich/pyyaml and copies the pure Python
// modules — offline, reproducible, and version-matched to the active
// interpreter. paramiko is intentionally NOT vendored: SSH uses the native
// OpenSSH client, and paramiko (with its C dependencies) is only an optional
// fallback).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');
const appsRoot = path.join(repoRoot, 'app');
const appRoot = path.resolve(flagValue('--app') || process.cwd());

const sourceDir = path.join(repoRoot, 'src');
const targetDir = path.join(appRoot, 'python', 'src');
const vendorDir = path.join(appRoot, 'python', 'vendor');
const pythonRoot = path.join(appRoot, 'python');
const vendorScript = path.join(__dirname, 'vendor-python-deps.py');

function log(msg) {
  process.stdout.write(`${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
}
function run(cmd, cmdArgs) {
  const result = spawnSync(cmd, cmdArgs, { stdio: 'inherit' });
  if (result.error) fail(`${result.error.message}`);
  if (result.status !== 0) fail(`${cmd} ${cmdArgs.join(' ')} failed (${result.status}).`);
  return result;
}
function runCapture(cmd, cmdArgs) {
  const result = spawnSync(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) fail(`${result.error.message}`);
  return {
    status: result.status ?? -1,
    stdout: (result.stdout || '').toString().trim(),
    stderr: (result.stderr || '').toString().trim(),
  };
}

function resolvePython() {
  const explicit = flagValue('--python');
  if (explicit) return explicit;
  if (process.env.VIRTUAL_ENV) {
    const venvCandidates = [
      path.join(process.env.VIRTUAL_ENV, 'Scripts', 'python.exe'),
      path.join(process.env.VIRTUAL_ENV, 'bin', 'python'),
      path.join(process.env.VIRTUAL_ENV, 'bin', 'python3'),
    ];
    for (const candidate of venvCandidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  for (const candidate of ['python3', 'python']) {
    const lookup = runCapture(process.platform === 'win32' ? 'where' : 'which', [candidate]);
    if (lookup.status === 0 && lookup.stdout) return candidate;
  }
  fail('Cannot find a Python interpreter. Pass --python <path> to the build interpreter.');
}

function flagValue(name) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__') continue;
      copyDir(srcPath, dstPath);
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.pyc') || entry.name.endsWith('.pyo')) continue;
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

// The run deletes and recreates <app>/python, so refuse to guess: if --app did
// not resolve to an app package inside this repo, nothing is touched.
if (!fs.existsSync(path.join(appRoot, 'package.json')) || !appRoot.startsWith(appsRoot + path.sep)) {
  fail(`--app must point at an app directory under ${appsRoot} (got ${appRoot}).`);
}
if (!fs.existsSync(path.join(sourceDir, 'cli.py'))) {
  fail(`Source package not found: ${sourceDir}`);
}
if (!fs.existsSync(vendorScript)) {
  fail(`Vendor script not found: ${vendorScript}`);
}

const python = resolvePython();

// Remove the previous copy so deleted modules don't linger in the bundle.
fs.rmSync(pythonRoot, { recursive: true, force: true });
copyDir(sourceDir, targetDir);
log(`Synced Python source to ${targetDir}`);

run(python, [vendorScript, vendorDir]);

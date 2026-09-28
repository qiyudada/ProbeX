#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');
const forwardedArgs = process.argv.slice(2);

if (process.platform !== 'linux') {
  fail('package:linux must run on a Linux host.');
}

log('Step 1/2: building bundled probex CLI for linux-x64...');
run(process.execPath, [path.join(appRoot, 'scripts', 'build-cli.mjs'), '--target', 'linux-x64', ...forwardedArgs]);

// No explicit target: package.json declares the Linux targets (AppImage + deb), and
// naming one here silently dropped the other.
log('Step 2/2: building the Linux targets from package.json (AppImage + deb)...');
run('npx', ['electron-builder', '--linux', '--x64']);

log('Linux packages completed. Check app/desktop/release for the AppImage and .deb.');

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, {
    cwd: appRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: process.env,
  });
  if (result.error) {
    fail(result.error.message);
  }
  if (result.status !== 0) {
    fail(`Command failed (${result.status}): ${command} ${commandArgs.join(' ')}`);
  }
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(1);
}
